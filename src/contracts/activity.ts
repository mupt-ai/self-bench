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
