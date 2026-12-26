import { sha256 } from "../../lib/hash.js";
import type { ReviewBug } from "../grading/index.js";
import type { ValidationEvidence } from "../validation/evidence.js";
import { comments, feedbackCandidates } from "./comments.js";
import { excluded, GitHub, Reject, requireEvidence } from "./github.js";
import { incident, incidentCandidates } from "./incident.js";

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
  pullNumbers?: number[];
  source?: "incident" | "comment" | "both";
  limit?: number;
  scanLimit?: number;
}
export type Candidate = Omit<ReviewCase, "id" | "repository" | "bugs" | "provenance"> & {
  bug: Omit<ReviewBug, "id">;
  proof: Evidence;
};
async function* discover(api: GitHub, options: HistoryOptions, scan: number) {
  if (options.pullNumbers) {
    yield* new Set(options.pullNumbers.slice(0, scan));
    return;
  }
  // Rank before fetching PRs: the UI scans only a handful. Never treat search
  // snippets as evidence; the full PR and exact patches must still pass the gates.
  const seen = new Set<number>();
  let incidents = options.source !== "comment";
  let feedbackRemaining = options.source !== "incident";
  for (let page = 1; page <= 10; page++) {
    const ranked: number[][] = [];

    if (incidents) {
      const candidates = await incidentCandidates(api, options.repository, page, scan - seen.size);
      ranked.push(candidates.numbers);
      incidents = candidates.more;
    }
    if (feedbackRemaining) {
      const feedback = await feedbackCandidates(api, page);
      ranked.push(feedback.numbers);
      feedbackRemaining = feedback.more;
    }
    for (let i = 0; i < Math.max(...ranked.map((list) => list.length)); i++) {
      for (const list of ranked) {
        const n = list[i];
        if (n && !seen.has(n)) {
          seen.add(n);
          yield n;
          if (seen.size >= scan) return;
        }
      }
    }
    if (!incidents && !feedbackRemaining) return;
  }
}
function digest(value: string) {
  return sha256(value).slice(0, 24);
}
export async function generateReviewCases(options: HistoryOptions) {
  const { repository, limit = 10, scanLimit = 100, source = "both" } = options;
  if (
    !/^[\w-]+\/[\w.-]+$/.test(repository) ||
    /\/\.{1,2}$/.test(repository) ||
    ![limit, scanLimit].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 1000) ||
    options.pullNumbers?.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    throw new Error("Invalid history options");
  const api = new GitHub(options);
  const cases = new Map<string, ReviewCase>();

  const rejected: { pullNumber: number; reason: string }[] = [];
  for await (const number of discover(api, options, scanLimit)) {
    api.clear();
    try {
      const pr = await api.pull(number);
      requireEvidence(!excluded(`${pr.title} ${pr.body}`), "Out of scope");
      for (const kind of source === "both" ? (["incident", "comment"] as const) : [source]) {
        try {
          const rows =
            kind === "incident" ? [await incident(api, pr, repository)] : await comments(api, pr);
          for (const candidate of rows) addCandidate(cases, repository, candidate);
        } catch (error) {
          if (!(error instanceof Reject)) throw error;
          rejected.push({ pullNumber: number, reason: `${kind}: ${error.message}` });
        }
      }
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      rejected.push({ pullNumber: number, reason: error.message });
    }
  }
  // Only scanLimit bounds discovery. Later PRs may complete a retained snapshot.
  return { cases: [...cases.values()].slice(0, limit), rejected };
}

// A single read of this tree must be scored against all independently linked bugs.
export function addCandidate(
  cases: Map<string, ReviewCase>,
  repository: string,
  { proof, bug, ...seed }: Candidate,
) {
  const id = digest(`${repository.toLowerCase()}:${seed.baseSha}:${seed.headSha}`);
  const entry: ReviewCase = cases.get(id) ?? { ...seed, id, repository, bugs: [], provenance: [] };
  if (entry.bugs.some((b) => b.path === bug.path && b.line === bug.line)) return;
  if (entry.source !== seed.source) entry.source = "mixed";
  entry.bugs.push({ ...bug, id: digest(`${id}:${bug.path}:${bug.line}`) });
  entry.provenance.push(proof);
  if (seed.confidence === "medium") entry.confidence = "medium";
  cases.set(id, entry);
}
