import { handle, type SubscriptionCredentials } from "@mupt-ai/dari-gateway/sdk";
import type { createGatewayUsageStore } from "../usage-store.js";

/** Serves one call on a private subscription and records its tokens against the account. */
export function serveSubscription(
  request: Request,
  usage: ReturnType<typeof createGatewayUsageStore>,
  call: {
    orgId: number;
    credentialId: string;
    model: string;
    credentials: SubscriptionCredentials;
    tags: Readonly<Record<string, string>>;
  },
) {
  const { orgId, credentialId, model, credentials, tags } = call;
  return handle(request, {
    routes: [{ model, credentials }],
    onUsage: ({ inputTokens, outputTokens }) =>
      usage.record({
        orgId,
        credentialId,
        model,
        tags,
        inputTokens,
        outputTokens,
        requestId: crypto.randomUUID(),
        status: "completed",
        costSource: null,
        costUsd: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
      }),
  });
}
