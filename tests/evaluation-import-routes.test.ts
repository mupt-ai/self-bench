import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { orgMembers } from "../src/db/schema.js";
import { initialEvaluation, saveEvaluation, updateEvaluation } from "../src/evaluation/store.js";
import type { EvaluationInput } from "../src/evaluation/types.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { fakeHarborRegistry, harborTaskToml, publishedTask } from "./support/harbor-registry.js";
import { connect, providers } from "./support/private-accounts.js";
import { testKey } from "./support/test-key.js";

const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
const files = { "app/feedback.md": "rebuilt feedback" };

const judged = publishedTask("golf/judged", {
  "task.toml": harborTaskToml("golf/judged").replace(
    "[verifier.env]\n",
    `[verifier.env]\nOPENAI_API_KEY = "\${OPENAI_API_KEY}"\nOPENAI_BASE_URL = "\${OPENAI_BASE_URL}"\nJUDGE_MODEL = "\${JUDGE_MODEL:-gpt-6.1-terra}"\n`,
  ),
});

test("an org admin imports a finished trial's output over the API, and a re-grade then judges on their own Codex plan", async () => {
  const harbor = fakeHarborRegistry({ "golf/bench@latest": [judged] });
  const regrades: { input: EvaluationInput; indices: number[] }[] = [];
  const site = await evaluationServer(
    undefined,
    {
      registryFetch: harbor.fetch,
      async regrade(input, indices) {
        regrades.push({ input, indices });
        return true;
      },
    },
    env,
  );
  const script = providers([site.origin], () => new Response(null, { status: 500 }));
  try {
    const { db, user, outsider, apiKeys } = site;
    await db
      .insert(orgMembers)
      .values({ orgId: site.repo.orgId, userId: outsider.id, role: "member", source: "invite" });
    const send = (path: string, method: string, body?: unknown, as: number | null = 1, key = "") =>
      site.request(
        path,
        {
          method,
          ...(body === undefined
            ? {}
            : { body: typeof body === "string" ? body : JSON.stringify(body) }),
          ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
        },
        as,
      );
    const credential = async (kind: string) =>
      (
        await (
          await send("/api/orgs/avyay/credentials", "POST", {
            name: kind,
            kind,
            value: testKey(kind),
          })
        ).json()
      ).id as string;
    expect((await send(site.benchmarks, "POST", { reference: "golf/bench" })).status).toBe(202);
    const [openai, sandbox] = [await credential("openai"), await credential("e2b")];
    const codex = await connect(site, script.replies, "openai_codex", "Plan");
    const batch = await send(`${site.benchmarks}/golf/bench/evaluations/batches`, "POST", {
      id: crypto.randomUUID(),
      models: [{ catalogId: "gpt-6-sol", credentialId: openai, harnesses: ["codex"] }],
      sandbox: "e2b",
      sandboxCredentialId: sandbox,
      judgeCredentialId: openai,
    });
    if (batch.status !== 202) throw Error(await batch.text());
    const input = site.starts.at(-1);
    if (!input) throw Error("Missing run");
    await saveEvaluation(site.artifacts, initialEvaluation(input, "Test model"));
    const route = `${site.benchmarks}/golf/bench/evaluations/${input.id}`;
    const output = `${route}/trials/0/output`;
    const body = { files, source: "rebuilt from transcript" };

    // Not finished yet.
    expect((await send(output, "PUT", body)).status).toBe(409);
    await updateEvaluation(site.artifacts, input, input.id, (run) => {
      for (const trial of run.trials) trial.status = "completed";
    });

    // Admins only, through the app or a write key; never a member, a read key, or another method.
    expect((await send(output, "PUT", body, 2)).status).toBe(403);
    const read = await apiKeys.create(user.id, { name: "read", scope: "read" });
    expect((await send(output, "PUT", body, null, read.secret)).status).toBe(403);
    expect((await send(output, "POST", body)).status).toBe(405);
    expect((await send(output, "PUT", "{")).status).toBe(400);
    expect((await send(output, "PUT", { files, source: "" })).status).toBe(400);
    expect((await send(output, "PUT", { ...body, extra: 1 })).status).toBe(400);
    expect((await send(output, "PUT", { files: { "../x": "y" }, source: "s" })).status).toBe(400);
    expect((await send(`${route}/trials/7/output`, "PUT", body)).status).toBe(404);

    const write = await apiKeys.create(user.id, { name: "write", scope: "write" });
    const saved = await send(output, "PUT", body, null, write.secret);
    expect(saved.status).toBe(201);
    const marker = (await saved.json()).importedOutput;
    expect(marker).toMatchObject({
      by: "avyay",
      source: "rebuilt from transcript",
      files: ["app/feedback.md"],
    });
    const again = await send(output, "PUT", body);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ unchanged: true, importedOutput: marker });
    expect(
      (await send(output, "PUT", { ...body, files: { "app/feedback.md": "other" } })).status,
    ).toBe(409);

    // The trial record shows the marker, and the files are the trial's saved output.
    const shown = await (await send(route, "GET")).json();
    expect(shown.trials[0].importedOutput).toEqual(marker);
    expect(shown.trials[0].solverArchiveKey).toContain("/solver/0.imported-");

    // The re-grade judges on the owner's plan, in place of the key the run saved; others can't.
    expect(
      (await send(`${route}/regrade`, "POST", { judgeCredentialId: codex.id }, 2)).status,
    ).toBe(400);
    const regrade = await send(`${route}/regrade`, "POST", { judgeCredentialId: codex.id });
    if (regrade.status !== 202) throw Error(await regrade.text());
    expect(regrades.at(-1)?.input.credentials).toMatchObject({
      judgeCredentialId: codex.id,
      judgeSubscriptionUserId: user.id,
      sandboxCredentialId: sandbox,
    });
    expect(regrades.at(-1)?.indices).toEqual([0]);

    // Another member's private judge on the reservation is theirs alone to re-grade or import for.
    expect((await send(`${route}/regrade`, "POST", {}, 2)).status).toBe(403);
    expect((await send(output, "PUT", body, 2)).status).toBe(403);
    // Even as an admin: the plan on the reservation is the owner's, whatever the run started with.
    await db.update(orgMembers).set({ role: "admin" }).where(eq(orgMembers.userId, outsider.id));
    const refused = await send(`${route}/trials/0/output`, "PUT", body, 2);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toContain("subscription owner");
  } finally {
    script.restore();
    await site.close();
  }
});
