import { expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import { orgMembers } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { servedModelCost } from "../src/gateway/live-catalog.js";
import { selfBenchGateway } from "../src/gateway/serve.js";
import { createGatewayUsageStore } from "../src/gateway/usage-store.js";
import { CLAUDE } from "./support/dari-link.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { messages, responses } from "./support/gateway-trial-api.js";
import { messagesStream, responsesStream } from "./support/gateway-upstream.js";
import { gzippedTar } from "./support/tar.js";

// Real sign-in SDK, app, encrypted SQL, worker and HTTP gateway. Scripted providers and CLI sandbox.
for (const harness of ["codex", "claude-code"] as const)
  test(`private ${harness} run pins one account, model and active trial`, async () => {
    const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
    const site = await evaluationServer(undefined, {}, env);
    const {
      db,
      repo: { orgId },
      artifacts,
    } = site;
    const vault = createVault(db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
    const secret = "x".repeat(48);
    const serve = selfBenchGateway(db, vault, secret, env);
    const server = createServer(
      (req, res) => void serve(req, new URL(req.url ?? "/", "http://localhost"), res),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    const url = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown, user = 1) =>
      site.request(path, { method: "POST", body: JSON.stringify(body) }, user);
    const path = "/api/orgs/avyay/subscriptions";
    const codex = harness === "codex";
    const model = codex ? "openai/gpt-6-luna" : CLAUDE;
    const kind = codex ? "openai_codex" : "anthropic_claude_code";
    const original = globalThis.fetch;
    const queue: Response[] = [];
    const token = (name: string) =>
      codex
        ? `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: name } })).toString("base64url")}.z`
        : `sk-ant-oat01-test-${name}`;
    const providers: string[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if ([site.origin, url].includes(target.origin)) return original(input, init);
      if (queue.length) return queue.shift();
      if (target.pathname.endsWith("/usage")) return Response.json({});
      providers.push(new Headers(init?.headers).get("authorization") ?? "");
      return codex ? responsesStream("gpt-6-luna", 100) : messagesStream("claude-sonnet-5-5", 100);
    }) as typeof fetch);
    try {
      await db
        .insert(orgMembers)
        .values({ orgId, userId: site.outsider.id, role: "admin", source: "invite" });
      await artifacts.put(
        "tasks/task.tar.gz",
        await gzippedTar({
          "harbor-task/task.toml": 'version = "1.0"',
          "harbor-task/instruction.md": "Read the greeting.",
          "harbor-task/tests/test.sh": "#!/bin/sh\n",
        }),
        "application/gzip",
      );
      for (const name of ["first", "chosen"]) {
        if (codex)
          queue.push(
            Response.json({
              device_auth_id: "device",
              user_code: "user",
              interval: 1,
              expires_in: 120,
            }),
            Response.json({ authorization_code: "code", code_verifier: "verifier" }),
          );
        queue.push(
          Response.json({
            access_token: token(name),
            refresh_token: `refresh-${name}`,
            expires_in: 3600,
            account: { email_address: `${name}@example.test` },
            id_token: `a.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: name } })).toString("base64url")}.z`,
          }),
        );
        const { authorization, attempt } = await (await post(path, { name, kind })).json();
        if (codex) await Bun.sleep(1050);
        const code = codex
          ? undefined
          : `code#${new URL(authorization.url).searchParams.get("state")}`;
        expect(await (await post(path, { attempt, code })).json()).toEqual({ status: "connected" });
      }
      const [, chosen] = await (await site.request(path)).json();
      const sandbox = await vault.credentials.create(
        orgId,
        { name: "Sandbox", kind: "e2b", auth: "api-key", value: "test-sandbox" },
        {},
      );
      const draft = {
        id: crypto.randomUUID(),
        tasks: [{ runId: "run-one", taskId: "task-one" }],
        models: [{ catalogId: model, credentialId: chosen.id, harnesses: [harness] }],
        sandbox: "e2b",
        sandboxCredentialId: sandbox.id,
      };
      const route = `${site.base}/batches`;
      expect((await post(route, draft, 2)).ok).toBeFalse();
      const submit = await post(route, draft);
      if (submit.status !== 202) throw Error(await submit.text());
      const input = site.starts.at(-1);
      if (!input) throw Error("Missing run");
      expect(input.credentials?.subscriptionUserId).toBe(site.user.id);
      if (codex) {
        const pricing = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
        const priced = { pricing: { ...pricing, asOf: "2026-12-22", source: "test" } };
        Object.assign(input, priced);
        const find = vault.batches.find.bind(vault.batches);
        spyOn(vault.batches, "find").mockImplementation(async (id) => {
          const batch = await find(id);
          for (const run of batch?.inputs ?? []) Object.assign(run, priced);
          return batch;
        });
      }
      expect((await post(`${route}/${draft.id}/resume`, {}, 2)).status).toBe(403);
      const results: number[] = [];
      let retry: (() => Promise<Response>) | undefined;
      const fake = createFakeTaskEnv({
        async onExec(command, _options, files, record) {
          if (command.includes(codex ? "codex exec" : "claude --verbose")) {
            const vars = record.options.env;
            expect(JSON.stringify(vars)).not.toContain(token("chosen"));
            expect(JSON.stringify(vars)).not.toContain("refresh-chosen");
            const call = (id: string) => (codex ? responses(vars, id) : messages(vars, id));
            // The CLI sends a session ID without the legacy beta. Generic clients stay blocked.
            if (!codex)
              expect((await messages(vars, `dari/model/${model}`, false)).status).toBe(424);
            retry = () => call(`dari/model/${model}`);
            results.push((await call("dari/model/openai/other")).status);
            const response = await retry();
            results.push(response.status);
            const text = await response.text();
            if (codex) {
              expect((await post(path, { remove: chosen.id })).ok).toBeTrue();
              results.push((await retry()).status);
            }
            if (text.includes("served by")) files.set("/app/answer", Buffer.from("ok"));
          }
          if (command.includes("/tests/test.sh"))
            files.set(
              "/logs/verifier/reward.txt",
              Buffer.from(files.has("/app/answer") ? "1" : "0"),
            );
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      await runEvaluation(artifacts, input, {
        env,
        vault,
        taskEnvFactory: fake.factory,
        gateway: { api: { url, secret }, usage: createGatewayUsageStore(db) },
      });
      const saved = await getEvaluation(artifacts, input, input.id);
      expect(results).toEqual(codex ? [403, 200, 403] : [403, 200]);
      expect(saved?.trials[0]?.modelVerified).toBeTrue();
      expect(saved?.trials[0]?.rewards.reward).toBe(1);
      // The plan charges nothing per call, so its cost is the list price of the tokens it used.
      const tokens = { input: 8, output: 3, cacheRead: 100, cacheWrite: 0 };
      expect(saved?.trials[0]?.tokenUsage).toEqual(tokens);
      // Codex's run has rates saved, here $1, $2 and $3 per million; Claude Code's reads the catalog.
      const expected = codex ? (8 * 1 + 3 * 2 + 100 * 3) / 1e6 : servedModelCost(model, tokens);
      expect(expected).toBeGreaterThan(0);
      expect(saved?.trials[0]?.apiCostUsd).toBeCloseTo(expected ?? 0, 12);
      expect(saved?.trials[0]?.billedCostUsd).toBeUndefined();
      expect((await retry?.())?.status).toBe(403);
      expect(providers).toEqual([`Bearer ${token("chosen")}`]);
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      server.close();
      await site.close();
    }
  });
