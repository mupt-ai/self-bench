import type { Candidate } from "../../code-review/history/index.js";
import type { RegressionPlan } from "../../code-review/history/regression.js";
import type { Member } from "../../db/member-records.js";

/**
 * One dataset run. Its ID and owner are all that Temporal history carries; candidates, rubrics and
 * plans stay in the member's records (see job.ts).
 */
export type DatasetKey = Member & { repoId: number; id: string };

/** The purpose every dataset grant is signed for, so no other grant from the same secret passes. */
export const DATASET_GRANT = "review-dataset";

/** Where candidate PRs come from. Each source is discovered on its own, in parallel. */
export const discoverySources = ["frozen", "feedback", "fix", "incident"] as const;
export type DiscoverySource = (typeof discoverySources)[number];

/**
 * Fixed when the run starts, so a later edit to the repository's connection or limits cannot
 * change what this run collects. `digest` is stamped once, by the freeze activity.
 */
export interface DatasetScope {
  repository: string;
  githubId: number;
  sources: DiscoverySource[];
  /** The frozen source: PRs a person chose, kept as they are. */
  pullNumbers: number[];
  /** Most PRs reconstructed, after deduplication. */
  scanLimit: number;
  /** Children reconstructing PRs at once. */
  concurrency: number;
  /** Also replay each fix's regression in the isolated Harbor sandbox. */
  verify: boolean;
}

/**
 * The run's record: identity, frozen scope and lifetime. Written once by the API. The owner's
 * GitHub ID is here so the callback can re-check that the owner still has access to the repository.
 */
export interface DatasetJob {
  scope: DatasetScope;
  userGithubId: number;
  /** Epoch ms after which the run's records are unreadable. */
  expires: number;
  frozenAt?: string;
  digest?: string;
}

/** One PR's private evidence, in its own record so parallel children never write the same row. */
export interface PullRecord {
  candidates?: Candidate[];
  plan?: RegressionPlan;
  /** Candidates that passed the sandboxed replay of the regression. */
  verified?: Candidate[];
}

/** A gate's answer: the evidence, or why the PR does not qualify. */
export type Gate<T> = T | { rejected: string };

/** How one PR's child ended. `rejected` is a gate's verdict; `failed` is an infrastructure error. */
export type PullOutcome =
  | { pull: number; status: "candidate" }
  | { pull: number; status: "rejected"; reason: string }
  | { pull: number; status: "failed" };

export type ReconstructStep =
  | { status: "candidates"; count: number }
  | { status: "rejected"; reason: string };
export type TraceStep = { status: "traced" } | { status: "rejected"; reason: string };
export type VerifyStep =
  | { status: "verified"; count: number }
  | { status: "rejected"; reason: string };

/** A human's decision on the candidate cases of a finished run, by case ID. */
export interface DatasetDecision {
  accept: string[];
  reject: string[];
}

/** A candidate case as a person sees it: its content-addressed version ID and its PR. */
export interface CaseRef {
  id: string;
  pull: number;
}

/**
 * The scope the workflow runs with. The repository's identity stays in the owner's record, read
 * only by activities, so it never reaches Temporal history.
 */
export type DatasetSettings = Omit<DatasetScope, "repository" | "githubId">;
