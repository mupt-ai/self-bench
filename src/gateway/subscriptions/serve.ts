import type { RequestUsage } from "@mupt-ai/dari-gateway/models";
import { handle, type SubscriptionCredentials } from "@mupt-ai/dari-gateway/sdk";
import type { createGatewayUsageStore } from "../usage-store.js";

/**
 * Serves one call on a private subscription, and records its tokens and what they would cost at the
 * model's list price: the plan itself charges nothing per call.
 */
export function serveSubscription(
  request: Request,
  usage: Pick<ReturnType<typeof createGatewayUsageStore>, "record">,
  call: {
    orgId: number;
    credentialId: string;
    model: string;
    credentials: SubscriptionCredentials;
    tags: Readonly<Record<string, string>>;
    /** What a call's tokens cost at list price; undefined for a model without one. */
    listCost: (usage: RequestUsage) => number | undefined;
  },
) {
  const { orgId, credentialId, model, credentials, tags, listCost } = call;
  return handle(request, {
    routes: [{ model, credentials }],
    onRequest: ({ summary }) => {
      const tokens = {
        input: summary.input_tokens ?? 0,
        output: summary.output_tokens ?? 0,
        cacheRead: summary.cache_read_tokens ?? 0,
        cacheWrite: summary.cache_write_tokens ?? 0,
      };
      const cost = listCost(tokens);
      return usage.record({
        orgId,
        credentialId,
        model,
        tags,
        requestId: crypto.randomUUID(),
        status: summary.status,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cacheRead,
        cacheWriteTokens: tokens.cacheWrite,
        costUsd: cost ?? null,
        costSource: cost === undefined ? null : "pricing",
      });
    },
  });
}
