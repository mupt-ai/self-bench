import type { RunRequest } from "../../contracts/index.js";
import { GATEWAY_PATH } from "../../gateway/connection.js";
import { catalogEntry } from "../../gateway/live-catalog.js";
import { type PiModelsFiles, piModelsFiles } from "../../gateway/pi-models.js";
import { signTrialKey } from "../../gateway/trial-key.js";
import { loadPiModelAuth, piModelAuthSecrets } from "../../harnesses/pi/model-auth.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";

/** Custom Pi provider name used when generation routes through SelfBench's Codex gateway. */
const CODEX_GATEWAY_PROVIDER = "selfbench-codex";
const CODEX_KEY_BUFFER_MS = 15 * 60_000;

export interface ResolvedAgentAuth {
  readonly provider: string;
  readonly model: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly piModels?: PiModelsFiles;
}

/**
 * Resolves what a generation sandbox needs for Pi model auth:
 * - For a private Codex subscription (`provider === "openai-codex"`): signs a short-lived,
 *   stage-bound gateway `TrialKey` and writes a custom `models.json` pointing Pi's OpenAI
 *   Responses transport at SelfBench's `/gateway/v1`. OAuth tokens never leave the gateway.
 * - For API keys and managed access: loads the worker-resolved provider key directly.
 */
export async function resolveAgentAuth(input: {
  readonly run: RunRequest;
  readonly label: string;
  readonly stage: "author" | "verifier";
  readonly timeoutMs: number;
  readonly callback: SandboxCallback;
}): Promise<ResolvedAgentAuth> {
  const { run, label, stage, timeoutMs, callback } = input;
  if (run.authoring.provider !== "openai-codex") {
    const auth = await loadPiModelAuth();
    const piModels = run.authoring.piModels ?? piModelsFiles(auth.provider, run.authoring.model);
    return {
      provider: auth.provider,
      model: run.authoring.model,
      secrets: piModelAuthSecrets(auth),
      ...(piModels ? { piModels } : {}),
    };
  }

  const generation = run.generation;
  const credentialId = generation?.settings.modelCredentialId;
  const userId = generation?.subscriptionUserId;
  if (
    !generation ||
    generation.settings.modelAccess !== "credential" ||
    !credentialId ||
    userId === undefined ||
    !run.authoring.model.startsWith("openai/")
  ) {
    throw new Error("Codex subscription generation configuration is incomplete.");
  }
  const orgId = generation.orgId ?? generation.ownerId;
  const model = run.authoring.model;
  const requestModel = `dari/model/${model}`;
  const key = signTrialKey(
    {
      orgId,
      credentialId,
      model,
      thinking: run.authoring.reasoningEffort,
      generation: { userId, runId: run.runId, stage },
      tags: { run: run.runId, stage: label },
      expiresAt: Date.now() + timeoutMs + CODEX_KEY_BUFFER_MS,
    },
    callback.secret,
  );
  return {
    provider: CODEX_GATEWAY_PROVIDER,
    model: requestModel,
    secrets: { OPENAI_API_KEY: key },
    piModels: {
      models: codexGatewayPiModels(callback.url, model, requestModel),
    },
  };
}

function codexGatewayPiModels(apiUrl: string, model: string, requestModel: string): string {
  const known = catalogEntry(model);
  const baseUrl = `${apiUrl.replace(/\/+$/, "")}${GATEWAY_PATH}/v1`;
  const price = known?.price;
  return JSON.stringify({
    providers: {
      [CODEX_GATEWAY_PROVIDER]: {
        api: "openai-responses",
        baseUrl,
        apiKey: "$OPENAI_API_KEY",
        models: [
          {
            id: requestModel,
            name: known?.name ?? model,
            input: known?.input_modalities.includes("image") ? ["text", "image"] : ["text"],
            reasoning: true,
            contextWindow: known?.context_window ?? 272_000,
            maxTokens: known?.max_output_tokens ?? 128_000,
            ...(price
              ? {
                  cost: {
                    input: price.input,
                    output: price.output,
                    cacheRead: price.cached_input,
                    cacheWrite: price.cache_write,
                  },
                }
              : {}),
          },
        ],
      },
    },
  });
}
