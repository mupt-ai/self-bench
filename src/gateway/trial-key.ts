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

// Solver and subagent models are pinned; a judge may use any model on its provider.
const credentialId = z.union([z.uuid(), z.literal(MANAGED_MODEL_CREDENTIAL)]);
const model = z.string().regex(/^[^/\s]+\/\S+$/);
const thinking = z.enum(pinnedLevels).optional();

const keySchema = z
  .object({
    orgId: z.number().int(),
    subscription: z
      .strictObject({
        userId: z.number().int().positive(),
        claim: z.uuid(),
        index: z.number().int().nonnegative(),
      })
      .optional(),
    /**
     * A private Codex subscription funding a task-generation stage or docs-suggestion job, served
     * only while its saved generation/job record matches the owner, credential, and model.
     */
    generation: z
      .strictObject({
        userId: z.number().int().positive(),
        runId: z.string().min(1),
        stage: z.enum(["author", "verifier", "docs-suggestions"]),
        grant: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        docsJob: z.strictObject({ repoId: z.number().int().positive(), id: z.uuid() }).optional(),
      })
      .optional(),
    credentialId: credentialId.optional(),
    model: model.optional(),
    subagent: z.strictObject({ model, credentialId, thinking }).optional(),
    thinking,
    // Custom endpoints default to Chat Completions and may choose their own effort.
    api: z.enum(customEndpointApis).optional(),
    endpointEffort: z.literal(true).optional(),
    // Only solvers explicitly granted network access may use provider-side tools.
    webTools: z.literal(true).optional(),
    judge: z
      .object({
        credentialId: z.uuid(),
        provider: z.string().min(1),
        // A private Codex subscription judge: one grading attempt of one trial of the run in
        // `tags.run`, served only while `grant` is that trial's open one (evaluation-judge-grants.ts).
        subscription: z
          .strictObject({
            userId: z.number().int().positive(),
            index: z.number().int().nonnegative(),
            grant: z.uuid(),
          })
          .optional(),
      })
      .optional(),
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
  .refine(
    (key) =>
      !key.subscription ||
      (!!key.model &&
        !!key.credentialId &&
        key.credentialId !== MANAGED_MODEL_CREDENTIAL &&
        !key.generation &&
        !key.subagent &&
        !key.judge &&
        !key.api &&
        !key.endpointEffort),
  )
  .refine(
    (key) =>
      !key.generation ||
      (!!key.model &&
        key.model.startsWith("openai/") &&
        !!key.credentialId &&
        key.credentialId !== MANAGED_MODEL_CREDENTIAL &&
        !key.subscription &&
        !key.subagent &&
        !key.judge &&
        !key.api &&
        !key.endpointEffort &&
        (key.generation.stage === "docs-suggestions"
          ? Boolean(key.generation.docsJob) && !key.generation.grant
          : !key.generation.docsJob && Boolean(key.generation.grant))),
  )
  .refine((key) => !key.judge?.subscription || (key.judge.provider === "openai" && !!key.tags.run))
  .refine((key) => !key.subagent || key.subagent.model !== key.model);

/** Signed by the worker, validated by the API without a database lookup. */
export type TrialKey = Readonly<z.infer<typeof keySchema>>;
export type TrialJudge = NonNullable<TrialKey["judge"]>;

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
  return key.success && key.data.expiresAt > now ? key.data : undefined;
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
