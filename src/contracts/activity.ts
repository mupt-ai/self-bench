export type JobScope = { scope: "repo" | "public" | "docs" | "group"; slug?: string };

export type RunningJob = { id: string; name: string; createdAt: string } & (
  | (JobScope & {
      kind: "evaluation";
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
  | { kind: "dataset" }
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
