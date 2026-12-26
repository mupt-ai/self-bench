import type { FollowupLead } from "../../code-review/history/followups.js";
import type { ReviewCase } from "../../code-review/history/index.js";
import type { Member } from "../../db/member-records.js";

/** Only IDs, progress and verdicts are kept in workflow history. */
export type DatasetKey = Member & { repoId: number; id: string };
export const DATASET_GRANT = "review-dataset-validationbench-v1";

export type ModelSelection = { credentialId: string; model: string };
export interface DatasetScope {
  protocol: "validationbench-v1";
  repository: string;
  githubId: number;
  scanLimit: number;
  maxCostUsd: number;
  reviewers: ModelSelection[];
}

export interface DatasetJob {
  scope: DatasetScope;
  userGithubId: number;
  expires: number;
  halted?: boolean;
  discovered?: number[];
  /** Binds spent inference to one attempt, even if a timed-out activity is redelivered. */
  startedPulls?: number[];
}

export interface PullRecord {
  lead?: FollowupLead;
  candidate?: ReviewCase;
}

export type Gate<T> = T | { rejected: string };
export type PullOutcome =
  | { pull: number; status: "candidate" }
  | { pull: number; status: "rejected"; reason: string }
  | { pull: number; status: "failed" };
export interface DatasetDecision {
  accept: string[];
  reject: string[];
}
export interface CaseRef {
  id: string;
  pull: number;
}
