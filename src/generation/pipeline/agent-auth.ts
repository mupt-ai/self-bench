import { AsyncLocalStorage } from "node:async_hooks";
import { generationGrantPath } from "../../contracts/generation.js";
import type { RunRequest } from "../../contracts/index.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import { GATEWAY_PATH } from "../../gateway/connection.js";
import { catalogEntry } from "../../gateway/live-catalog.js";
import { type PiModelsFiles, piModelsFiles } from "../../gateway/pi-models.js";
import { signTrialKey } from "../../gateway/trial-key.js";
import { loadPiModelAuth, piModelAuthSecrets } from "../../harnesses/pi/model-auth.js";
import { sha256 } from "../../lib/hash.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";

/** Custom Pi provider name used when generation routes through SelfBench's Codex gateway. */
const CODEX_GATEWAY_PROVIDER = "selfbench-codex";
const CODEX_KEY_BUFFER_MS = 15 * 60_000;

const recordStore = new AsyncLocalStorage<EncryptedRecordStore>();

export function withGenerationRecords<T>(
  records: EncryptedRecordStore,
  action: () => Promise<T>,
): Promise<T> {
  return recordStore.run(records, action);
}

export interface ResolvedAgentAuth {
  readonly provider: string;
  readonly model: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly piModels?: PiModelsFiles;
  /** Destroys this attempt's open gateway grant if sandbox startup fails before running. */
  readonly revoke?: () => Promise<void>;
}

/**
 * Resolves what a generation sandbox needs for Pi model auth:
 * - For a private Codex subscription (`provider === "openai-codex"`): opens a per-attempt grant
 *   in the encrypted record store, signs a short-lived gateway `TrialKey` bound to that grant,
 *   and writes a custom `models.json` pointing Pi's OpenAI Responses transport at `/gateway/v1`.
 *   OAuth tokens never leave the gateway, and `closeAgentGrant` revokes the key when the sandbox
 *   finishes.
 * - For API keys and managed access: loads the worker-resolved provider key directly.
 */
export async function resolveAgentAuth(input: {
  readonly run: RunRequest;
  readonly prefix: string;
  readonly label: string;
  readonly stage: "author" | "verifier";
  readonly timeoutMs: number;
  readonly callback: SandboxCallback;
  readonly records?: EncryptedRecordStore;
}): Promise<ResolvedAgentAuth> {
  const { run, prefix, label, stage, timeoutMs, callback } = input;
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
  const records = input.records ?? recordStore.getStore();
  if (
    !records ||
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
  const grant = sha256(prefix);
  const path = generationGrantPath(run.runId, grant);
  const expiresAt = Date.now() + timeoutMs + CODEX_KEY_BUFFER_MS;
  await records.destroy(path);
  await records.write(path, { userId, credentialId, model, stage, expiresAt }, 0);
  const key = signTrialKey(
    {
      orgId,
      credentialId,
      model,
      thinking: run.authoring.reasoningEffort,
      generation: { userId, runId: run.runId, stage, grant },
      tags: { run: run.runId, stage: label },
      expiresAt,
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
    revoke: () => records.destroy(path),
  };
}

/** Revokes the per-attempt Codex gateway grant for a finished generation sandbox. */
export async function closeAgentGrant(
  prefix: string,
  records: EncryptedRecordStore | undefined = recordStore.getStore(),
): Promise<void> {
  if (!records) return;
  const runId = /^runs\/([a-z0-9][a-z0-9-]{2,62})\//.exec(prefix)?.[1];
  if (!runId) return;
  await records.destroy(generationGrantPath(runId, sha256(prefix))).catch(() => undefined);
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
