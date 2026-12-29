import { createLiveCatalog } from "@mupt-ai/dari-gateway";
import type { SelfBenchGatewayDeps } from "./platform.js";
import { registry, setDariModelNames } from "./registry.js";

// Bare ids are resolved only against vendors we support directly.
const live = await createLiveCatalog({ registry, providers: ["openai", "anthropic", "meta"] });
export const { catalogEntry, servedModelCost, gatewayModelPrice, refreshGateway } = live;
setDariModelNames((id) => live.catalogEntry(id)?.name);

/**
 * The gateway takes a model it has no input types for as text-only, and refuses the images Pi,
 * told by this catalog, sends it.
 */
export function listedModelConfig(
  model: string,
): ReturnType<NonNullable<SelfBenchGatewayDeps["modelConfig"]>> | undefined {
  const config = live.listedModelConfig(model);
  if (!config) return undefined;
  const image = catalogEntry(model)?.input_modalities.includes("image");
  return { ...config, input: image ? ["text" as const, "image" as const] : ["text" as const] };
}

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
