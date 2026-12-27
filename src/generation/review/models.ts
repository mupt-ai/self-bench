import { createGateway } from "@mupt-ai/dari-gateway";
import { z } from "zod";
import type { GenerationReviewer } from "../../code-review/validation/generate.js";
import { catalogModel } from "../../gateway/catalog.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../../gateway/platform.js";
import { routeFor } from "../../gateway/routing.js";
import { signTrialKey } from "../../gateway/trial-key.js";
import type { DatasetJob, DatasetKey } from "./types.js";

export class GenerationStopped extends Error {}

export async function batchModels(
  deps: SelfBenchGatewayDeps,
  key: Pick<DatasetKey, "orgId">,
  scope: DatasetJob["scope"],
) {
  if (!deps.checkSpendCap) throw new Error("Batch generation requires gateway spend tracking");
  return Promise.all(
    scope.reviewers.map(async ({ credentialId, model: id }) => {
      const credential = await deps.credentials.find(key.orgId, credentialId);
      const model = catalogModel(id);
      const route = model && credential && routeFor(model, credential.kind);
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
  return models.map(({ id, credentialId, model }) => ({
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
      const gateway = createGateway(
        selfBenchOptions({
          ...deps,
          recordUsage(entry) {
            costUsd = entry.costUsd;
            deps.recordUsage(entry);
          },
        }),
      );
      const response = await gateway
        .fetch(
          new Request("https://gateway.invalid/v1/chat/completions", {
            method: "POST",
            signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
            headers: {
              authorization: `Bearer ${signTrialKey(grant, deps.secret)}`,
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
          }),
        )
        .catch(() => {
          throw new GenerationStopped("Model cost could not be confirmed");
        });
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
