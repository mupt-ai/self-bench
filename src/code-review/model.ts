import { createGateway } from "@mupt-ai/dari-gateway";
import { z } from "zod";
import { catalogModel } from "../gateway/catalog.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../gateway/platform.js";
import { routeFor } from "../gateway/routing.js";
import { signTrialKey } from "../gateway/trial-key.js";
import type { Completion } from "./runner.js";

// Use the same grants, endpoint policy, metering and caps as coding trials. The
// caller selects a workspace credential, never a transport URL or provider tools.
export async function reviewModel(
  deps: SelfBenchGatewayDeps,
  orgId: number,
  selection: { credentialId: string; model: string },
  run: string,
  role: "reviewer" | "grader",
): Promise<Completion> {
  const { credentialId, model: id } = selection;
  const key = await deps.credentials.find(orgId, credentialId);
  if (key?.auth !== "api-key") throw new Error("Select a saved model API key.");
  const catalog = catalogModel(id);
  const route = catalog && routeFor(catalog, key.kind);
  const model =
    key.kind === "custom" ? `custom/${id}` : route ? `${route.provider}/${route.model}` : undefined;
  if (!model || /(?:-search|:online|perplexity\/sonar)/i.test(model))
    throw new Error("Choose a supported text model without search.");
  return async (prompt) => {
    const grant = {
      orgId,
      credentialId,
      model,
      tags: { run, trial: run, role },
      expiresAt: Date.now() + 300000,
    };
    const refused = await deps.checkSpendCap?.(grant);
    if (refused) throw new Error(refused);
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
    const response = await gateway.fetch(
      new Request("https://gateway.invalid/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.timeout(180000),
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
    if (!response.ok) throw new Error(`Model request failed (${response.status}).`);
    const answer = z
      .object({
        choices: z.array(z.object({ message: z.object({ content: z.string() }) })).nonempty(),
      })
      .parse(await response.json());
    return { text: answer.choices[0]?.message.content ?? "", costUsd };
  };
}
