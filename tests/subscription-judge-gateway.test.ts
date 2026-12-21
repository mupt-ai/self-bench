import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { eq } from "drizzle-orm";
import { gatewayRequests, orgMembers } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import {
  initialEvaluation,
  requireEvaluations,
  saveEvaluation,
  updateEvaluation,
} from "../src/evaluation/store.js";
import { gatewayConnection } from "../src/gateway/connection.js";
import { selfBenchGateway } from "../src/gateway/serve.js";
import { readTrialKey, signTrialKey } from "../src/gateway/trial-key.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { responses } from "./support/gateway-trial-api.js";
import { responsesStream } from "./support/gateway-upstream.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "./support/harbor-registry.js";
import { accessToken, connect, providers } from "./support/private-accounts.js";
import { testKey } from "./support/test-key.js";

const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
const secret = "x".repeat(48);
const judged = publishedTask("golf/judged", {
  "task.toml": harborTaskToml("golf/judged").replace(
    "[verifier.env]\n",
    `[verifier.env]\nOPENAI_API_KEY = "\${OPENAI_API_KEY}"\n`,
  ),
});
const judgeCall = { tools: [{ type: "function", name: "grade", strict: true, parameters: {} }] };

test("the gateway serves a private Codex judge only while its trial is graded", async () => {
  const harbor = fakeHarborRegistry({ "golf/bench@latest": [judged] });
  const site = await evaluationServer(undefined, { registryFetch: harbor.fetch }, env);
  const vault = createVault(site.db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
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
    const { db, user, outsider } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    const post = (route: string, body: unknown) =>
      site.request(route, { method: "POST", body: JSON.stringify(body) });
    expect((await post(site.benchmarks, { reference: "golf/bench" })).status).toBe(202);
    const codex = await connect(site, script.replies, "openai_codex", "Plan");
    const other = await connect(site, script.replies, "openai_codex", "Other", 2);
    const credential = async (kind: string) =>
      (
        await (
          await post("/api/orgs/avyay/credentials", { name: kind, kind, value: testKey(kind) })
        ).json()
      ).id as string;
    const batch = await post(`${site.benchmarks}/golf/bench/evaluations/batches`, {
      id: crypto.randomUUID(),
      models: [
        { catalogId: "gpt-6-sol", credentialId: await credential("openai"), harnesses: ["codex"] },
      ],
      sandbox: "e2b",
      sandboxCredentialId: await credential("e2b"),
      judgeCredentialId: codex.id,
    });
    if (batch.status !== 202) throw Error(await batch.text());
    const input = site.starts.at(-1);
    if (!input) throw Error("Missing run");
    await saveEvaluation(site.artifacts, initialEvaluation(input, "GPT"));
    const store = requireEvaluations(site.artifacts);
    const grade = (
      change: (trial: { status: string; claim?: string }) => void,
      status = "running",
    ) =>
      updateEvaluation(site.artifacts, input, input.id, (run) => {
        run.status = status as never;
        const [trial] = run.trials;
        if (trial) change(trial);
      });
    const key = (grant: string, userId = user.id, credentialId = codex.id) =>
      gatewayConnection(url, secret, {
        orgId,
        judge: { credentialId, provider: "openai", subscription: { userId, index: 0, grant } },
        tags: { run: input.id, trial: "0", harness: "codex" },
      });
    const call = (
      connection: ReturnType<typeof key>,
      model = "gpt-6.1-terra",
      path = "responses",
    ) =>
      path === "responses"
        ? responses(
            { OPENAI_BASE_URL: connection.openAiBase, OPENAI_API_KEY: connection.key },
            model,
            { store: false, ...judgeCall },
          )
        : fetch(`${connection.openAiBase}/${path}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${connection.key}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model, messages: [] }),
          });
    const until = () => new Date(Date.now() + 60_000);
    const grant = crypto.randomUUID();
    const mine = key(grant);

    // Nothing grades yet: the key holds no window, so neither the agent nor a leak can use it.
    expect((await call(mine)).status).toBe(403);

    // A finished trial being re-graded: open only around the verifier.
    await grade(() => {}, "completed");
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, grant, until())).toBeFalse();
    await grade((trial) => {
      trial.status = "completed";
    }, "completed");
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, grant, until())).toBeTrue();
    const served = await call(mine);
    expect(served.status).toBe(200);
    expect(await served.text()).toContain("served by");
    expect(script.calls.map((c) => c.authorization)).toEqual([`Bearer ${accessToken("Plan")}`]);
    const usage = await db
      .select()
      .from(gatewayRequests)
      .where(eq(gatewayRequests.credentialId, codex.id));
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      model: "openai/gpt-6.1-terra",
      tags: { run: input.id, judge: "true" },
    });

    // The judge asks for one JSON reply, not a stream.
    const plain = await responses(
      { OPENAI_BASE_URL: mine.openAiBase, OPENAI_API_KEY: mine.key },
      "gpt-6.1-terra",
      { stream: false, store: false, ...judgeCall },
    );
    expect(plain.status).toBe(200);
    expect((await plain.json()).output).toBeDefined();

    // Anything but a Responses call for a model the plan serves, from this account's owner, is refused.
    expect((await call(mine, "gpt-6.1-terra", "chat/completions")).status).toBe(403);
    expect((await call(mine, "gpt-5")).status).toBe(403);
    expect((await call(mine, "anthropic/claude-sonnet-5-5")).status).toBe(403);
    expect((await call(key(crypto.randomUUID()))).status).toBe(403);
    expect((await call(key(grant, outsider.id))).status).toBe(403);
    expect((await call(key(grant, outsider.id, other.id))).status).toBe(403);
    expect(script.calls).toHaveLength(2);

    // The window closes with the verifier, and only its own grant: a newer attempt's stays.
    const newer = crypto.randomUUID();
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, newer, until())).toBeTrue();
    await store.closeJudgeGrant(input.id, 0, grant);
    expect((await call(mine)).status).toBe(403);
    expect((await call(key(newer))).status).toBe(200);
    await store.closeJudgeGrant(input.id, 0, newer);
    expect((await call(key(newer))).status).toBe(403);

    // A grant lapses on its own when a worker dies with it open.
    expect(
      await store.openJudgeGrant(input, input.id, 0, undefined, grant, new Date(Date.now() - 1)),
    ).toBeTrue();
    expect((await call(mine)).status).toBe(403);

    // A live trial opens one only under the claim that holds it, while its run is running.
    const claim = crypto.randomUUID();
    await grade((trial) => {
      trial.status = "running";
      trial.claim = claim;
    });
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, grant, until())).toBeFalse();
    expect(
      await store.openJudgeGrant(input, input.id, 0, crypto.randomUUID(), grant, until()),
    ).toBeFalse();
    expect(await store.openJudgeGrant(input, input.id, 0, claim, grant, until())).toBeTrue();
    expect((await call(mine)).status).toBe(200);
    await grade(() => {}, "failed");
    expect(await store.openJudgeGrant(input, input.id, 0, claim, grant, until())).toBeFalse();

    // The account is gone, or the batch never named it: refused even inside the window.
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, grant, until())).toBeFalse();
    await grade((trial) => {
      trial.status = "completed";
    }, "completed");
    expect(await store.openJudgeGrant(input, input.id, 0, undefined, grant, until())).toBeTrue();
    expect((await call(key(grant, user.id, other.id))).status).toBe(403);
    await post("/api/orgs/avyay/subscriptions", { remove: codex.id });
    expect((await call(mine)).status).toBe(403);
  } finally {
    script.restore();
    server.closeAllConnections();
    server.close();
    await site.close();
  }
});

test("a trial key is a model or a judge, and a judge's plan grant names a grading attempt", () => {
  const base = { orgId: 1, tags: { run: "r" }, expiresAt: Date.now() + 60_000 };
  const judge = { credentialId: crypto.randomUUID(), provider: "openai" };
  const subscription = { userId: 1, index: 0, grant: crypto.randomUUID() };
  const read = (key: object) => readTrialKey(signTrialKey(key as never, secret), secret);
  expect(read({ ...base, judge: { ...judge, subscription } })).toBeDefined();
  // The solver's plan key and the judge's never merge.
  expect(
    read({
      ...base,
      model: "openai/gpt-6-luna",
      credentialId: judge.credentialId,
      judge: { ...judge, subscription },
    }),
  ).toBeUndefined();
  expect(
    read({ ...base, subscription: { userId: 1, claim: crypto.randomUUID(), index: 0 }, judge }),
  ).toBeUndefined();
  // Only Codex's vendor, and only for a run.
  expect(
    read({ ...base, judge: { ...judge, provider: "anthropic", subscription } }),
  ).toBeUndefined();
  expect(read({ ...base, tags: {}, judge: { ...judge, subscription } })).toBeUndefined();
});
