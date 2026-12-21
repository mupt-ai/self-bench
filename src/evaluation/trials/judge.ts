import type { CredentialInfo } from "../../db/credentials.js";
import type { GatewayConnection } from "../../gateway/connection.js";
import { gatewayIds, isGateway } from "../../gateway/registry.js";
import {
  type HostVariable,
  hostVariables,
  JUDGE_VARIABLES,
} from "../../harnesses/harbor/host-variables.js";
import { isRecord } from "../../lib/util.js";

/** Credential kinds whose keys can judge: the gateway serves any of their provider's models. */
const JUDGE_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "meta",
  "amazon-bedrock",
  ...gatewayIds,
]);

/**
 * The judge variables a gateway connection provides: the trial key at the gateway's OpenAI and
 * Anthropic addresses, which serve any model of the judge credential's provider in either protocol.
 */
export function judgeEnvironment(
  connection: Pick<GatewayConnection, "key" | "openAiBase" | "anthropicBase">,
): Record<string, string> {
  const { key, openAiBase } = connection;
  return {
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: openAiBase,
    OPENAI_API_BASE: openAiBase,
    ANTHROPIC_API_KEY: key,
    ANTHROPIC_BASE_URL: connection.anthropicBase,
    OPENROUTER_API_KEY: key,
    OPENROUTER_API_BASE: openAiBase,
  };
}

/**
 * Why `credential` can't call a task's LLM judge, if it can't: an API key the gateway serves its
 * provider's models on, or a Dari connection the gateway forwards the judge's calls to
 * (gateway/dari-link/judge.ts), which gives the judge every variable it may read. A connection
 * must serve some model to any app: a Claude or Muse plan's models run only on its own agent.
 */
export function judgeCredentialRefusal(
  credential: Pick<CredentialInfo, "kind" | "auth" | "linkModels" | "subscription">,
): string | undefined {
  // A private subscription serves the judge only as Codex does, on OpenAI's models.
  if (credential.subscription)
    return credential.subscription === "openai_codex" &&
      credential.auth === "codex-login" &&
      credential.linkModels?.models.some((model) => model.id.startsWith("openai/"))
      ? undefined
      : "Only a connected Codex subscription can judge";
  if (credential.auth === "dari-link")
    return credential.linkModels?.prefixes.length ||
      credential.linkModels?.models.some((model) => !model.only)
      ? undefined
      : "The judge's Dari connection serves no model outside Claude Code or Muse Code";
  return credential.auth === "api-key" && JUDGE_PROVIDERS.has(credential.kind)
    ? undefined
    : "The judge credential must be a Dari connection, or an API key for a model provider or a gateway";
}

/**
 * Gives a published task's `env` tables their host variables for one trial, from `judge` (the
 * gateway's variables for the trial key) and nothing else. The native verifier receives concrete
 * values in memory, not templates for the old Harbor subprocess. Keep verifier-only variables
 * out of the solver environment. A gateway solver
 * holds the same key and address there; only Dari's router, called directly, holds its own, which
 * a sandbox-read judge variable cannot replace. Any other variable must be unset, so its default
 * applies. Returns the refusal when the trial can't run.
 */
export function judgeTrial(
  variables: readonly HostVariable[],
  child: NodeJS.ProcessEnv,
  judge: Readonly<Record<string, string>>,
): { child: NodeJS.ProcessEnv; verifierEnv: string[] } | { refusal: string } {
  const next = { ...child };
  const verifierEnv = new Set<string>();
  for (const { name, key, verifierOnly, required, fallback } of variables) {
    const value = JUDGE_VARIABLES.has(name) ? judge[name] : undefined;
    if (value === undefined) {
      if (required && JUDGE_VARIABLES.has(name))
        return { refusal: `The task's judge needs ${name}: select a judge credential` };
      // Not the judge's: it takes its default, never the worker's value (such as the solver's own
      // key under the same name). The verifier's is set to it outright; the sandbox's can't be.
      if (child[name] === undefined) continue;
      if (verifierOnly && fallback !== undefined) verifierEnv.add(`${key}=${fallback}`);
      else return { refusal: `The task reads ${name} from the worker` };
      continue;
    }
    if (verifierOnly) verifierEnv.add(`${key}=${value}`);
    else if (child[name] !== undefined && child[name] !== value)
      return {
        refusal: `The task's sandbox reads ${name}, which the model being tested also uses: a judge in the sandbox cannot share it`,
      };
    else next[name] = value;
  }
  return { child: next, verifierEnv: [...verifierEnv] };
}

type KnownJudgeVendor = "anthropic" | "openai";
const VENDOR_LABEL: Record<KnownJudgeVendor, string> = {
  anthropic: "Anthropic/Claude",
  openai: "OpenAI",
};
const ENV_DEFAULT = /^\$\{[^}:]+:-(.*)\}$/s;

function inferJudgeVendor(modelName: string): KnownJudgeVendor | undefined {
  const bare = modelName.trim().replace(/^dari\/model\//, "");
  if (!bare) return undefined;
  const lower = bare.toLowerCase();
  if (lower.startsWith("anthropic/") || /^claude(?:[-_.]|$)/.test(lower)) return "anthropic";
  if (lower.startsWith("openai/") || /^(?:gpt-|o[134](?:[-_.]|$)|chatgpt-)/.test(lower)) {
    return "openai";
  }
  return undefined;
}

function explicitJudgeModels(config: Record<string, unknown>): string[] {
  const models: string[] = [];
  const collectEnv = (env: unknown, onlyJudgeNamed: boolean) => {
    if (!isRecord(env)) return;
    for (const [key, raw] of Object.entries(env)) {
      if (typeof raw !== "string") continue;
      const isModelKey = onlyJudgeNamed
        ? /(?:JUDGE|EVAL|USER).*MODEL$/i.test(key)
        : /(?:^|_)MODEL$/i.test(key);
      if (!isModelKey) continue;
      const trimmed = raw.trim();
      const defaulted = ENV_DEFAULT.exec(trimmed);
      const value = defaulted
        ? (defaulted[1] ?? "").trim()
        : trimmed.startsWith("${")
          ? ""
          : trimmed;
      if (value) models.push(value);
    }
  };
  const verifier = isRecord(config.verifier) ? config.verifier : undefined;
  if (verifier) {
    if (typeof verifier.model === "string" && verifier.model.trim()) {
      models.push(verifier.model.trim());
    }
    collectEnv(verifier.env, false);
  }
  const env = isRecord(config.environment) ? config.environment : undefined;
  if (env) collectEnv(env.env, true);
  return models;
}

/**
 * Preflights whether `credential` can serve the judge vendor/model known from `task.toml` or
 * required judge key variables before any solver spend occurs. Unknown/custom models, gateways,
 * and credentials without known model lists are never rejected on guesses.
 */
export function judgeCompatibilityRefusal(
  credential: Pick<CredentialInfo, "kind" | "auth" | "linkModels" | "subscription">,
  target: {
    readonly config?: Record<string, unknown>;
    readonly requiredVariables?: readonly string[];
  },
): string | undefined {
  const hints = target.config ? explicitJudgeModels(target.config) : [];
  const requiredVendors = new Map<KnownJudgeVendor, string>();
  for (const model of hints) {
    const vendor = inferJudgeVendor(model);
    if (vendor && !requiredVendors.has(vendor)) requiredVendors.set(vendor, model);
  }
  if (requiredVendors.size === 0) {
    const required = new Set(
      target.requiredVariables ??
        (target.config
          ? hostVariables(target.config)
              .filter((v) => v.required && JUDGE_VARIABLES.has(v.name))
              .map((v) => v.name)
          : []),
    );
    const hasAnthropic = required.has("ANTHROPIC_API_KEY");
    const hasOpenAi = required.has("OPENAI_API_KEY");
    const hasOpenAiBase = required.has("OPENAI_BASE_URL") || required.has("OPENAI_API_BASE");
    const hasOpenRouter = required.has("OPENROUTER_API_KEY");
    if (hasAnthropic && !hasOpenAi && !hasOpenRouter) {
      requiredVendors.set("anthropic", "ANTHROPIC_API_KEY");
    } else if (hasOpenAi && !hasOpenAiBase && !hasAnthropic && !hasOpenRouter) {
      // Only treat bare OPENAI_API_KEY (without a custom OpenAI-compatible base URL) as OpenAI-only.
      requiredVendors.set("openai", "OPENAI_API_KEY");
    }
  }
  if (credential.subscription) {
    for (const [vendor, evidence] of requiredVendors)
      if (vendor !== "openai")
        return `The task's judge requires ${VENDOR_LABEL[vendor]} (${evidence}), which a Codex subscription cannot serve`;
    const served = credential.linkModels?.models;
    for (const hint of hints) {
      const bare = hint
        .trim()
        .replace(/^dari\/model\//, "")
        .replace(/^openai\//, "");
      if (
        inferJudgeVendor(hint) === "openai" &&
        served &&
        !served.some((m) => m.id === `openai/${bare}`)
      )
        return `The task's judge uses ${bare}, which this Codex subscription does not serve`;
    }
    return undefined;
  }
  if (requiredVendors.size === 0) return undefined;

  if (credential.auth === "api-key") {
    if (isGateway(credential.kind)) return undefined;
    if (credential.kind !== "openai" && credential.kind !== "anthropic") return undefined;
    for (const [vendor, evidence] of requiredVendors) {
      if (credential.kind !== vendor) {
        return `The task's judge requires ${VENDOR_LABEL[vendor]} (${evidence}), which the selected ${VENDOR_LABEL[credential.kind]} credential cannot serve`;
      }
    }
    return undefined;
  }

  if (credential.auth === "dari-link") {
    const served = credential.linkModels;
    if (!served || served.prefixes.length > 0) return undefined;
    const usable = served.models.filter((entry) => !entry.only);
    if (usable.length === 0) return judgeCredentialRefusal(credential);
    for (const [vendor, evidence] of requiredVendors) {
      const matches = usable.some(
        (entry) => entry.id.startsWith(`${vendor}/`) || inferJudgeVendor(entry.id) === vendor,
      );
      if (!matches) {
        return `The task's judge requires ${VENDOR_LABEL[vendor]} (${evidence}), which this Dari connection cannot serve`;
      }
    }
  }
  return undefined;
}
