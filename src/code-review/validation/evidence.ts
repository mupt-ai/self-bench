import type { FollowupLead } from "../history/followups.js";

export interface Claim {
  path: string;
  line: number;
  mechanism: string;
  impact: string;
}

export type Severity = "P0" | "P1" | "P2";

export interface CausalVote {
  regression: boolean;
  severity: Severity | null;
  trigger: string;
  prior: string;
  head: string;
  followups: number[];
  anchor: { path: string; quote: string } | null;
}

/** Private provenance; reviewers under evaluation never see any of these fields. */
export interface ValidationEvidence {
  followups: Pick<FollowupLead, "proof" | "context" | "patch">[];
  models: string[];
  bugs: Record<
    string,
    {
      origins: { source: "history" | "reviewer"; model: string; claim: Claim }[];
      votes: (CausalVote & { model: string })[];
    }
  >;
}
