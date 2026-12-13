import { createEmbeddedPlatform } from "@mupt-ai/dari-gateway";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "../../src/gateway/platform.js";

// Inspect the resolved provider config without sending traffic to a real provider (e.g. AWS).
export function selfBenchPlatform(deps: SelfBenchGatewayDeps) {
  return createEmbeddedPlatform(selfBenchOptions(deps));
}
