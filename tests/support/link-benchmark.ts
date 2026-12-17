import { expect } from "bun:test";
import type { StubGateway } from "@mupt-ai/dari-gateway/bun";
import { authorizeUrl } from "@mupt-ai/dari-gateway/link/client";
import { orgMembers } from "../../src/db/schema.js";
import { createVault } from "../../src/db/vault.js";
import { credentialExecution } from "../../src/evaluation/execution.js";
import { getEvaluation } from "../../src/evaluation/store.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { subscriptions } from "../../src/gateway/dari-link/private-store.js";
import { CLAUDE, GPT } from "./dari-link.js";
import { evaluationEnv, evaluationServer } from "./evaluation-fixture.js";
import { runEvaluation } from "./evaluation-run.js";
import { createFakeTaskEnv } from "./fake-task-env.js";
import { messages, responses } from "./gateway-trial-api.js";
import { checkSetup } from "./link-setup.js";
import { gzippedTar } from "./tar.js";

// Test-only adapters. SelfBench still has workspace credentials in production.
// Auth, batch HTTP routes, workflow/runner, SQL result storage and Link are real;
// the two CLI processes, identity provider and remote sandbox are stand-ins.
const cases = [
  [1, "anthropic_claude_code", "claude-code", CLAUDE],
  [2, "openai_codex", "codex", GPT],
  [1, "openai_codex", "codex", GPT],
] as const;

function answer(stream: string) {
  let text = "";
  for (const line of stream.split("\n")) {
    if (!line.startsWith("data: ") || line.trim() === "data: [DONE]") continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "content_block_delta" && event.delta.type === "text_delta")
      text += event.delta.text;
    if (event.type === "response.output_text.delta") text += event.delta;
  }
  return text;
}

// Resolve the active Docker context before isolating HOME. Inspect reads local
// metadata only. Never forward context files, registry auth or remote endpoints.
function localDockerHost() {
  const result = Bun.spawnSync(
    ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    },
  );
  const host = result.stdout.toString().trim();
  return result.success && /^unix:\/\/\/[^\r\n]+$/.test(host) ? host : undefined;
}

const docker = process.env.SB_FIXTURE_DOCKER === "1";
const solve = "tr a-z A-Z";
const verify = `if [ "$(cat)" = HI ]; then echo 1; else echo 0; fi`;
// Only these two fixed scripts run. Neither receives a key, an environment
// from the trial, a host mount or network access. Model output is data on stdin.
function isolated(script: typeof solve | typeof verify, text: string) {
  const host = localDockerHost();
  if (!host) throw Error("A local Docker Unix socket is required");
  const result = Bun.spawnSync(
    [
      "docker",
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user=65534:65534",
      "--memory=64m",
      "--pids-limit=16",
      "-i",
      "alpine:3.22",
      "sh",
      "-c",
      script,
    ],
    {
      stdin: Buffer.from(text),
      timeout: 10000,
      env: { PATH: process.env.PATH ?? "", DOCKER_HOST: host },
    },
  );
  if (!result.success) throw Error("Offline Docker grader unavailable");
  return result.stdout.toString();
}

export async function benchmark(gateway: StubGateway) {
  const app = gateway.app;
  const orgId = 1;
  const env = {
    ...evaluationEnv,
    SELFBENCH_PUBLIC_URL: new URL(app.redirectUri).origin,
    SELFBENCH_SUBSCRIPTION_GATEWAY: app.gatewayUrl,
    SELFBENCH_SUBSCRIPTION_CLIENT_ID: app.clientId,
    SELFBENCH_SUBSCRIPTION_CLIENT_SECRET: app.clientSecret,
  };
  const server = await evaluationServer(undefined, {}, env);
  const vault = createVault(server.db, evaluationEnv.SELFBENCH_EVAL_CREDENTIAL_KEY);
  const path = "/api/orgs/avyay/subscriptions";
  try {
    if (docker) expect(isolated(verify, "WRONG")).toBe("0\n");
    const { db, outsider, user, artifacts } = server;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });

    const post = (path: string, body: unknown, githubId: number | null) =>
      server.request(path, { method: "POST", body: JSON.stringify(body) }, githubId);
    expect((await post(path, {}, null)).status).toBe(401);
    await artifacts.put(
      "tasks/task.tar.gz",
      await gzippedTar({
        "harbor-task/task.toml": 'version = "1.0"',
        "harbor-task/instruction.md": "Uppercase the greeting in the model response.",
        "harbor-task/tests/test.sh": `#!/bin/sh\n( ${verify} ) < /app/answer > /logs/verifier/reward.txt\n`,
      }),
      "application/gzip",
    );
    for (const [githubId, kind, harness, model] of cases) {
      const owner = githubId === 1 ? user : outsider;
      const start = await post(path, { kind, name: harness }, githubId);
      expect(start.status).toBe(200);
      const config = await start.json();
      expect(config).not.toHaveProperty("codeVerifier");
      expect(config).not.toHaveProperty("clientSecret");
      const url = new URL("/v1/link/authorize", config.gatewayUrl);
      url.search = new URLSearchParams({
        response_type: "code",
        scope: "route",
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        plans: config.plans.join(" "),
        keep: config.keep,
        code_challenge_method: "S256",
        code_challenge: config.codeChallenge,
        state: config.state,
        response_mode: "web_message",
      }).toString();
      const opts = { user: githubId, deny: false };
      const { message } = await gateway.approve(url.href, opts);
      const approval = { code: message.code, state: message.state };
      expect((await post(path, approval, 3 - githubId)).status).toBe(403);
      const consent = await post(path, approval, githubId);
      expect(consent.status).toBe(200);
      const [key] = await consent.json();
      expect(key.subscription).toBe(kind);
      expect((await post(path, approval, githubId)).status).toBe(403);
      const visible = await (
        await server.request("/api/orgs/avyay/credentials", {}, githubId)
      ).json();
      expect(visible.subscriptions).toEqual([key]);
      expect(JSON.stringify(visible)).not.toContain("dlk_rt_");
      expect(await (await server.request(path, {}, 3 - githubId)).json()).toEqual([]);
      expect((await post(path, { remove: key.id }, 3 - githubId)).status).toBe(403);
      const sandbox = await vault.credentials.create(
        orgId,
        { name: "Fixture", auth: "api-key", kind: "e2b", value: "synthetic-sandbox" },
        {},
      );
      const draft = {
        id: crypto.randomUUID(),
        tasks: [{ runId: "run-one", taskId: "task-one" }],
        models: [{ catalogId: model, credentialId: key.id, harnesses: [harness] }],
        sandbox: "e2b",
        sandboxCredentialId: sandbox.id,
      };
      const route = `${server.base}/batches`;
      expect((await post(route, draft, 3 - githubId)).ok).toBeFalse();
      const submitted = await post(route, draft, githubId);
      expect(submitted.status).toBe(202);
      const input = server.starts.at(-1);
      if (
        !input?.credentials ||
        input.startedBy !== owner.login ||
        input.credentials?.modelCredentialId !== key.id
      )
        throw Error("Unauthenticated batch");
      expect(input.credentials?.subscriptionUserId).toBe(owner.id);
      expect((await post(route, draft, 3 - githubId)).status).toBe(403);
      expect((await post(`${route}/${draft.id}/resume`, {}, 3 - githubId)).status).toBe(403);
      await expect(
        credentialExecution(
          { ...input, credentials: { ...input.credentials, subscriptionUserId: 99 } },
          "/tmp",
          env,
          vault,
          harness,
        ),
      ).rejects.toThrow("reserved batch");
      await expect(
        credentialExecution(input, "/tmp", env, { ...vault, isMember: async () => false }, harness),
      ).rejects.toThrow("Private subscription unavailable");
      await expect(
        credentialExecution(
          input,
          "/tmp",
          { ...env, SELFBENCH_SUBSCRIPTION_GATEWAY: "https://wrong.invalid" },
          vault,
          harness,
        ),
      ).rejects.toThrow("Private subscription unavailable");
      await gateway.restart();
      await checkSetup(app, gateway.baseUrl, app.redirectUri);
      const prior = gateway.calls.length;
      let retry: (() => Promise<Response>) | undefined;
      const fake = createFakeTaskEnv({
        async onExec(command, _options, files, record) {
          if (command.includes(harness === "codex" ? "codex exec" : "claude --verbose")) {
            const env = record.options.env;
            const base = env.OPENAI_BASE_URL ?? env.ANTHROPIC_BASE_URL;
            if (!base || new URL(base).origin !== gateway.baseUrl)
              throw Error("Unexpected trial origin");
            const name = model.split("/")[1] ?? "";
            retry = () => (harness === "codex" ? responses(env, name) : messages(env, name));
            const reply = await retry();
            if (reply.status !== 200) throw Error("Synthetic provider failed");
            const greeting = answer(await reply.text());
            files.set(
              "/app/answer",
              Buffer.from(docker ? isolated(solve, greeting) : greeting.toUpperCase()),
            );
          }
          if (command.includes("/tests/test.sh")) {
            const output = files.get("/app/answer")?.toString() ?? "";
            const reward = docker ? isolated(verify, output) : `${Number(output === "HI")}\n`;
            files.set("/logs/verifier/reward.txt", Buffer.from(reward));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const run = (input: EvaluationInput) =>
        runEvaluation(artifacts, input, { env, vault, taskEnvFactory: fake.factory });
      await run(input);
      const saved = await getEvaluation(artifacts, input, input.id);
      expect(saved?.trials[0]?.rewards.reward).toBe(1);
      const read = await server.request(`${server.base}/${input.id}`, {}, githubId);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({
        status: "completed",
        trials: [{ rewards: { reward: 1 } }],
      });
      await expect(run(input)).rejects.toThrow("refusing to repeat");
      expect(gateway.calls).toHaveLength(prior + 1);
      expect(gateway.calls.at(-1)?.kind).toBe(kind);
      // An issuer-side edit must invalidate already minted children and future dispatch.
      if (!retry) throw Error("No trial request");
      // Only gateway user 1 has negative-control API keys.
      if (githubId === 1) {
        const store = subscriptions(vault.records, { orgId, userId: owner.id }, app);
        const grantId = (await store.account(key.id)).secret.grant.grantId;
        const execution = await credentialExecution(input, "/tmp", env, vault, harness);
        const grant = await execution.subscriptionGrants?.(orgId, key.id);
        if (!grant) throw Error("Missing grant");
        const pinned = await grant.child({
          models: [{ model, thinking: "default" }],
          tags: { harness, run: input.id },
        });
        expect(pinned.models).toEqual([{ model: `dari/model/${model}`, thinking: null }]);
        expect(pinned.planKind).toBe(kind);
        const update = await authorizeUrl({ ...app, plans: ["api_key"], grantId });
        const replacement = gateway.keyIds[harness === "codex" ? 0 : 1];
        if (!replacement) throw Error("No negative control");
        const edit = { user: githubId, credentialIds: [replacement] };
        expect((await gateway.approve(`${update.url}&keep=dari`, edit)).message.code).toBeTruthy();
        const edited = await retry();
        await edited.text();
        expect(edited.status).toBe(401);
        await expect(
          grant.child({ models: [{ model }], tags: { harness, run: input.id } }),
        ).rejects.toThrow();
      }
      expect((await post(path, { remove: key.id }, githubId)).status).toBe(200);
      await expect(credentialExecution(input, "/tmp", env, vault, harness)).rejects.toThrow(
        "Private subscription unavailable",
      );
      const replay = await retry();
      await replay.text();
      expect(replay.status).toBe(401);
      expect(gateway.calls).toHaveLength(prior + 1);
    }
  } finally {
    await server.close();
  }
}
