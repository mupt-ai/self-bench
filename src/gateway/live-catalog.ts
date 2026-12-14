import { createLiveCatalog } from "@mupt-ai/dari-gateway";
import { registry, setDariModelNames } from "./registry.js";

// Bare ids are resolved only against vendors we support directly.
const live = await createLiveCatalog({ registry, providers: ["openai", "anthropic", "meta"] });
export const {
  catalogEntry,
  servedModelCost,
  gatewayModelPrice,
  listedModelConfig,
  refreshGateway,
} = live;
setDariModelNames((id) => live.catalogEntry(id)?.name);

/**
 * When true (`SELFBENCH_OFFLINE_CATALOG=true`), server processes keep only the bundled model
 * catalog and never reach out to public OpenRouter or Vercel AI Gateway endpoints at boot or
 * hourly — for air-gapped or private-VPC on-prem deployments.
 */
function offlineCatalogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SELFBENCH_OFFLINE_CATALOG?.trim();
  if (!raw || raw === "false") return false;
  if (raw === "true") return true;
  throw new Error('SELFBENCH_OFFLINE_CATALOG must be "true" or "false"');
}

export function keepGatewaysFresh(env: NodeJS.ProcessEnv = process.env) {
  return live.keepGatewaysFresh({ offline: offlineCatalogEnabled(env) });
}
