import { randomUUID } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import type { ReviewDecision } from "../db/tasks.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import { attemptCounts } from "./counts.js";
import type { ReviewScore } from "./grading/index.js";
import type { ReviewCase } from "./history/index.js";
import type { ReviewContext } from "./runner.js";

export interface ReviewCandidate extends ReviewCase {
  state: "needs_review" | "accepted" | "rejected";
}
export type ReviewRun = {
  id: string;
  caseId: string;
  createdAt: string;
  reviewer: string;
  grader: string;
  context: ReviewContext;
  gradingCostUsd: number | null;
  durationMs: number;
} & (
  | { score: ReviewScore }
  | { score: null; failure: "grading" | "review"; latencyMs: number; reviewCostUsd: number | null }
);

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
    for (let i = 0; i < Math.min(entries.length, 100); i += 10) {
      const batch = await Promise.all(
        entries.slice(i, i + 10).map((e) => get<T>(e.key.slice(root.length + 1, -5))),
      );
      for (const row of batch) if (row) rows.push(row);
    }
    return rows;
  }
  async function states() {
    const events = await artifacts.list(`${root}/decisions`);
    const status = new Map<string, ReviewCandidate["state"]>();
    for (const { key } of events.sort((a, b) => a.key.localeCompare(b.key))) {
      const match = /-(\w{64})-(approve|reject)\.json$/.exec(key);
      if (match?.[1]) status.set(match[1], match[2] === "approve" ? "accepted" : "rejected");
    }
    return status;
  }
  return {
    states,
    decide: (caseId: string, decision: ReviewDecision, userId: number, arrivalMicros: number) =>
      put(`decisions/${arrivalMicros}-${randomUUID()}-${caseId}-${decision}`, {
        userId,
        caseId,
        decision,
      }),
    async saveCase(seed: ReviewCase): Promise<ReviewCase> {
      const version = { ...seed, id: sha256(canonicalJson(seed)) };
      await put(`cases/${version.id}`, version);
      return version;
    },
    readCase: (id: string) => get<ReviewCase>(`cases/${id}`),
    saveRun: (run: ReviewRun) => put(`runs/${run.id}`, run),
    async results() {
      const [rows, runs, status] = await Promise.all([
        list<ReviewCase>("cases"),
        list<ReviewRun>("runs"),
        states(),
      ]);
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
        state: status.get(c.id) ?? "needs_review",
      }));
      return { cases, runs, counts: attemptCounts(runs) };
    },
  };
}
