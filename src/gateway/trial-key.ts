import { z } from "zod";
import type { ThinkingLevel } from "../contracts/models.js";
import { readToken, signToken } from "../lib/signed-token.js";

/** The credential id of SelfBench's own OpenRouter account (managed model access). */
export const MANAGED_MODEL_CREDENTIAL = "managed-model";

/** A thinking level the gateway pins a trial's model to: any but the provider default. */
const pinnedLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ThinkingLevel[];
export type PinnedThinking = (typeof pinnedLevels)[number];

/** The APIs a custom endpoint can be called with besides Chat Completions. */
const customEndpointApis = ["openai-responses", "anthropic-messages"] as const;
export type CustomEndpointApi = (typeof customEndpointApis)[number];

/**
 * What one trial's agent and judge may call through the gateway, signed by the worker and checked
 * by the API with a secret both share (as callback-grant.ts does), so nothing is stored
 * server-side. The solver's part names one credential and the one model it may serve, and the
 * model its subagents may call on a credential of its own when the run names one, which the
 * gateway pins (`strict`); the judge's names a credential whose provider's models it may call.
 */
export interface TrialKey {
  readonly orgId: number;
  /** The solver's credential; absent on a key only a judge calls with (a direct trial's). */
  readonly credentialId?: string;
  /** The gateway's model id, `provider/model`, such as `openrouter/anthropic/claude-sonnet-5-5`. */
  readonly model?: string;
  /**
   * The model the solver's subagents call (EvaluationInput.subagent) and the credential that
   * serves it: a second model of the solver's, never the judge's.
   */
  readonly subagent?: {
    readonly model: string;
    readonly credentialId: string;
    /** The level every call for it is served at; absent, the model's own default. */
    readonly thinking?: PinnedThinking;
  };
  /**
   * The thinking level every call is served at, when the trial's harness does not say it on each
   * request itself (Codex's is dropped by the gateway). Absent, each call's own level is served.
   */
  readonly thinking?: PinnedThinking;
  /**
   * The protocol a custom endpoint is called with: the one its harness speaks, Responses for Codex
   * and Messages for Claude Code, else Chat Completions.
   */
  readonly api?: CustomEndpointApi;
  /**
   * The endpoint picks each call's reasoning effort, as a router does: the gateway drops the one a
   * harness asks for and sends none. Dari refuses OpenRouter's `reasoning` field, and Codex asks
   * a model it has no metadata for (`shift-1`) for effort "none", which Shift's models refuse.
   */
  readonly endpointEffort?: true;
  /**
   * The trial's agent may use web tools (webToolsAllowed): its network is public, or the run turned
   * the harness's on. The gateway then serves the provider's own web search and fetch; absent, it
   * takes them out of every call (provider-tools.ts).
   */
  readonly webTools?: true;
  /** A task's LLM judge: any model of its credential's provider (TrialJudge). */
  readonly judge?: TrialJudge;
  /** Hard USD spend caps enforced by the gateway before forwarding model calls. */
  readonly spendCap?: {
    readonly trialUsd?: number;
    readonly runUsd?: number;
  };
  /** Attribution for the requests it makes, recorded with their usage and cost. */
  readonly tags: Readonly<Record<string, string>>;
  readonly expiresAt: number;
}

/** The credential a task's LLM judge calls with, and the provider whose models it may call. */
export interface TrialJudge {
  readonly credentialId: string;
  readonly provider: string;
}

const keySchema = z
  .object({
    orgId: z.number().int(),
    credentialId: z.union([z.uuid(), z.literal(MANAGED_MODEL_CREDENTIAL)]).optional(),
    model: z
      .string()
      .regex(/^[^/\s]+\/\S+$/)
      .optional(),
    subagent: z
      .object({
        model: z.string().regex(/^[^/\s]+\/\S+$/),
        credentialId: z.union([z.uuid(), z.literal(MANAGED_MODEL_CREDENTIAL)]),
        thinking: z.enum(pinnedLevels).optional(),
      })
      .strict()
      .optional(),
    thinking: z.enum(pinnedLevels).optional(),
    api: z.enum(customEndpointApis).optional(),
    endpointEffort: z.literal(true).optional(),
    webTools: z.literal(true).optional(),
    judge: z.object({ credentialId: z.uuid(), provider: z.string().min(1) }).optional(),
    spendCap: z
      .object({
        trialUsd: z.number().positive().finite().optional(),
        runUsd: z.number().positive().finite().optional(),
      })
      .strict()
      .optional(),
    tags: z.record(z.string(), z.string()),
    expiresAt: z.number(),
  })
  // A key serves either the model under test or a judge, never both.
  .refine(
    (key) =>
      (key.model && key.credentialId && !key.judge) ||
      (key.judge && !key.credentialId && !key.model && !key.subagent && !key.webTools),
  )
  .refine((key) => !key.subagent || key.subagent.model !== key.model);

const PREFIX = "sbk_";

export function signTrialKey(key: TrialKey, secret: string): string {
  return `${PREFIX}${signToken(key, secret)}`;
}

/** The key a token carries; undefined when it is malformed, forged, or expired. */
export function readTrialKey(
  token: string,
  secret: string,
  now = Date.now(),
): TrialKey | undefined {
  if (!token.startsWith(PREFIX)) return undefined;
  const key = keySchema.safeParse(readToken(token.slice(PREFIX.length), secret));
  return key.success && key.data.expiresAt > now ? (key.data as TrialKey) : undefined;
}

/** The credential that serves `model` for a trial: its solver model's or its subagent's. */
export function solverCredential(key: TrialKey, model: string): string | undefined {
  return model === key.model
    ? key.credentialId
    : model === key.subagent?.model
      ? key.subagent.credentialId
      : undefined;
}

/** The judge's credential, when `model` is one of the judge's provider's. */
export function judgeCredential(key: TrialKey, model: string): string | undefined {
  return key.judge && model.startsWith(`${key.judge.provider}/`)
    ? key.judge.credentialId
    : undefined;
}
