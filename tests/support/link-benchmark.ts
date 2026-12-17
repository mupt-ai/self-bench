import { expect } from "bun:test";
import type { StubGateway } from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import { orgMembers } from "../../src/db/schema.js";
import { getEvaluation } from "../../src/evaluation/store.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { CLAUDE, GPT } from "./dari-link.js";
import { evaluationServer } from "./evaluation-fixture.js";
import { testGateway } from "./evaluation-gateway.js";
import { runEvaluation } from "./evaluation-run.js";
import { memoryVault } from "./evaluation-vault.js";
import { createFakeTaskEnv } from "./fake-task-env.js";
import { messages, responses } from "./gateway-trial-api.js";
import { checkSetup } from "./link-setup.js";
import { privateLink } from "./private-link.js";
import { gzippedTar } from "./tar.js";

// Test-only adapters. SelfBench still has workspace credentials in production.
// Auth, batch HTTP routes, workflow/runner, SQL result storage and Link are real;
// the two CLI processes, identity provider and remote sandbox are stand-ins.
type Restricted = StubGateway & { restart(): Promise<void>; secondLinkPlanIds: string[] };
const cases = [
  [1, "anthropic_claude_code", "claude-code", CLAUDE],
  [2, "openai_codex", "codex", GPT],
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
  const restricted = gateway as Restricted;
  const app = gateway.app;
  const broker = privateLink();
  const vaults = new Map<number, ReturnType<typeof memoryVault>>();
  const orgId = 1;
  const server = await evaluationServer(undefined, {
    async sessionFixture(userId, req, res) {
      const actor = { orgId, userId };
      const vault = vaults.get(userId);
      if (!vault) throw Error("Unknown user");
      if (req.method === "POST" && req.url === "/fixture/link") {
        const chunks = [];
        for await (const part of req) chunks.push(part);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        try {
          const result = body.kind
            ? await broker.begin(app, actor, body.kind)
            : await broker.finish(app, actor, body.state, body.code);
          res.writeHead(200).end(JSON.stringify(result));
        } catch {
          res.writeHead(403).end();
        }
      }
      return vault;
    },
  });
  try {
    if (docker) expect(isolated(verify, "WRONG")).toBe("0\n");
    const { db, outsider, user, artifacts } = server;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    for (const member of [user, outsider]) vaults.set(member.id, memoryVault());
    const post = (path: string, body: unknown, githubId: number | null) =>
      server.request(path, { method: "POST", body: JSON.stringify(body) }, githubId);
    expect((await post("/fixture/link", {}, null)).status).toBe(401);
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
      const actor = { orgId, userId: owner.id };
      const vault = vaults.get(owner.id);
      if (!vault) throw Error("Missing private vault");
      const start = await post("/fixture/link", { kind }, githubId);
      expect(start.status).toBe(200);
      const opts = { user: githubId, deny: false };
      const { message } = await gateway.approve((await start.json()) as string, opts);
      const approval = { code: message.code, state: message.state };
      expect((await post("/fixture/link", approval, 3 - githubId)).status).toBe(403);
      const consent = await post("/fixture/link", approval, githubId);
      expect(consent.status).toBe(200);
      const grant = (await consent.json()) as { grantId: string; planId: string };
      expect(githubId === 1 ? gateway.linkPlanIds : restricted.secondLinkPlanIds).toContain(
        grant.planId,
      );
      const key = await vault.credentials.create(
        orgId,
        {
          name: "Synthetic Link",
          auth: "dari-link",
          kind: "dari-link",
          value: broker.catalog(app, actor, grant.grantId),
        },
        {},
      );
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
        !input ||
        input.startedBy !== owner.login ||
        input.credentials?.modelCredentialId !== key.id
      )
        throw Error("Unauthenticated batch");
      const jobId = `${input.id}/0`;
      broker.jobs.set(jobId, { ...actor, ...grant, model, harness, purpose: "trial" });
      await restricted.restart();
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
      const resolver = broker.forJob(app, jobId);
      const run = (input: EvaluationInput) =>
        runEvaluation(artifacts, input, {
          env: {},
          vault,
          taskEnvFactory: fake.factory,
          gateway: {
            ...testGateway(),
            dariLink: async (org, id) => {
              const member = (await server.users.orgsFor(actor.userId)).some(
                (row) => row.id === org,
              );
              if (!member || id !== key.id) throw Error("Credential changed");
              return resolver(org, grant.grantId);
            },
          },
        });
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
      await broker.revoke(app, actor, grant.grantId);
      if (!retry) throw Error("No trial request");
      const replay = await retry();
      await replay.text();
      expect(replay.status).toBe(401);
      expect(gateway.calls).toHaveLength(prior + 1);
    }
  } finally {
    await server.close();
  }
}
