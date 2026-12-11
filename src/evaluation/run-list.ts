import { createHash } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import { type EvaluationScope, scopeKey, scopeOf } from "../contracts/evaluation-scope.js";
import {
  evaluationPrefix,
  getEvaluation,
  iterateEvaluations,
  keepSummary,
  runSummariesOf,
  runSummary,
  savedSince,
} from "./store.js";
import { withAgentTimings } from "./trials/agent-timing.js";
import type { EvaluationRun } from "./types.js";

/**
 * A repository's or benchmark's runs as lists show them: each run's summary (runSummary), newest first.
 *
 * A run's record is megabytes of transcripts, and a list needs none of them, so each save also
 * writes the summary to the database (saveSummary in store.ts) and a list reads those. The bucket stays the
 * truth: it names the runs, and a summary counts only while its run has not been saved since. One
 * that is missing or behind (a run from before summaries, a worker on older code, a write that
 * failed) is rebuilt from the run's record, and saved for the next read. A summary is trusted to
 * come from this bucket: a database belongs to one bucket, whose records are never rewritten.
 *
 * Deleted runs are listed too, for the batches that started them; lists people see filter them
 * out (`live` in store.ts).
 */
export interface RunList {
  /** Names the runs' revisions: the same tag means the same list. */
  tag: string;
  /** Absent when the caller already has the list `tag` names. */
  runs?: EvaluationRun[];
}

const RUN_ID = /^[a-f0-9-]{36}$/;

/**
 * A list's tag names its runs' revisions, and the version of the agent timings it carries
 * (agent-timing.ts), so a list cached before they were served is read again once.
 */
function tagOf(revisions: Iterable<readonly [string, number]>): string {
  const lines = [...revisions].map(([id, revision]) => `${id}:${revision}`).sort();
  lines.push("agent-timing-1");
  return createHash("sha256").update(lines.join("\n")).digest("base64url").slice(0, 27);
}

/** The runs with their agent timings, read from the sidecars of older ones (agent-timing.ts). */
const timed = (store: ArtifactStore, scope: EvaluationScope, runs: EvaluationRun[]) =>
  Promise.all(runs.map((run) => withAgentTimings(store, scope, run)));

const newestFirst = (runs: EvaluationRun[]) =>
  runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

/** Records being read to rebuild a summary, so requests that overlap share one read of each. */
const rebuilding = new Map<string, Promise<EvaluationRun | undefined>>();

function rebuild(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
): Promise<EvaluationRun | undefined> {
  const key = `${scopeKey(scope)}/${id}`;
  const pending = rebuilding.get(key);
  if (pending) return pending;
  const read = (async () => {
    const run = await getEvaluation(store, scope, id);
    if (!run) return undefined;
    const summary = runSummary(run);
    // A slow summary save must not retain the full snapshot's transcripts either.
    void keepSummary(store, summary);
    return summary;
  })().finally(() => rebuilding.delete(key));
  rebuilding.set(key, read);
  return read;
}

/**
 * The repository's runs, or only their tag when it is `have`: a caller polling an unchanged list
 * is told so without the list being read.
 */
export async function listRuns(
  store: ArtifactStore,
  scope: EvaluationScope,
  have?: string,
): Promise<RunList> {
  const summaries = runSummariesOf(store);
  if (!summaries) {
    // No database here (a local run): every record is read, as before summaries.
    const runs: EvaluationRun[] = [];
    for await (const run of iterateEvaluations(store, scope)) runs.push(runSummary(run));
    newestFirst(runs);
    const tag = tagOf(runs.map((run) => [run.id, run.revision]));
    return tag === have ? { tag } : { tag, runs: await timed(store, scope, runs) };
  }
  const [folders, revisions] = await Promise.all([
    store.folders(evaluationPrefix(scope).slice(0, -1)),
    summaries.revisions(scope),
  ]);
  const ids = folders.filter((id) => RUN_ID.test(id));
  // Metadata checks stay parallel; only full snapshot expansion must be serialized.
  const revisionsChecked = await Promise.all(
    ids.map(async (id) => {
      const revision = revisions.get(id);
      const current =
        revision !== undefined && !(await savedSince(store, { ...scopeOf(scope), id, revision }));
      return { id, revision: current ? revision : undefined };
    }),
  );
  const checked: ({ id: string; revision: number; run?: EvaluationRun } | undefined)[] = [];
  for (const { id, revision } of revisionsChecked) {
    if (revision !== undefined) checked.push({ id, revision });
    else {
      const run = await rebuild(store, scope, id);
      checked.push(run ? { id, revision: run.revision, run } : undefined);
    }
  }
  const current = checked.filter((entry) => entry !== undefined);
  if (have !== undefined && have === tagOf(current.map((entry) => [entry.id, entry.revision])))
    return { tag: have };
  const stored = new Map(
    current.some((entry) => !entry.run)
      ? (await summaries.list(scope)).map((summary) => [summary.id, summary])
      : [],
  );
  const read = async ({ id, run }: (typeof current)[number]) => {
    if (run) return run;
    const summary = stored.get(id);
    // A summary can only have moved on since it was checked; one gone altogether (its
    // repository disconnected meanwhile) is read from the record.
    return summary ? (JSON.parse(summary.body) as EvaluationRun) : rebuild(store, scope, id);
  };
  const runs: (EvaluationRun | undefined)[] = [];
  for (const entry of current) runs.push(await read(entry));
  const listed = newestFirst(runs.filter((run) => run !== undefined));
  return {
    tag: tagOf(listed.map((run) => [run.id, run.revision])),
    runs: await timed(store, scope, listed),
  };
}
