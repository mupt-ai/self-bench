import { createHash } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import { iterateEvaluations, runSummary } from "./store.js";
import { withAgentTimings } from "./trials/agent-timing.js";
import type { EvaluationRun } from "./types.js";

/**
 * A repository's, benchmark's, or group's runs as lists show them: each run's summary
 * (`runSummary`), newest first. Deleted runs are included for batches that started them; lists
 * shown to users filter with `live`.
 */
export interface RunList {
  /** Names the runs' revisions: the same tag means the same list. */
  tag: string;
  /** Absent when the caller already has the list `tag` names. */
  runs?: EvaluationRun[];
}

function tagOf(revisions: Iterable<readonly [string, number]>): string {
  const lines = [...revisions].map(([id, revision]) => `${id}:${revision}`).sort();
  lines.push("agent-timing-1");
  return createHash("sha256").update(lines.join("\n")).digest("base64url").slice(0, 27);
}

const timed = (store: ArtifactStore, scope: EvaluationScope, runs: EvaluationRun[]) =>
  Promise.all(runs.map((run) => withAgentTimings(store, scope, run)));

const newestFirst = (runs: EvaluationRun[]) =>
  runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

/**
 * The scope's runs, or only their tag when it matches `have`: a caller polling an unchanged list
 * answers 304 from a single revision query without loading trial rows or touching object storage.
 */
export async function listRuns(
  store: ArtifactStore,
  scope: EvaluationScope,
  have?: string,
): Promise<RunList> {
  if (store.evaluations) {
    const revisions = await store.evaluations.revisions(scope);
    const currentTag = tagOf(revisions);
    if (have !== undefined && have === currentTag) return { tag: have };
    const runs = (await store.evaluations.list(scope, { includeDeleted: true })).map(runSummary);
    return {
      tag: tagOf(runs.map((run) => [run.id, run.revision])),
      runs: await timed(store, scope, runs),
    };
  }
  const runs: EvaluationRun[] = [];
  for await (const run of iterateEvaluations(store, scope)) runs.push(runSummary(run));
  newestFirst(runs);
  const tag = tagOf(runs.map((run) => [run.id, run.revision]));
  return tag === have ? { tag } : { tag, runs: await timed(store, scope, runs) };
}
