import { z } from "zod";
import { type ArtifactRef, artifactRefSchema } from "./common.js";
import { type AuthoredTask, authoredTaskDraftSchema } from "./task.js";

const pipelineStageSchema = z.enum(["authoring", "review", "verification"]);
export type PipelineStage = z.infer<typeof pipelineStageSchema>;

export const MAX_AUTHORING_ROUNDS = 3;
/** `verify` calls available to each authoring round; each one ends the agent's turn. */
export const AUTHOR_VERIFY_BUDGET = 5;

const harborRewardsSchema = z.record(z.string(), z.number());
export type HarborRewards = z.infer<typeof harborRewardsSchema>;

const gateSchema = z.object({
  ran: z.boolean(),
  ok: z.boolean(),
  /** Actionable excerpt: error lines with context, compose diagnostics, filtered tail. */
  logTail: z.string(),
  /** The complete raw log stored next to the report. */
  log: artifactRefSchema.optional(),
});

const rewardGateSchema = gateSchema.extend({ rewards: harborRewardsSchema });

/**
 * One round's mechanical verdict on a submitted task: trusted compile (schema, policy, evidence),
 * static audit, Harbor image build, smoke command, and the nop/oracle split. Rendered as markdown
 * for the agent and stored as JSON per round.
 */
export const verifyReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    stage: pipelineStageSchema,
    round: z.number().int().positive(),
    taskId: z.string().min(1),
    compile: z.object({ ok: z.boolean(), errors: z.array(z.string()) }),
    audit: z.object({ ok: z.boolean(), blockers: z.array(z.string()) }),
    build: gateSchema.extend({ infrastructure: z.boolean() }),
    smoke: gateSchema,
    nop: rewardGateSchema,
    oracle: rewardGateSchema,
    green: z.boolean(),
  })
  .strict();

export type VerifyReport = z.infer<typeof verifyReportSchema>;

/** Layered content digests for skipping unchanged image builds and Harbor gates across turns. */
export const verificationFingerprintsSchema = z.object({
  base: z.string().regex(/^[a-f0-9]{64}$/),
  nop: z.string().regex(/^[a-f0-9]{64}$/),
  oracle: z.string().regex(/^[a-f0-9]{64}$/),
});

export type VerificationFingerprints = z.infer<typeof verificationFingerprintsSchema>;

/**
 * Reusable verification state carried across authoring turns and reviewer rounds of one candidate:
 * the archived repo snapshot, the built shared base image, and passed gate results by fingerprint.
 */
export interface VerifyCache {
  readonly snapshot?: ArtifactRef;
  readonly base?: { readonly digest: string; readonly image: string };
  readonly nop?: {
    readonly digest: string;
    readonly build: VerifyReport["build"];
    readonly smoke: VerifyReport["smoke"];
    readonly nop: VerifyReport["nop"];
  };
  readonly oracle?: {
    readonly digest: string;
    readonly oracle: VerifyReport["oracle"];
  };
}

export interface VerifyOutcome {
  readonly report: VerifyReport;
  /** Stored JSON report for this round. */
  readonly reportRef: ArtifactRef;
  /** The compiled Harbor bundle; absent when compilation failed. */
  readonly task?: AuthoredTask;
  /** Shared base image verified on this check, ready for final agent/verifier baking on acceptance. */
  readonly baseImage?: string;
  /** Lightweight gate task (without repo snapshots) matching `task.bundle`. */
  readonly gate?: ArtifactRef;
  /** Updated reusable state for the next turn or round of this candidate. */
  readonly cache?: VerifyCache;
}

const rejectedRoundSchema = z.object({
  kind: z.literal("rejected"),
  candidateId: z.string().min(1),
  reason: z.string().min(1),
});

/** How an authoring turn ended: the agent asked for a verify, submitted, or delivered nothing. */
export const authoringTurnResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["verify", "submitted"]),
    task: authoredTaskDraftSchema,
    session: artifactRefSchema,
  }),
  rejectedRoundSchema,
]);

export type AuthoringTurnResult = z.infer<typeof authoringTurnResultSchema>;

export const reviewRoundResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accepted"), session: artifactRefSchema, reason: z.string().min(1) }),
  z.object({
    kind: z.literal("suggestions"),
    session: artifactRefSchema,
    summary: z.string().min(1),
    suggestions: z.string().min(1),
  }),
  rejectedRoundSchema,
]);

export type ReviewRoundResult = z.infer<typeof reviewRoundResultSchema>;
