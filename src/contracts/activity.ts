export type JobScope = { scope: "repo" | "public" | "docs" | "group"; slug?: string };

export type RunningJob = { id: string; name: string; createdAt: string } & (
  | (JobScope & {
      kind: "evaluation";
      /** `starting` until a first trial runs; `blocked` while paused until someone resumes it. */
      state: "starting" | "running" | "blocked";
      /** Why a blocked run paused. */
      reason?: string;
      model: string;
      done: number;
      total: number;
      active: number;
    })
  | (JobScope & {
      kind: "regrade" | "explanation" | "audit" | "summary";
      runId?: string;
      detail?: string;
    })
  | { kind: "task"; runId: string; taskId: string; stage: string; docs: boolean; revision: boolean }
  | { kind: "environment"; docs: boolean; environment: string; taskId: string }
  | { kind: "suggestions"; jobId: string }
  | { kind: "import" }
  | { kind: "dataset"; jobId: string }
  | {
      kind: "generation";
      phase: "preparing" | "discovering" | "authoring" | "exporting" | "cancelling";
    }
  | { kind: "review" }
);

export interface ActivityFeed {
  jobs: RunningJob[];
  /** One or more background workflows couldn't be verified. */
  incomplete: boolean;
}

const labels = {
  evaluation: "Evaluation",
  generation: "Batch Generation",
  task: "Task Generation",
  environment: "Environment Check",
  suggestions: "Docs Suggestions",
  review: "Code Review",
  dataset: "Review Batch",
  import: "Benchmark Import",
  regrade: "Regrading",
  audit: "Task Audit",
  summary: "Model Summary",
  explanation: "Failure Explanation",
} satisfies Record<RunningJob["kind"], string>;

export function jobType(job: RunningJob) {
  return job.kind === "task" && job.revision ? "Task Revision" : (labels[job.kind] ?? job.kind);
}

export const ACTIVITY_INTERVAL_MS = 5000;
