import { createGateway } from "@mupt-ai/dari-gateway";
import { z } from "zod";
import { catalogModel } from "../gateway/catalog.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../gateway/platform.js";
import { routeFor } from "../gateway/routing.js";
import { signTrialKey } from "../gateway/trial-key.js";
import type { Completion } from "./runner.js";

export const REVIEW_MODEL_CALL_TIMEOUT_MS = 180_000;

export function reviewModelCallSignal(runDeadline?: AbortSignal): AbortSignal {
  const callTimeout = AbortSignal.timeout(REVIEW_MODEL_CALL_TIMEOUT_MS);
  return runDeadline ? AbortSignal.any([runDeadline, callTimeout]) : callTimeout;
}

// Use the same grants, endpoint policy, metering and caps as coding trials. The
// caller selects a workspace credential, never a transport URL or provider tools.
export async function reviewModel(
  deps: SelfBenchGatewayDeps,
  orgId: number,
  selection: { credentialId: string; model: string },
  run: string,
  role: "reviewer" | "grader" | "novel-judge-1" | "novel-judge-2",
  deadline?: AbortSignal,
  meter?: { begin(): Promise<void>; record(cost: number): Promise<void> },
): Promise<Completion> {
  const { credentialId, model: id } = selection;
  const key = await deps.credentials.find(orgId, credentialId);
  if (key?.auth !== "api-key" || key.kind === "custom" || key.endpoint)
    throw new Error("Select a saved API key for a hosted catalog model.");
  const catalog = catalogModel(id);
  const route = catalog && routeFor(catalog, key.kind);
  const model = route ? `${route.provider}/${route.model}` : undefined;
  if (!model || /(?:-search|:online|perplexity\/sonar)/i.test(model))
    throw new Error("Choose a supported text model without search.");
  if (!(await deps.credentials.secret(orgId, credentialId))?.value)
    throw new Error("The selected workspace API key is unavailable.");
  return async (prompt) => {
    deadline?.throwIfAborted();
    const grant = {
      orgId,
      credentialId,
      model,
      tags: { run, trial: run, role },
      expiresAt: Date.now() + 300000,
    };
    const refused = await deps.checkSpendCap?.(grant);
    if (refused) throw new Error(refused);
    deadline?.throwIfAborted();
    await meter?.begin();
    deadline?.throwIfAborted();
    let costUsd: number | null = null;
    let checkpoint: Promise<void> | undefined;
    let checkpointError = false;
    const gateway = createGateway(
      selfBenchOptions({
        ...deps,
        recordUsage(entry) {
          costUsd = entry.costUsd;
          if (meter && costUsd !== null && Number.isFinite(costUsd) && costUsd >= 0) {
            checkpoint ??= meter.record(costUsd).catch(() => {
              checkpointError = true;
            });
          }
          deps.recordUsage(entry);
        },
      }),
    );
    let text: string;
    try {
      const response = await gateway.fetch(
        new Request("https://gateway.invalid/v1/chat/completions", {
          method: "POST",
          signal: reviewModelCallSignal(deadline),
          headers: {
            authorization: `Bearer ${signTrialKey(grant, deps.secret)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: `dari/model/${model}`,
            messages: [{ role: "user", content: prompt }],
            max_tokens: 8192,
            stream: false,
          }),
        }),
      );
      // Usage may be reported only when the body is drained, including on non-OK responses.
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(`Model request failed (${response.status}).`);
      const answer = z
        .object({
          choices: z.array(z.object({ message: z.object({ content: z.string() }) })).nonempty(),
        })
        .parse(body);
      text = answer.choices[0]?.message.content ?? "";
    } finally {
      // Do not allow the next call (or terminal status) to race the durable spend checkpoint.
      await checkpoint;
    }
    if (checkpointError) throw new Error("Model cost could not be saved.");
    if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0)
      throw new Error("Model cost could not be confirmed.");
    return { text, costUsd };
  };
}
