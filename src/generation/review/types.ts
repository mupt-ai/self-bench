import type { FollowupLead, ReviewCase } from "../../code-review/history/index.js";
import type { Member } from "../../db/member-records.js";

/** Only IDs, progress and verdicts are kept in workflow history. */
export type DatasetKey = Member & { repoId: number; id: string };
export const DATASET_GRANT = "review-dataset-validationbench-v1";

type ModelSelection = { credentialId: string; model: string };
export interface DatasetScope {
  protocol: "validationbench-v1";
  repository: string;
  githubId: number;
  /** The most original pull requests to verify. */
  limit: number;
  maxCostUsd?: number;
  reviewers: ModelSelection[];
}

export interface DatasetJob {
  scope: DatasetScope;
  userGithubId: number;
  expires: number;
  halted?: boolean;
  discovered?: number[];
  /** Steps that may have been billed: each runs once, even if a timed-out activity is redelivered. */
  startedSteps?: { op: string; pull: number }[];
}

export interface PullRecord {
  lead?: FollowupLead;
  candidate?: ReviewCase;
}

/**
 * How a step that may call models ended. `rejected`: the PR does not qualify. `failed`: it could
 * not be checked, at a known cost. `stopped`: nothing more may be spent on this run.
 */
export type StepResult<T = object> =
  | ({ status: "ok" } & T)
  | { status: "rejected"; reason: string }
  | { status: "failed" }
  | { status: "stopped" };
export type PullOutcome =
  | { pull: number; status: "candidate" }
  | { pull: number; status: "rejected"; reason: string }
  | { pull: number; status: "failed" };
/** The later PRs to trace, newest leads first, and how many original PRs are enough. */
export interface FixScan {
  fixes: number[];
  limit: number;
}
export interface DatasetDecision {
  accept: string[];
  reject: string[];
}
export interface CaseRef {
  id: string;
  pull: number;
}
