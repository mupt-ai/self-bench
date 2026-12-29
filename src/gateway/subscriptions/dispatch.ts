import { requestsCost } from "@mupt-ai/dari-gateway/models";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { evaluations, trials } from "../../db/evaluation-schema.js";
import type { Vault } from "../../db/vault.js";
import { servedModelCost } from "../live-catalog.js";
import type { GatewayUsage } from "../platform.js";
import type { TrialKey } from "../trial-key.js";
import type { createGatewayUsageStore } from "../usage-store.js";
import { accounts } from "./accounts.js";
import { generationCall } from "./generation.js";
import { judgeCall } from "./judge.js";
import { serveSubscription } from "./serve.js";

/**
 * A signed trial key is useful only while its exact solver attempt is active, while its trial is
 * being graded (judge.ts), or while its generation run is authorized (generation.ts).
 */
export function subscriptionHandler(
  db: Database,
  vault: Vault,
  usage: ReturnType<typeof createGatewayUsageStore>,
  recordUsage?: (entry: GatewayUsage) => void,
) {
  return async (key: TrialKey, request: Request) => {
    if (key.judge?.subscription) return judgeCall(db, vault, usage, key, request);
    if (key.generation) return generationCall(db, vault, usage, key, request, recordUsage);
    const { orgId, model, subscription, credentialId, tags } = key;
    const refused = () =>
      Response.json({ error: { message: "Private subscription unavailable." } }, { status: 403 });
    if (!subscription || !model || !credentialId || !tags.run || request.method !== "POST")
      return refused();
    const codex = tags.harness === "codex";
    if (
      (!codex && tags.harness !== "claude-code") ||
      new URL(request.url).pathname !== (codex ? "/v1/responses" : "/v1/messages") ||
      !model.startsWith(codex ? "openai/" : "anthropic/")
    )
      return refused();
    try {
      const body = await request.clone().json();
      if (body?.model !== `dari/model/${model}`) return refused();
      const [run] = await db
        .select({ batch: evaluations.batchId })
        .from(evaluations)
        .innerJoin(trials, eq(trials.evaluationId, evaluations.id))
        .where(
          and(
            eq(evaluations.id, tags.run),
            eq(evaluations.status, "running"),
            isNull(evaluations.deletedAt),
            eq(trials.trialIndex, subscription.index),
            eq(trials.claim, subscription.claim),
            eq(trials.harness, codex ? "codex" : "claude-code"),
            eq(trials.status, "running"),
            isNotNull(trials.solverStartedAt),
            isNull(trials.agentFinishedAt),
          ),
        );
      if (!run?.batch) return refused();
      const batch = await vault.batches.find(run.batch);
      const input = batch?.inputs.find((i) => i.id === tags.run);
      if (
        !input ||
        batch?.orgId !== orgId ||
        input.credentials?.subscriptionUserId !== subscription.userId ||
        input.credentials.modelCredentialId !== credentialId ||
        input.modelName !== `dari-link/${model}` ||
        (await vault.scopeOrg?.(input)) !== orgId
      )
        return refused();
      const credentials = await accounts(vault, { orgId, userId: subscription.userId }).current(
        credentialId,
      );
      if (credentials.provider !== (codex ? "openai_codex" : "anthropic_claude_code"))
        return refused();
      return await serveSubscription(request, usage, {
        orgId,
        credentialId,
        model,
        credentials,
        tags,
        // The run's own rates, as its results show them; the catalog may not list a new model yet.
        listCost: (used) =>
          input.pricing ? requestsCost(input.pricing, [used]) : servedModelCost(model, used),
      });
    } catch {
      return refused();
    }
  };
}
