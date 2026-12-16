import type { IncomingMessage, ServerResponse } from "node:http";
import { platformModelKey } from "../contracts/config/managed.js";
import type { Database } from "../db/client.js";
import { validateEndpoint } from "../db/credential-endpoints.js";
import type { Vault } from "../db/vault.js";
import { reportError } from "../lib/telemetry/sentry.js";
import { dariLinkApp, dariLinkGrants } from "./dari-link/link.js";
import { gatewayModelPrice, listedModelConfig, servedModelCost } from "./live-catalog.js";
import { gatewayRoute } from "./mount.js";
import { type SelfBenchGatewayDeps, withManagedModel } from "./platform.js";
import { createSpendCapGuard, readOrgSpendCap } from "./spend-cap.js";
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
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): SelfBenchGatewayDeps {
  const usage = createGatewayUsageStore(db);
  const spendCap = createSpendCapGuard({
    spendTotals: usage.spendTotals,
    orgMonthlyCap: (orgId) => readOrgSpendCap(vault.records, orgId),
    env,
  });
  return {
    secret,
    credentials: withManagedModel(vault.credentials, platformModelKey(env)),
    modelConfig: listedModelConfig,
    modelPrice: gatewayModelPrice,
    servedModelCost,
    endpoint: (endpoint) => validateEndpoint(endpoint, env),
    dariLink: dariLinkGrants(vault.credentials, dariLinkApp(env)),
    checkSpendCap: spendCap.check,
    recordUsage: (entry) => {
      const persist = usage.record(entry);
      spendCap.track(entry, persist);
      void persist.catch((error) => reportError(error, { tags: { route: "gateway" } }));
    },
    captureError: (error) => reportError(error, { tags: { route: "gateway" } }),
  };
}
