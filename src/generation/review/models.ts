import { createGateway } from "@mupt-ai/dari-gateway";
import { z } from "zod";
import { verificationPlanModel } from "../../code-review/validation/contracts.js";
import type { GenerationReviewer } from "../../code-review/validation/generate.js";
import type { Vault } from "../../db/vault.js";
import { catalogModel } from "../../gateway/catalog.js";
import { servedModelCost } from "../../gateway/live-catalog.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../../gateway/platform.js";
import { routeFor } from "../../gateway/routing.js";
import { type Account, accounts } from "../../gateway/subscriptions/accounts.js";
import { serveSubscription } from "../../gateway/subscriptions/serve.js";
import { signTrialKey } from "../../gateway/trial-key.js";
import type { DatasetJob, DatasetKey } from "./types.js";

export class GenerationStopped extends Error {}

/** The API ends a request after 15 minutes. This leaves room for one last 3-minute call and its reads. */
const STEP_MS = 10 * 60_000;

/** Starts no call late in a request, so a slow PR fails alone instead of being cut off mid-call. */
export function withinRequest(
  reviewers: readonly GenerationReviewer[],
  started: number,
): GenerationReviewer[] {
  return reviewers.map((reviewer) => ({
    ...reviewer,
    async complete(...question) {
      if (Date.now() - started > STEP_MS) throw new Error("The step ran out of time");
      return reviewer.complete(...question);
    },
  }));
}

export async function batchModels(
  deps: SelfBenchGatewayDeps,
  key: Pick<DatasetKey, "orgId" | "userId">,
  scope: DatasetJob["scope"],
  vault?: Vault,
) {
  if (!deps.checkSpendCap) throw new Error("Batch generation requires gateway spend tracking");
  const mine = deps.subscription && vault?.memberRecords ? accounts(vault, key) : undefined;
  let plans: Promise<Account[]> | undefined;
  return Promise.all(
    scope.reviewers.map(async ({ credentialId, model: id }) => {
      const credential = await deps.credentials.find(key.orgId, credentialId);
      const model = catalogModel(id);
      if (!model) throw new Error("Choose a supported non-search text model");
      if (!credential && mine) {
        plans ??= mine.list();
        const account = (await plans).find((a) => a.id === credentialId);
        const planModel = account && verificationPlanModel(id, account);
        if (!planModel || /(?:-search|:online)/i.test(`${id} ${planModel}`))
          throw new GenerationStopped("Codex subscription or model unavailable");
        return { id, credentialId, model: planModel, current: () => mine.current(credentialId) };
      }
      const route = credential && routeFor(model, credential.kind);
      if (
        !route ||
        credential?.auth !== "api-key" ||
        credential.endpoint ||
        credential.kind === "custom" ||
        /(?:-search|:online|perplexity\/sonar)/i.test(`${id} ${route.model}`)
      )
        throw new Error("Choose supported non-search text models and hosted workspace API keys");
      return { id, credentialId, model: `${route.provider}/${route.model}` };
    }),
  );
}

export function generationReviewers(
  deps: SelfBenchGatewayDeps,
  key: DatasetKey,
  scope: DatasetJob["scope"],
  pull: number,
  models: Awaited<ReturnType<typeof batchModels>>,
  live: () => Promise<boolean>,
  signal: AbortSignal,
): GenerationReviewer[] {
  return models.map(({ id, credentialId, model, current }) => ({
    model: id,
    async complete(instructions, evidence, phase) {
      if (signal.aborted || !(await live()))
        throw new GenerationStopped("Repository access is no longer available");
      const grant = {
        orgId: key.orgId,
        credentialId,
        model,
        expiresAt: Date.now() + 300000,
        ...(scope.maxCostUsd !== undefined && { spendCap: { runUsd: scope.maxCostUsd } }),
        tags: { run: key.id, trial: `${key.id}/${pull}`, role: `review-dataset-${phase}` },
      };
      if (await deps.checkSpendCap?.(grant)) throw new GenerationStopped("Model spend cap reached");
      let costUsd: number | null = null;
      const recordUsage: SelfBenchGatewayDeps["recordUsage"] = (entry) => {
        costUsd = entry.costUsd;
        deps.recordUsage(entry);
      };
      const request = new Request("https://gateway.invalid/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
        headers: {
          ...(!current && { authorization: `Bearer ${signTrialKey(grant, deps.secret)}` }),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: `dari/model/${model}`,
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: JSON.stringify(evidence) },
          ],
          max_tokens: 4096,
          stream: false,
        }),
      });
      let response: Response;
      try {
        if (current) {
          const credentials = await current();
          if (credentials.provider !== "openai_codex") throw new Error("Unavailable");
          response = await serveSubscription(
            request,
            {
              async record(entry) {
                recordUsage(entry);
              },
            },
            {
              orgId: key.orgId,
              credentialId,
              model,
              credentials,
              tags: grant.tags,
              listCost: (used) => servedModelCost(model, used),
            },
          );
        } else {
          response = await createGateway(selfBenchOptions({ ...deps, recordUsage })).fetch(request);
        }
      } catch {
        throw new GenerationStopped("Model access or cost could not be confirmed");
      }
      // Consume the response before looking at metering. A missing cost must not let a later call run.
      const body = await response.json().catch(() => undefined);
      if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0)
        throw new GenerationStopped("Model cost could not be confirmed");
      if (!response.ok) throw new Error("Dataset model request failed");
      return z
        .object({ choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]) })
        .parse(body).choices[0].message.content;
    },
  }));
}
