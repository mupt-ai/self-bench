import type { ArtifactStore } from "../artifacts/index.js";
import { canonicalJson, sha256 } from "../lib/hash.js";
import type { ReviewScore } from "./grading/index.js";
import type { ReviewCase } from "./history/index.js";
import type { ReviewContext } from "./runner.js";

export interface ReviewRun {
  id: string;
  caseId: string;
  createdAt: string;
  reviewer: string;
  grader: string;
  context: ReviewContext;
  score: ReviewScore;
  gradingCostUsd: number | null;
  durationMs: number;
}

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
    const entries = (await artifacts.list(`${root}/${folder}`)).sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    );
    const rows: T[] = [];
    for (let i = 0; i < Math.min(entries.length, 100); i += 10) {
      const batch = await Promise.all(
        entries.slice(i, i + 10).map((e) => get<T>(e.key.slice(root.length + 1, -5))),
      );
      for (const row of batch) if (row) rows.push(row);
    }
    return rows;
  }
  return {
    async saveCase(seed: ReviewCase): Promise<ReviewCase> {
      const version = { ...seed, id: sha256(canonicalJson(seed)) };
      await put(`cases/${version.id}`, version);
      return version;
    },
    readCase: (id: string) => get<ReviewCase>(`cases/${id}`),
    saveRun: (run: ReviewRun) => put(`runs/${run.id}`, run),
    async results() {
      return { cases: await list<ReviewCase>("cases"), runs: await list<ReviewRun>("runs") };
    },
  };
}
