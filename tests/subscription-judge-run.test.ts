import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { createVault } from "../src/db/vault.js";
import { getEvaluation } from "../src/evaluation/store.js";
import { gradeTrial } from "../src/evaluation/trials/grade.js";
import { trialInput } from "../src/evaluation/trials/input.js";
import { selfBenchGateway } from "../src/gateway/serve.js";
import { createGatewayUsageStore } from "../src/gateway/usage-store.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { runEvaluation } from "./support/evaluation-run.js";
import { createFakeTaskEnv } from "./support/fake-task-env.js";
import { responses } from "./support/gateway-trial-api.js";
import { responsesStream } from "./support/gateway-upstream.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "./support/harbor-registry.js";
import { connect, providers } from "./support/private-accounts.js";
import { testKey } from "./support/test-key.js";

const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
const secret = "x".repeat(48);

// The real app, worker, sign-in SDK, gateway and encrypted SQL. Scripted provider and sandbox.
for (const mode of ["shared", "separate"] as const)
  test(`a ${mode}-verifier task is judged on the owner's Codex plan while it is graded`, async () => {
    const toml = harborTaskToml("golf/judged").replace(
      "[verifier.env]\n",
      `[verifier.env]\nOPENAI_API_KEY = "\${OPENAI_API_KEY}"\nOPENAI_BASE_URL = "\${OPENAI_BASE_URL}"\n`,
    );
    const task = publishedTask("golf/judged", {
      "task.toml":
        mode === "separate"
          ? toml.replace("[verifier]\n", '[verifier]\nenvironment_mode = "separate"\n')
          : toml,
    });
    const harbor = fakeHarborRegistry({ "golf/bench@latest": [task] });
    const site = await evaluationServer(undefined, { registryFetch: harbor.fetch }, env);
    const vault = createVault(site.db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
    const usage = createGatewayUsageStore(site.db);
    const serve = selfBenchGateway(site.db, vault, secret, env);
    const server = createServer(
      (req, res) => void serve(req, new URL(req.url ?? "/", "http://localhost"), res),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    const url = `http://127.0.0.1:${address.port}`;
    const script = providers([site.origin, url], () => responsesStream("gpt-6.1-terra"));
    try {
      const post = (route: string, body: unknown) =>
        site.request(route, { method: "POST", body: JSON.stringify(body) });
      expect((await post(site.benchmarks, { reference: "golf/bench" })).status).toBe(202);
      const codex = await connect(site, script.replies, "openai_codex", "Plan");
      const credential = async (kind: string) =>
        (
          await (
            await post("/api/orgs/avyay/credentials", { name: kind, kind, value: testKey(kind) })
          ).json()
        ).id as string;
      const batch = await post(`${site.benchmarks}/golf/bench/evaluations/batches`, {
        id: crypto.randomUUID(),
        models: [
          {
            catalogId: "gpt-6-sol",
            credentialId: await credential("openai"),
            harnesses: ["codex"],
          },
        ],
        sandbox: "e2b",
        sandboxCredentialId: await credential("e2b"),
        judgeCredentialId: codex.id,
      });
      if (batch.status !== 202) throw Error(await batch.text());
      const input = site.starts.at(-1);
      if (!input) throw Error("Missing run");

      const verifier = { statuses: [] as number[], keys: [] as NodeJS.ProcessEnv[] };
      const fake = createFakeTaskEnv({
        onStart: (opts, files) => {
          if (!opts.source.taskName.endsWith("-verifier"))
            files.set("/logs/artifacts/opt/selfbench/agent.patch", Buffer.from("diff"));
        },
        async onExec(command, options, files) {
          if (!command.includes("bash /tests/test.sh"))
            return { exitCode: 0, stdout: "", stderr: "" };
          const vars = options.env ?? {};
          verifier.keys.push(vars);
          const reply = await responses(vars, "gpt-6.1-terra", { store: false });
          verifier.statuses.push(reply.status);
          files.set("/logs/verifier/reward.txt", Buffer.from(reply.ok ? "1" : "0"));
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      const options = {
        env,
        vault,
        taskEnvFactory: fake.factory,
        gateway: { api: { url, secret }, usage },
      };
      await runEvaluation(site.artifacts, input, options);
      const reward = async () =>
        (await getEvaluation(site.artifacts, input, input.id))?.trials[0]?.rewards.reward;
      expect(verifier.statuses).toEqual([200]);
      expect(await reward()).toBe(1);
      expect(script.calls.map((c) => c.path)).toHaveLength(1);
      // The judge's key reaches nothing once its trial is graded.
      expect((await responses(verifier.keys[0] ?? {}, "gpt-6.1-terra")).status).toBe(403);

      if (mode === "separate") {
        await gradeTrial(site.artifacts, trialInput(input, 0), 0, options);
        expect(verifier.statuses).toEqual([200, 200]);
        expect((await responses(verifier.keys[1] ?? {}, "gpt-6.1-terra")).status).toBe(403);
        // With the plan disconnected, a re-grade is refused before any sandbox starts.
        const starts = fake.starts.length;
        await post("/api/orgs/avyay/subscriptions", { remove: codex.id });
        await expect(gradeTrial(site.artifacts, trialInput(input, 0), 0, options)).rejects.toThrow(
          "Private judge subscription unavailable",
        );
        expect(fake.starts).toHaveLength(starts);
      }
    } finally {
      script.restore();
      server.closeAllConnections();
      server.close();
      await site.close();
    }
  });
