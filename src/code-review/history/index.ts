import { createHash } from "node:crypto";
import type { ReviewBug } from "../grading/index.js";
import { comments } from "./comments.js";
import { GitHub, Reject, requireEvidence } from "./github.js";
import { incident } from "./incident.js";

export interface Evidence {
  fixPullNumber: number;
  fixSha: string;
  method: "explicit" | "line-history" | "suggestion" | "replacement";
  commentId?: number;
  reviewId?: number;
  submittedAt?: string;
}
/** Private dataset record. Only project repository and SHA pair to the snapshot builder. */
export interface ReviewCase {
  id: string;
  repository: string;
  baseSha: string;
  headSha: string;
  bugs: ReviewBug[];
  source: "incident" | "comment";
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
export function excluded(text: string) {
  return /\b(?:security|vulnerabilit\w*|cve|exploit|xss|csrf|rce|injection|bypass authentication)\b/i.test(
    text,
  );
}
async function* discover(api: GitHub, options: HistoryOptions, scan: number) {
  if (options.pullNumbers) {
    yield* new Set(options.pullNumbers.slice(0, scan));
    return;
  }
  const filter =
    options.source === "incident"
      ? "fix in:title"
      : options.source === "comment"
        ? "review:approved"
        : "";
  const query = encodeURIComponent(`repo:${options.repository} is:pr is:merged ${filter}`.trim());
  const size = Math.min(100, scan);
  for (let page = 1; (page - 1) * size < scan; page++) {
    const data = await api.get<{
      items: { number: number }[];
      total_count: number;
      incomplete_results: boolean;
    }>(`/search/issues?q=${query}&sort=updated&order=desc&per_page=${size}&page=${page}`);
    if (data.incomplete_results) throw new Error("GitHub returned incomplete search results");
    for (const row of data.items) yield row.number;
    if (page * size >= data.total_count || data.items.length < size) return;
  }
}
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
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
  const seen = new Set<number>();
  const rejected: { pullNumber: number; reason: string }[] = [];
  for await (const number of discover(api, options, scanLimit)) {
    if (seen.size >= scanLimit) break;
    if (seen.has(number)) continue;
    seen.add(number);
    try {
      const pr = await api.pull(number);
      requireEvidence(!excluded(`${pr.title} ${pr.body}`), "Out of scope");
      for (const kind of source === "both" ? (["incident", "comment"] as const) : [source]) {
        try {
          const rows =
            kind === "incident" ? [await incident(api, pr, repository)] : await comments(api, pr);
          for (const { proof, bug, ...seed } of rows) {
            const id = digest(`${repository.toLowerCase()}:${seed.baseSha}:${seed.headSha}`);
            const entry = cases.get(id) ?? {
              ...seed,
              id,
              repository,
              bugs: [] as ReviewBug[],
              provenance: [] as Evidence[],
            };
            if (
              entry.source !== seed.source ||
              entry.bugs.some((b) => b.path === bug.path && b.line === bug.line)
            )
              continue;
            entry.bugs.push({ ...bug, id: digest(`${id}:${bug.path}:${bug.line}`) });
            entry.provenance.push(proof);
            if (seed.confidence === "medium") entry.confidence = "medium";
            cases.set(id, entry);
            if (cases.size >= limit && rows.length === 1) break;
          }
        } catch (error) {
          if (!(error instanceof Reject)) throw error;
          rejected.push({ pullNumber: number, reason: `${kind}: ${error.message}` });
        }
        if (cases.size >= limit) break;
      }
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      rejected.push({ pullNumber: number, reason: error.message });
    }
    if (cases.size >= limit) break;
  }
  return { cases: [...cases.values()].slice(0, limit), rejected };
}
