import { createModelRegistry, type GatewayId, gateways } from "@mupt-ai/dari-gateway/models";
import {
  type ModelPricing,
  type PromptTiers,
  type Rates,
  ratesPricing,
} from "../contracts/models.js";

export {
  BEDROCK,
  bedrockVendor,
  catalogModelId,
  type GatewayId,
  gatewayIds,
  gatewayModelId,
  gateways,
  isGateway,
  type ListedModel,
  modelApiKeyVariable,
} from "@mupt-ai/dari-gateway/models";

export const registry = createModelRegistry();
export const {
  bedrockModelId,
  bedrockPricing,
  setBedrockModels,
  setGatewayListing,
  findListedModel,
  piModels,
  piModelOverrides,
} = registry;

/** Fall back to the curated catalog's dated reference rates when the live listing has no price. */
export function gatewayPricing(
  gateway: GatewayId,
  id: string,
  reference?: Rates,
  referenceTiers?: PromptTiers,
): ModelPricing | undefined {
  return (
    registry.gatewayPricing(gateway, id) ??
    (reference &&
      ratesPricing(reference, gateways[gateway].modelPage(id), undefined, referenceTiers))
  );
}
