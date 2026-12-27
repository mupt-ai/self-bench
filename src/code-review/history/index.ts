import type { ReviewBug } from "../grading/index.js";
import type { ValidationEvidence } from "../validation/evidence.js";

export interface Evidence {
  fixPullNumber: number;
  fixSha: string;
  method:
    | "explicit"
    | "line-history"
    | "suggestion"
    | "replacement"
    | "szz-pytest"
    | "revert"
    | "follow-up-fix";
  regression?: {
    blamedSha: string;
    parentSha: string;
    image: string;
    tests: string[];
    testDigest: string;
  };
  commentId?: number;
  reviewer?: { type: string; login: string };
  reviewId?: number;
  submittedAt?: string;
}
/** Private dataset record. Only project repository and SHA pair to the snapshot builder. */
export interface ReviewCase {
  id: string;
  protocol?: "validationbench-v1";
  validation?: ValidationEvidence;
  repository: string;
  baseSha: string;
  headSha: string;
  bugs: ReviewBug[];
  source: "incident" | "comment" | "mixed";
  pullNumber: number;
  confidence: "high" | "medium";
  provenance: Evidence[];
}
export interface HistoryOptions {
  repository: string;
  token?: string;
  githubApiUrl?: string;
  fetchImpl?: typeof fetch;
}
export type Candidate = Omit<ReviewCase, "id" | "repository" | "bugs" | "provenance"> & {
  bug: Omit<ReviewBug, "id">;
  proof: Evidence;
};
