/** A later fix or revert that led to no original pull request. Without a reason, it could not be read. */
interface SkippedFix {
  pull: number;
  reason?: string;
}

/** An original pull request a fix was traced to, and how its verification stands. */
export interface OriginalPull {
  pull: number;
  status: "queued" | "checking" | "task" | "rejected" | "failed";
  /** The dataset task a verified pull request became. */
  caseId?: string;
  /** Why a rejected pull request does not qualify. */
  reason?: string;
}

/** What a batch's workflow reports as it goes. It is the record's only writer once it starts. */
export interface ReviewBatchProgress {
  phase: "queued" | "discovery" | "mining" | "verification" | "complete" | "failed" | "cancelled";
  /** Later fixes and reverts found to read, and how many have been. */
  fixes: number;
  read: number;
  skipped: SkippedFix[];
  originals: OriginalPull[];
  /** Spending limits, lost access or an uncertain model call ended the batch early. */
  stopped?: boolean;
}

/**
 * A Code Review batch as the whole workspace sees it. It names pull requests and tasks only: the
 * models, credentials and unverified evidence stay in the starter's private records.
 */
export interface ReviewBatch extends ReviewBatchProgress {
  id: string;
  startedAt: string;
  /** The starter's GitHub login. */
  startedBy: string;
  /** The most original pull requests to verify. */
  limit: number;
}

export const reviewBatchFinished = (phase: ReviewBatch["phase"]) =>
  phase === "complete" || phase === "failed" || phase === "cancelled";

/**
 * One batch per repository at a time, so the workflow ID names the repository only. Workflows of
 * the retired approval protocol (`review-dataset-vb1-…`) have their own IDs and cannot block it.
 */
export const reviewBatchWorkflowId = (orgId: number, repoId: number) =>
  `review-batch-${orgId}-${repoId}`;
