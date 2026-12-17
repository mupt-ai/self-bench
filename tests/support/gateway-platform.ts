// Test-only inspection of the installed SDK’s router. The public gateway exposes only fetch.
import { createEmbeddedPlatform } from "../../node_modules/@mupt-ai/dari-gateway/dist/platform/embedded.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../../src/gateway/platform.js";

// Inspect the resolved provider config without sending traffic to a real provider (e.g. AWS).
export function selfBenchPlatform(deps: SelfBenchGatewayDeps) {
  return createEmbeddedPlatform(selfBenchOptions(deps));
}
