import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import type { ReviewDecision } from "../db/tasks.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import { attemptCounts } from "./counts.js";
import type { LegacyReviewScore } from "./grading/index.js";
import type { ValidationBenchScore } from "./grading/validationbench.js";
import type { ReviewCase } from "./history/index.js";
import type { ReviewContext } from "./runner.js";
import type { VALIDATIONBENCH_PROTOCOL } from "./scoring.js";

export interface ReviewCandidate extends ReviewCase {
  revision: string;
  state: "needs_review" | "accepted" | "rejected";
}
interface RunIdentity {
  id: string;
  caseId: string;
  createdAt: string;
  reviewer: string;
  grader: string;
  context: ReviewContext;
  gradingCostUsd: number | null;
  durationMs: number;
}
type RunOutcome<Score, Failure> =
  | { score: Score }
  | { score: null; failure: Failure; latencyMs: number; reviewCostUsd: number | null };
export type ValidationBenchRun = RunIdentity & {
  protocol: typeof VALIDATIONBENCH_PROTOCOL;
  novelJudges: [string, string];
  /** Optional caller-specified limit, in addition to workspace limits. */
  budgetUsd?: number;
  totalCostUsd?: number | null;
} & RunOutcome<ValidationBenchScore, "grading" | "review" | "invalid_response">;
type LegacyReviewRun = RunIdentity & { protocol?: never } & RunOutcome<
    LegacyReviewScore,
    "grading" | "review"
  >;
export type ReviewRun = ValidationBenchRun | LegacyReviewRun;

type ReviewPoint = Pick<ReviewCase, "baseSha" | "headSha">;
const diffKey = ({ baseSha, headSha }: ReviewPoint) => `diffs/${baseSha}-${headSha}`;

/** A case's version ID: a content address over the whole case, so an edited case is a new one. */
export const caseVersionId = (seed: ReviewCase) => sha256(canonicalJson(seed));

// A new rubric for the same PR must not overwrite the answer key of an earlier trial.
export function reviewStore(artifacts: ArtifactStore, orgId: number, repoId: number) {
  const root = `code-review/v1/${orgId}/${repoId}`;
  const put = (key: string, value: unknown) =>
    artifacts.put(`${root}/${key}.json`, Buffer.from(canonicalJson(value)), "application/json");
  async function get<T>(key: string) {
    const bytes = await artifacts.getByKey(`${root}/${key}.json`);
    return bytes ? (JSON.parse(Buffer.from(bytes).toString()) as T) : undefined;
  }
  async function list<T>(folder: string) {
    const entries = (await artifacts.list(`${root}/${folder}`))
      .filter((e) => e.key.endsWith(".json"))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const rows: T[] = [];
    const page = entries.slice(0, 100);
    for (let i = 0; i < page.length; i += 10) {
      const batch = await Promise.all(
        page.slice(i, i + 10).map((e) => get<T>(e.key.slice(root.length + 1, -5))),
      );
      for (const row of batch) if (row) rows.push(row);
    }
    return { rows, truncated: entries.length > page.length };
  }
  // Exclusions win concurrent edits, independent of process clocks, auth delays
  // and write order. An approval must acknowledge every observed exclusion.
  async function states() {
    const events = await artifacts.list(`${root}/decisions`);
    const records = new Map<string, { rejections: string[]; approved: Set<string> }>();
    for (const { key } of events) {
      const match =
        /\/([a-f0-9]{64})-(reject|approve)-(initial|[a-f0-9]{64})-([a-f0-9-]+)\.json$/.exec(key);
      if (!match?.[1] || !match[3]) continue;
      const row = records.get(match[1]) ?? { rejections: [], approved: new Set<string>() };
      if (match[2] === "reject") row.rejections.push(key);
      else row.approved.add(match[3]);
      records.set(match[1], row);
    }
    const status = new Map<string, Pick<ReviewCandidate, "state" | "revision">>();
    for (const [id, row] of records) {
      const revision = row.rejections.length
        ? sha256(canonicalJson(row.rejections.sort()))
        : "initial";
      status.set(id, {
        revision,
        state: row.approved.has(revision)
          ? "accepted"
          : row.rejections.length
            ? "rejected"
            : "needs_review",
      });
    }
    return status;
  }
  return {
    states,
    async decide(caseId: string, decision: ReviewDecision, userId: number, revision = "initial") {
      if (
        decision === "approve" &&
        ((await states()).get(caseId)?.revision ?? "initial") !== revision
      )
        return false;
      await put(`decisions/${caseId}-${decision}-${revision}-${randomUUID()}`, {
        userId,
        caseId,
        decision,
        revision,
      });
      return decision === "reject" || (await states()).get(caseId)?.state === "accepted";
    },
    async saveCase(seed: ReviewCase): Promise<ReviewCase> {
      const version = { ...seed, id: caseVersionId(seed) };
      await put(`cases/${version.id}`, version);
      return version;
    },
    readCase: (id: string) => get<ReviewCase>(`cases/${id}`),
    /** A change's diff depends only on its two commits, so every version of a case shares one. */
    saveDiff: (point: ReviewPoint, diff: string) => put(diffKey(point), { diff }),
    readDiff: async (point: ReviewPoint) => (await get<{ diff: string }>(diffKey(point)))?.diff,
    saveRun: (run: ReviewRun) => put(`runs/${run.id}`, run),
    /** Every case by its decision, from the stored names alone, without reading any evidence. */
    async counts() {
      const [entries, status] = await Promise.all([artifacts.list(`${root}/cases`), states()]);
      const counts = { cases: 0, needsReview: 0, approved: 0 };
      for (const { key } of entries) {
        const id = /\/([a-f0-9]{64})\.json$/.exec(key)?.[1];
        const state = id && (status.get(id)?.state ?? "needs_review");
        if (!state || state === "rejected") continue;
        counts.cases++;
        if (state === "accepted") counts.approved++;
        else counts.needsReview++;
      }
      return counts;
    },
    async results(recent?: { runs: ReviewRun[]; truncated: boolean }) {
      const [{ rows }, archived, status] = await Promise.all([
        list<ReviewCase>("cases"),
        list<ReviewRun>("runs"),
        states(),
      ]);
      const all = [...(recent?.runs ?? []), ...archived.rows];
      const runsTruncated = !!recent?.truncated || archived.truncated || all.length > 100;
      const runs = all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
      // A recent run can refer to a case outside the latest page of candidates.
      const missing = [...new Set(runs.map((r) => r.caseId))].filter(
        (id) => !rows.some((c) => c.id === id),
      );
      for (let i = 0; i < missing.length; i += 10) {
        const batch = await Promise.all(
          missing.slice(i, i + 10).map((id) => get<ReviewCase>(`cases/${id}`)),
        );
        for (const row of batch) if (row) rows.push(row);
      }
      const cases: ReviewCandidate[] = rows.map((c) => ({
        ...c,
        ...(status.get(c.id) ?? { state: "needs_review", revision: "initial" }),
      }));
      return {
        cases,
        runs,
        runsTruncated,
        counts: attemptCounts(runs),
      };
    },
  };
}
