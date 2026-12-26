import { findModel } from "../../contracts/models.js";
import { type PiModelsFiles, piModelsFiles } from "../../gateway/pi-models.js";
import { gateways, isGateway } from "../../gateway/registry.js";

/** Pi is pinned independently of the model catalog. Supply metadata for newer defaults it lacks. */
export function generationPiModels(
  id: string,
  provider: string,
  model: string,
): PiModelsFiles | undefined {
  const listed = piModelsFiles(provider, model);
  if (listed) return listed;
  const entry = findModel(id);
  if (!entry) return undefined;
  const name = entry.nativeModel ?? entry.id;
  const contextWindow =
    name === "gpt-6.3-astra" || name === "gpt-6.2-sol"
      ? 1_050_000
      : name === "claude-fable-5-2" || name === "claude-opus-5-6" || name === "claude-sonnet-5-6"
        ? 1_000_000
        : undefined;
  if (!contextWindow) return undefined;
  const transport =
    provider === "openai"
      ? { api: "openai-responses", baseUrl: "https://api.openai.com/v1" }
      : provider === "anthropic"
        ? { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }
        : isGateway(provider)
          ? {
              api: provider === "vercel-ai-gateway" ? "anthropic-messages" : "openai-completions",
              baseUrl:
                provider === "vercel-ai-gateway"
                  ? "https://ai-gateway.vercel.sh"
                  : gateways[provider].baseUrl,
            }
          : undefined;
  if (!transport) return undefined;
  return {
    models: JSON.stringify({
      providers: {
        [provider]: {
          ...transport,
          models: [
            {
              id: model,
              name: entry.label,
              input: ["text", "image"],
              reasoning: true,
              contextWindow,
              maxTokens: 128_000,
              ...(transport.api === "anthropic-messages"
                ? {
                    compat: {
                      forceAdaptiveThinking: true,
                      ...(provider === "vercel-ai-gateway" ? { allowEmptySignature: true } : {}),
                    },
                    thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
                  }
                : {}),
            },
          ],
        },
      },
    }),
  };
}
