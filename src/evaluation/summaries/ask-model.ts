import { randomBytes } from "node:crypto";
import { platformModelKey } from "../../contracts/config/managed.js";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import { FAILURE_SUMMARY_MODEL, findModel, type ThinkingLevel } from "../../contracts/models.js";
import { validateEndpoint } from "../../db/credential-endpoints.js";
import type { Vault } from "../../db/vault.js";
import { completeModel } from "../../gateway/complete.js";
import {
  gatewayModelPrice,
  listedModelConfig,
  servedModelCost,
} from "../../gateway/live-catalog.js";
import { withManagedModel } from "../../gateway/managed-model.js";
import { MANAGED_MODEL_CREDENTIAL } from "../../gateway/trial-key.js";
import { redactOutput } from "../trials/output.js";
import type { FailureSummary } from "../types.js";
import { explanationModel, headerSecrets } from "./explanation-model.js";

const TIMEOUT_MS = 5 * 60_000;

export interface AskOptions {
  readonly vault?: Vault;
  /** The worker's environment, which holds the platform key; process.env by default. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly redact: (text: string) => string;
  readonly signal?: AbortSignal | undefined;
}

/** A model to ask, and the key that pays for it. */
interface AskedModel {
  readonly orgId: number;
  readonly credentialId: string;
  /** The gateway's id for it, `provider/model`. */
  readonly model: string;
  /** The catalog id, or a custom endpoint's model id, recorded with its answer. */
  readonly name: string;
  readonly thinking: ThinkingLevel;
  readonly maxTokens?: number | undefined;
  /** Its key and headers, cut out of what it reads and writes. */
  readonly secrets: readonly string[];
}

/** The saved key and model a person chose, for `what` they asked for in the scope. */
export async function chosenModel(
  what: "Explanation" | "Audit" | "Summary",
  scope: EvaluationScope,
  { orgId, credentialId, model }: { orgId: number; credentialId: string; model: string },
  options: AskOptions,
): Promise<AskedModel> {
  if ((await options.vault?.scopeOrg?.(scope)) !== orgId)
    throw new Error(`${what} repository or benchmark is unavailable in this organization.`);
  const credential = await options.vault?.credentials.find(orgId, credentialId);
  if (!credential) throw new Error(`${what} API key is unavailable.`);
  const selected = explanationModel(credential, model, options.env ?? process.env);
  const secret = await options.vault?.credentials.secret(orgId, credentialId);
  if (!secret?.value) throw new Error(`${what} API key is unavailable.`);
  return {
    ...selected,
    orgId,
    credentialId,
    name: model,
    secrets: [secret.value, ...headerSecrets(secret.headers)],
  };
}

/** SelfBench's own model for explanations; undefined on a deployment without the platform key. */
export function platformModel(options: AskOptions): AskedModel | undefined {
  const key = platformModelKey(options.env ?? process.env);
  const model = findModel(FAILURE_SUMMARY_MODEL);
  if (!key || !model) return undefined;
  return {
    // No organization pays for it.
    orgId: 0,
    credentialId: MANAGED_MODEL_CREDENTIAL,
    model: `openrouter/${model.openRouter}`,
    name: FAILURE_SUMMARY_MODEL,
    thinking: "high",
    secrets: [key],
  };
}

/**
 * The model's answer about the material. Throws when it gives none: a `ModelKeyRejectedError`
 * when its provider refused the key. A failed call is never sent again, since it may be paid for.
 */
export async function askModel(
  asked: AskedModel,
  material: string,
  prompt: {
    system: string;
    ask: string;
    /** The most characters of the answer kept; all of it by default. */
    limit?: number;
    /** How long the model may take; five minutes by default. */
    timeoutMs?: number;
  },
  options: AskOptions,
): Promise<FailureSummary> {
  const environment = options.env ?? process.env;
  const redact = (text: string) => options.redact(redactOutput(text, asked.secrets));
  const timeoutMs = prompt.timeoutMs ?? TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  let answer: string;
  try {
    answer = await completeModel(
      {
        // The grant never leaves this process.
        secret: randomBytes(32).toString("hex"),
        credentials: withManagedModel(
          options.vault?.credentials ?? {
            find: async () => undefined,
            secret: async () => undefined,
          },
          platformModelKey(environment),
        ),
        endpoint: (endpoint) => validateEndpoint(endpoint, environment),
        modelConfig: listedModelConfig,
        modelPrice: gatewayModelPrice,
        servedModelCost,
        recordUsage: () => {},
        // The failure is thrown to the caller, which decides whether to report it.
        captureError: () => {},
      },
      {
        orgId: asked.orgId,
        credentialId: asked.credentialId,
        model: asked.model,
        ...(asked.thinking === "default" ? {} : { thinking: asked.thinking }),
        tags: {},
        expiresAt: Date.now() + timeoutMs,
      },
      {
        system: prompt.system,
        prompt: `${redact(material)}\n\n${prompt.ask}`,
        maxTokens: asked.maxTokens,
        retries: 0,
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      },
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    if (timeout.aborted)
      throw new Error(`The model did not answer within ${timeoutMs / 60_000} minutes.`);
    if (error instanceof Error) error.message = redact(error.message);
    throw error;
  }
  const text = redact(answer.trim()).slice(0, prompt.limit);
  if (!text) throw new Error("The model gave no answer. Try again in a few minutes.");
  return { text, model: asked.name };
}
