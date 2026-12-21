import { expect, test } from "bun:test";
import { orgMembers } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { credentialExecution } from "../src/evaluation/execution.js";
import {
  judgeCompatibilityRefusal,
  judgeCredentialRefusal,
} from "../src/evaluation/trials/judge.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "./support/harbor-registry.js";
import { connect, providers } from "./support/private-accounts.js";
import { testKey } from "./support/test-key.js";

const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
const accountsPath = "/api/orgs/avyay/subscriptions";
const refusal = "These tasks grade with an LLM judge: select a judge credential";

/** A published task whose verifier reads an OpenAI judge (a model and the gateway's address). */
const judged = publishedTask("golf/judged", {
  "task.toml": harborTaskToml("golf/judged").replace(
    "[verifier.env]\n",
    `[verifier.env]\nOPENAI_API_KEY = "\${OPENAI_API_KEY}"\nOPENAI_BASE_URL = "\${OPENAI_BASE_URL}"\nJUDGE_MODEL = "\${JUDGE_MODEL:-gpt-6.1-terra}"\n`,
  ),
});

test("a batch may name the owner's private Codex account as its judge, and nobody else's", async () => {
  const harbor = fakeHarborRegistry({ "golf/bench@latest": [judged] });
  const site = await evaluationServer(undefined, { registryFetch: harbor.fetch }, env);
  const script = providers([site.origin], () => new Response(null, { status: 500 }));
  const post = (body: unknown, user = 1) =>
    site.request(
      `${site.benchmarks}/golf/bench/evaluations/batches`,
      { method: "POST", body: JSON.stringify(body) },
      user,
    );
  try {
    const { db, user, outsider, apiKeys } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    expect(
      (
        await site.request(
          site.benchmarks,
          { method: "POST", body: JSON.stringify({ reference: "golf/bench" }) },
          1,
        )
      ).status,
    ).toBe(202);
    const codex = await connect(site, script.replies, "openai_codex", "Plan");
    const claude = await connect(site, script.replies, "anthropic_claude_code", "Work");
    // The Codex plan serves the judge's model; a Claude plan serves no OpenAI model at all.
    expect(codex.linkModels.models.map((m: { id: string }) => m.id)).toContain(
      "openai/gpt-6.1-terra",
    );
    const credential = async (kind: string, value = testKey(kind)) =>
      (
        await (
          await site.request("/api/orgs/avyay/credentials", {
            method: "POST",
            body: JSON.stringify({ name: kind, kind, value }),
          })
        ).json()
      ).id as string;
    const [openai, sandbox] = [await credential("openai"), await credential("e2b")];
    const shared = { catalogId: "gpt-6-sol", credentialId: openai, harnesses: ["codex"] };
    const draft = (judgeCredentialId?: string, models: object[] = [shared]) => ({
      id: crypto.randomUUID(),
      models,
      sandbox: "e2b",
      sandboxCredentialId: sandbox,
      ...(judgeCredentialId ? { judgeCredentialId } : {}),
    });
    const error = async (response: Response) => {
      expect(response.status).toBe(400);
      return (await response.json()).error;
    };

    expect(await error(await post(draft()))).toBe(refusal);
    // A Claude plan, a plan that is not the caller's, a key without subscriptions: none judges.
    expect(await error(await post(draft(claude.id)))).toBe(
      "Only a connected Codex subscription can judge",
    );
    expect(await error(await post(draft(codex.id), 2))).toBe(refusal);
    const plain = await apiKeys.create(user.id, { name: "plain", scope: "write" });
    const as = (secret: string, body: unknown) =>
      site.request(
        `${site.benchmarks}/golf/bench/evaluations/batches`,
        {
          method: "POST",
          body: JSON.stringify(body),
          headers: { authorization: `Bearer ${secret}` },
        },
        null,
      );
    expect(await error(await as(plain.secret, draft(codex.id)))).toBe(refusal);
    expect(site.starts).toHaveLength(0);

    // The model keeps its shared key; only the judge is the owner's plan.
    const accepted = await post(draft(codex.id));
    if (accepted.status !== 202) throw Error(await accepted.text());
    expect(site.starts.at(-1)?.credentials).toMatchObject({
      modelCredentialId: openai,
      judgeCredentialId: codex.id,
      judgeSubscriptionUserId: user.id,
    });
    expect(site.starts.at(-1)?.credentials?.subscriptionUserId).toBeUndefined();
    expect(site.starts.at(-1)?.explainFailures).toBeUndefined();

    const opted = await apiKeys.create(user.id, {
      name: "runs",
      scope: "write",
      subscriptions: true,
    });
    expect((await as(opted.secret, draft(codex.id))).status).toBe(202);

    // Opus on the Claude plan judged by the Codex plan: two accounts, one owner.
    const both = await post(
      draft(codex.id, [
        {
          catalogId: "anthropic/claude-sonnet-5-5",
          credentialId: claude.id,
          harnesses: ["claude-code"],
        },
      ]),
    );
    if (both.status !== 202) throw Error(await both.text());
    const input = site.starts.at(-1);
    expect(input?.credentials).toMatchObject({
      modelCredentialId: claude.id,
      subscriptionUserId: user.id,
      judgeCredentialId: codex.id,
      judgeSubscriptionUserId: user.id,
    });

    // A worker resolves the owner's plan as the judge, naming it by the vendor the key calls;
    // the owner's plan going away, or a different member, refuses the trial.
    const vault = createVault(db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
    const stored = site.starts.at(-2);
    if (!stored) throw Error("Missing run");
    const resolve = (run = stored, at: NodeJS.ProcessEnv = env) =>
      credentialExecution(run, "/tmp", { ...at, PATH: "/bin" }, vault, "codex");
    const execution = await resolve();
    expect(execution.judge).toEqual({ credentialId: codex.id, provider: "openai" });
    expect(execution.judgeOwner).toBe(user.id);
    expect(JSON.stringify(execution)).not.toMatch(/secret-refresh|chatgpt_account_id/);
    await expect(resolve(stored, evaluationEnv)).rejects.toThrow("judge subscription unavailable");
    expect(
      (
        await site.request(accountsPath, {
          method: "POST",
          body: JSON.stringify({ remove: codex.id }),
        })
      ).ok,
    ).toBeTrue();
    await expect(resolve()).rejects.toThrow("judge subscription unavailable");
  } finally {
    script.restore();
    await site.close();
  }
});

test("only a Codex plan that serves the task's judge model can judge", () => {
  const plan = (subscription: "openai_codex" | "anthropic_claude_code", ids: string[]) => ({
    kind: "dari-link" as const,
    auth: subscription === "openai_codex" ? ("codex-login" as const) : ("claude-login" as const),
    subscription,
    linkModels: { models: ids.map((id) => ({ id, only: "codex" as const })), prefixes: [] },
  });
  const codex = plan("openai_codex", ["openai/gpt-6.1-terra"]);
  expect(judgeCredentialRefusal(codex)).toBeUndefined();
  expect(judgeCredentialRefusal(plan("anthropic_claude_code", ["anthropic/claude-opus-4-8"]))).toBe(
    "Only a connected Codex subscription can judge",
  );
  expect(judgeCredentialRefusal({ ...codex, linkModels: { models: [], prefixes: [] } })).toBe(
    "Only a connected Codex subscription can judge",
  );
  const config = (model: string) => ({ verifier: { env: { JUDGE_MODEL: model } } });
  expect(judgeCompatibilityRefusal(codex, { config: config("gpt-6.1-terra") })).toBeUndefined();
  expect(
    judgeCompatibilityRefusal(codex, { config: config("openai/gpt-6.1-terra") }),
  ).toBeUndefined();
  expect(judgeCompatibilityRefusal(codex, { config: config("gpt-5") })).toBe(
    "The task's judge uses gpt-5, which this Codex subscription does not serve",
  );
  expect(judgeCompatibilityRefusal(codex, { config: config("claude-opus-4-8") })).toBe(
    "The task's judge requires Anthropic/Claude (claude-opus-4-8), which a Codex subscription cannot serve",
  );
});
