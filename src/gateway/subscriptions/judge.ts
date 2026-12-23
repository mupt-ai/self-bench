import { eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { judgeGrantOpen } from "../../db/evaluation-judge-grants.js";
import { evaluations } from "../../db/evaluation-schema.js";
import type { Vault } from "../../db/vault.js";
import { servedModelCost } from "../live-catalog.js";
import type { TrialKey } from "../trial-key.js";
import type { createGatewayUsageStore } from "../usage-store.js";
import { accounts } from "./accounts.js";
import { serveSubscription } from "./serve.js";

const MODEL = "dari/model/openai/";

/**
 * Serves a task's LLM judge call on the owner's private Codex subscription. The key must be the
 * judge key of one grading attempt: its grant is the trial's open one (evaluation-judge-grants.ts),
 * which exists only while that trial's verifier runs, or a re-grade does. The call must be a
 * Responses request for a model the account serves, and the batch must have named this account
 * and owner as the judge. The solver's own key never reaches here: a key is a model or a judge.
 */
export async function judgeCall(
  db: Database,
  vault: Vault,
  usage: ReturnType<typeof createGatewayUsageStore>,
  key: TrialKey,
  request: Request,
) {
  const refused = () =>
    Response.json({ error: { message: "Private subscription unavailable." } }, { status: 403 });
  const { orgId, tags } = key;
  const judge = key.judge;
  const owner = judge?.subscription;
  if (
    !judge ||
    !owner ||
    !tags.run ||
    request.method !== "POST" ||
    new URL(request.url).pathname !== "/v1/responses"
  )
    return refused();
  try {
    const body = await request.clone().json();
    const requested: unknown = body?.model;
    if (typeof requested !== "string" || !requested.startsWith(MODEL)) return refused();
    const model = `openai/${requested.slice(MODEL.length)}`;
    const [run] = await db
      .select({ batch: evaluations.batchId })
      .from(evaluations)
      .where(eq(evaluations.id, tags.run));
    if (!run?.batch || !(await judgeGrantOpen(db, tags.run, owner.index, owner.grant)))
      return refused();
    const batch = await vault.batches.find(run.batch);
    const input = batch?.inputs.find((i) => i.id === tags.run);
    if (
      !input ||
      batch?.orgId !== orgId ||
      input.credentials?.judgeSubscriptionUserId !== owner.userId ||
      input.credentials.judgeCredentialId !== judge.credentialId ||
      (await vault.scopeOrg?.(input)) !== orgId
    )
      return refused();
    const mine = accounts(vault, { orgId, userId: owner.userId });
    const account = (await mine.list()).find((a) => a.id === judge.credentialId);
    const serves = account?.linkModels?.models.some((m) => m.id === model);
    if (account?.subscription !== "openai_codex" || !serves) return refused();
    const credentials = await mine.current(judge.credentialId);
    if (credentials.provider !== "openai_codex") return refused();
    return await serveSubscription(request, usage, {
      orgId,
      credentialId: judge.credentialId,
      model,
      credentials,
      tags: { ...tags, judge: "true" },
      listCost: (used) => servedModelCost(model, used),
    });
  } catch {
    return refused();
  }
}
