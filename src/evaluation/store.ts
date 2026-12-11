import { createHash } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import { type EvaluationScope, withBatchId } from "../contracts/evaluation-scope.js";
import { evaluationArtifactPrefix, RepeatSpendError } from "../db/evaluation-rows.js";
import { dariRouter } from "./catalog.js";
import type { EvaluationInput, EvaluationRun } from "./types.js";

export { RepeatSpendError };

export const evaluationPrefix = evaluationArtifactPrefix;

export function initialEvaluation(input: EvaluationInput, modelLabel: string): EvaluationRun {
  const { tasks, ...metadata } = input;
  return {
    ...metadata,
    revision: 0,
    datasetKey: createHash("sha256")
      .update(
        JSON.stringify(
          tasks
            .map(({ runId, taskId, bundleKey }) => [runId, taskId, bundleKey])
            .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
        ),
      )
      .digest("hex"),
    modelLabel: input.credentials?.provider === "dari" ? dariRouter.label : modelLabel,
    status: "queued",
    trials: tasks.flatMap((task) =>
      input.harnesses.map((harness) => ({
        taskId: task.taskId,
        runId: task.runId,
        harness,
        status: "queued",
        rewards: {},
        log: "",
        steps: [],
        artifacts: [],
      })),
    ),
  };
}

/** A run without its trials' logs, transcripts and artifact lists: what lists of runs show. */
export function runSummary(run: EvaluationRun): EvaluationRun {
  return {
    ...run,
    trials: run.trials.map((trial) => ({ ...trial, log: "", steps: [], artifacts: [] })),
  };
}

/** Whether a run has not been deleted (deleteEvaluation). */
export const live = (run: Pick<EvaluationRun, "deletedAt">): boolean => !run.deletedAt;

export async function saveEvaluation(store: ArtifactStore, run: EvaluationRun): Promise<void> {
  if (store.evaluations) return store.evaluations.save(run);
  run.revision += 1;
  await store.put(snapshotKey(run), Buffer.from(JSON.stringify(run)), "application/json");
}

/**
 * Applies `change` to the latest record. Backed by a Postgres transaction when `store.evaluations`
 * is present; falls back to local snapshot files only in DB-less local mode.
 */
export async function updateEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  change: (run: EvaluationRun) => unknown,
): Promise<EvaluationRun> {
  if (store.evaluations) return store.evaluations.update(scope, id, change);
  for (let attempt = 1; ; attempt += 1) {
    const run = await getEvaluation(store, scope, id);
    if (!run) throw new Error("Evaluation record is missing");
    if (change(run) === false) return run;
    try {
      await saveEvaluation(store, run);
      return run;
    } catch (error) {
      if (attempt >= 25 || !(await store.stat(snapshotKey(run)))) throw error;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.random() * Math.min(200, 10 * attempt)),
    );
  }
}

export async function getEvaluation(
  store: ArtifactStore,
  scope: EvaluationScope,
  id: string,
  options?: { includeOutput?: boolean },
): Promise<EvaluationRun | undefined> {
  if (store.evaluations) return store.evaluations.get(scope, id, options);
  const entries = (await store.list(`${evaluationPrefix(scope, id)}snapshots`)).filter((entry) =>
    /\/snapshots\/\d{10}\.json$/.test(entry.key),
  );
  const latest = entries.sort((left, right) => right.key.localeCompare(left.key))[0];
  const bytes = latest ? await store.getByKey(latest.key) : undefined;
  return bytes ? parseRun(bytes) : undefined;
}

/** The scope's runs, newest first, leaving out deleted ones. */
export async function listEvaluations(
  store: ArtifactStore,
  scope: EvaluationScope,
): Promise<EvaluationRun[]> {
  if (store.evaluations) return store.evaluations.list(scope, { includeOutput: true });
  const runs: EvaluationRun[] = [];
  for await (const run of iterateEvaluations(store, scope)) runs.push(run);
  return runs.filter(live).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** Iterates legacy local snapshots one at a time (used only in DB-less local mode). */
export async function* iterateEvaluations(
  store: ArtifactStore,
  scope: EvaluationScope,
): AsyncGenerator<EvaluationRun> {
  if (store.evaluations) {
    for (const run of await store.evaluations.list(scope, {
      includeDeleted: true,
      includeOutput: true,
    }))
      yield run;
    return;
  }
  const prefix = evaluationPrefix(scope);
  const entries = (await store.list(prefix.slice(0, -1))).filter((entry) =>
    entry.key.startsWith(prefix),
  );
  const latest = new Map<string, string>();
  for (const entry of entries) {
    if (!/\/snapshots\/\d{10}\.json$/.test(entry.key)) continue;
    const id = entry.key.slice(prefix.length).split("/")[0];
    if (id && entry.key > (latest.get(id) ?? "")) latest.set(id, entry.key);
  }
  for (const key of latest.values()) {
    const bytes = await store.getByKey(key);
    if (bytes) yield parseRun(bytes);
  }
}

function snapshotKey(run: EvaluationScope & Pick<EvaluationRun, "id" | "revision">): string {
  return `${evaluationPrefix(run, run.id)}snapshots/${String(run.revision).padStart(10, "0")}.json`;
}

function parseRun(bytes: Uint8Array): EvaluationRun {
  return withBatchId(JSON.parse(Buffer.from(bytes).toString("utf8")) as EvaluationRun);
}
