import type { IncomingMessage, ServerResponse } from "node:http";
import { platformModelKey } from "../contracts/config/managed.js";
import type { Database } from "../db/client.js";
import { validateEndpoint } from "../db/credential-endpoints.js";
import { createUsageStore } from "../db/usage.js";
import type { Vault } from "../db/vault.js";
import { reportError } from "../lib/telemetry/sentry.js";
import { dariLinkApp, dariLinkGrants } from "./dari-link/link.js";
import { gatewayModelPrice, listedModelConfig, servedModelCost } from "./live-catalog.js";
import { gatewayRoute } from "./mount.js";
import { type SelfBenchGatewayDeps, withManagedModel } from "./platform.js";
import { createSpendCapGuard, readOrgSpendCap } from "./spend-cap.js";
import { embedded } from "./subscriptions/accounts.js";
import { subscriptionHandler } from "./subscriptions/dispatch.js";
import { MANAGED_MODEL_CREDENTIAL } from "./trial-key.js";
import { createGatewayUsageStore } from "./usage-store.js";

/**
 * The model gateway trials call with a trial key, over the org's own keys in the vault and the
 * platform's OpenRouter key for managed model access. Resolves true when it answered the request.
 * The gateway service serves it (gateway/main.ts); so does the API, for a local stack and for
 * trials whose sandboxes reach the API's host without a load balancer in front.
 */
export function selfBenchGateway(
  db: Database,
  vault: Vault,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): (request: IncomingMessage, url: URL, response: ServerResponse) => Promise<boolean> {
  return gatewayRoute(gatewayDependencies(db, vault, secret, env));
}

export function gatewayDependencies(
  db: Database,
  vault: Vault,
  secret: string = crypto.randomUUID(),
  env: NodeJS.ProcessEnv = process.env,
): SelfBenchGatewayDeps {
  const ledger = createUsageStore(db);
  const usage = createGatewayUsageStore(db);
  const spendCap = createSpendCapGuard({
    spendTotals: usage.spendTotals,
    orgMonthlyCap: (orgId) => readOrgSpendCap(vault.records, orgId),
    env,
  });
  return {
    secret,
    ...(embedded(env) ? { subscription: subscriptionHandler(db, vault, usage) } : {}),
    credentials: withManagedModel(vault.credentials, platformModelKey(env)),
    modelConfig: listedModelConfig,
    modelPrice: gatewayModelPrice,
    servedModelCost,
    endpoint: (endpoint) => validateEndpoint(endpoint, env),
    dariLink: dariLinkGrants(vault.credentials, dariLinkApp(env)),
    checkSpendCap: spendCap.check,
    recordUsage: (entry) => {
      // Record tokens at the gateway, even if the sandbox dies before returning its file.
      if (entry.docsModel && entry.tags.run && (entry.inputTokens || entry.outputTokens)) {
        const managed = entry.credentialId === MANAGED_MODEL_CREDENTIAL;
        void ledger
          .record({
            runId: entry.tags.run,
            orgId: entry.orgId,
            stage: "docs-suggestions",
            sandboxId: `gateway-${entry.requestId}`,
            managed,
            managedModel: managed,
            managedSandbox: false,
            sandboxSeconds: 0,
            model: entry.docsModel,
            ...(entry.costUsd != null && { modelCostUsd: entry.costUsd }),
            tokens: {
              input: entry.inputTokens ?? 0,
              output: entry.outputTokens ?? 0,
              cacheRead: entry.cacheReadTokens ?? 0,
              cacheWrite: entry.cacheWriteTokens ?? 0,
            },
          })
          .catch((error) => reportError(error, { tags: { route: "docs-usage" } }));
      }
      const persist = usage.record(entry);
      spendCap.track(entry, persist);
      void persist.catch((error) => reportError(error, { tags: { route: "gateway" } }));
    },
    captureError: (error) => reportError(error, { tags: { route: "gateway" } }),
  };
}
