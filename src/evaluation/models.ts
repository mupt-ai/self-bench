import type { AgentContract, AgentProtocol } from "../contracts/agent-contract.js";
import {
  type BuiltinHarness,
  builtinHarnesses,
  type Harness,
  harnessIds,
  harnessLabel,
  harnessLabels,
  isBuiltinHarness,
} from "../contracts/harnesses.js";
import type { ThinkingLevel } from "../contracts/models.js";
import { type GatewayId, gatewayIds, gatewayModelId, isGateway } from "../model-gateways/index.js";
import { type CatalogModel, withReferencePricing } from "./catalog.js";

export { type BuiltinHarness, type Harness, harnessIds, harnessLabel, harnessLabels };

export const harnessOptions = harnessIds.map((id) => ({ id, label: harnessLabels[id] }));

/** Harnesses any OpenAI- or Anthropic-compatible endpoint can drive, gateways included. */
export const openHarnesses: BuiltinHarness[] = harnessIds.filter(
  (id) => !builtinHarnesses[id].exclusiveProvider,
);

export function evaluationTaskKey(runId: string, taskId: string): string {
  return JSON.stringify([runId, taskId]);
}

/**
 * Whether a provider credential can drive a harness speaking `protocol` (built-in or BYO contract).
 * OpenAI serves no Anthropic Messages, Anthropic serves no Responses, Meta and gateways serve all
 * open protocols, and Muse Code's `meta` protocol runs only on Meta (or Dari Link).
 */
export function protocolSupportedByProvider(
  protocol: AgentProtocol | "meta",
  provider: CatalogModel["provider"],
): boolean {
  if (protocol === "meta") return provider === "meta";
  if (provider === "openai") return protocol !== "anthropic-messages";
  if (provider === "anthropic") return protocol !== "openai-responses";
  if (provider === "dari") return true;
  if (provider === "custom" || provider === "meta" || isGateway(provider)) return true;
  return false;
}

/** Built-in harnesses a direct provider key can drive (vendor-exclusive harness first). */
function nativeProviderHarnesses(provider: CatalogModel["provider"]): BuiltinHarness[] {
  // Dari's router serves Pi, Codex, and Claude Code directly/through the gateway.
  if (provider === "dari") return ["pi", "codex", "claude-code"];
  const exclusive = harnessIds.filter((id) => builtinHarnesses[id].exclusiveProvider === provider);
  const open = openHarnesses.filter((id) =>
    protocolSupportedByProvider(builtinHarnesses[id].protocol, provider),
  );
  return [...exclusive, ...open];
}

/**
 * Every credential route for a model: its native provider (if any), each gateway serving it, and
 * Amazon Bedrock where it serves it.
 */
export function modelRoutes(model: CatalogModel): CatalogModel[] {
  // A model only a Dari connection lists (linkedCatalogModels) has that one route.
  if (model.provider === "dari-link") return [model];
  const native = nativeProviderHarnesses(model.provider);
  const { pricing: _pricing, ...gatewayModel } = model;
  return [
    ...(!isGateway(model.provider)
      ? [withReferencePricing({ ...model, harnesses: [...native] })]
      : []),
    ...(model.provider === "custom"
      ? [
          {
            ...gatewayModel,
            provider: "openai" as const,
            // An OpenAI key serves no Messages, so the custom model there keeps OpenAI's harnesses.
            harnesses: [...nativeProviderHarnesses("openai")],
          },
        ]
      : []),
    ...gatewayIds.flatMap((gateway) => {
      const routed = gatewayRouteModel(model, gateway);
      const thinking = model.gatewayThinking?.[gateway];
      return routed
        ? [
            withReferencePricing({
              ...gatewayModel,
              provider: gateway,
              model: routed,
              harnesses: [...openHarnesses],
              ...(thinking ? { thinking } : {}),
            }),
          ]
        : [];
    }),
    // Bedrock is called through the gateway, which speaks every harness's protocol to it.
    ...(model.bedrock
      ? [
          withReferencePricing({
            ...gatewayModel,
            provider: "amazon-bedrock" as const,
            model: model.bedrock,
            harnesses: [...openHarnesses],
          }),
        ]
      : []),
  ];
}

/** The id `gateway` receives for the model: its listed id, or a typed custom model id as is. */
function gatewayRouteModel(model: CatalogModel, gateway: GatewayId): string | undefined {
  if (model.provider === "custom") return model.model;
  if (model.gateways) return model.gateways[gateway];
  if (isGateway(model.provider)) return model.provider === gateway ? model.model : undefined;
  return gatewayModelId(gateway, `${model.provider}/${model.model}`);
}

export function routeFor(model: CatalogModel, provider: string) {
  return modelRoutes(model).find((route) => route.provider === provider);
}

/** The built-in harnesses some credential runs the model on, for a row whose credential is unchosen. */
export function modelHarnesses(model: CatalogModel): BuiltinHarness[] {
  const routed = new Set(modelRoutes(model).flatMap((route) => route.harnesses));
  return harnessIds.filter((harness) => routed.has(harness));
}

/** Whether `route` can run `harness` (either a built-in harness or a declarative BYO contract). */
export function routeSupportsHarness(
  route: Pick<CatalogModel, "provider" | "harnesses">,
  harness: Harness,
  contract?: Pick<AgentContract, "name" | "protocol">,
): boolean {
  if (contract && harness === contract.name) {
    return route.provider === "dari-link"
      ? true
      : protocolSupportedByProvider(contract.protocol, route.provider);
  }
  return route.harnesses.includes(harness);
}

/**
 * The levels a route offers its harnesses: the model's own that every harness accepts, or the
 * model's own until a credential is chosen. BYO contracts accept any thinking level (pinned in
 * the gateway and optionally forwarded via `thinking_env`).
 */
export function thinkingOptions(model: CatalogModel, harnesses: Harness[]): ThinkingLevel[] {
  const levels = (model.provider === "custom" ? undefined : model.thinking)?.filter((level) =>
    harnesses.every(
      (harness) => !isBuiltinHarness(harness) || level in builtinHarnesses[harness].thinking,
    ),
  );
  return levels?.length ? levels : ["default"];
}

/** The level a row runs at when none is chosen: high where offered, else the first offered. */
export function defaultThinking(levels: readonly ThinkingLevel[]): ThinkingLevel {
  return levels.includes("high") ? "high" : (levels[0] ?? "default");
}

export function thinkingArguments(harness: Harness, level?: ThinkingLevel): string[] {
  if (!isBuiltinHarness(harness)) return [];
  const { thinkingArgument, thinking } = builtinHarnesses[harness];
  const value = level && thinking[level];
  return value ? ["--agent-kwarg", `${thinkingArgument}=${value}`] : [];
}
