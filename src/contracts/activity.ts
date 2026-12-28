export type RunningJob = { id: string; name: string; createdAt: string } & (
  | {
      kind: "evaluation";
      scope: "repo" | "public" | "docs" | "group";
      slug?: string;
      model: string;
      done: number;
      total: number;
      active: number;
    }
  | {
      kind: "generation";
      phase: "preparing" | "discovering" | "authoring" | "exporting" | "cancelling";
    }
  | { kind: "review" }
);

export interface ActivityFeed {
  jobs: RunningJob[];
  /** One or more generation workflows couldn't be verified. */
  incomplete: boolean;
}
