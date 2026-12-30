import { createHash } from "node:crypto";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationRun, EvaluationTrial, SolverStep } from "../contracts/evaluation.js";
import {
  type EvaluationScope,
  scopeOf,
  scopePath,
  withBatchId,
} from "../contracts/evaluation-scope.js";
import type { Harness } from "../contracts/harnesses.js";
import type { evaluations, trials } from "./evaluation-schema.js";

/** Thrown instead of starting work that may already have spent model money; never retried. */
export class RepeatSpendError extends Error {
  override name = "RepeatSpendError";
  constructor() {
    super("Evaluation already attempted; refusing to repeat model spend");
  }
}

export type EvaluationRow = typeof evaluations.$inferSelect;
export type EvaluationInsert = typeof evaluations.$inferInsert;
export type TrialRow = typeof trials.$inferSelect;
export type TrialInsert = typeof trials.$inferInsert;

const EVALUATION_COLUMNS = new Set([
  "id",
  "repoId",
  "benchmarkId",
  "groupId",
  "batchId",
  "comparisonId",
  "revision",
  "status",
  "model",
  "modelName",
  "modelLabel",
  "sandbox",
  "tenant",
  "startedBy",
  "datasetKey",
  "error",
  "createdAt",
  "finishedAt",
  "deletedAt",
  "deletedBy",
  "trials",
  "sourceRepository",
]);

const TRIAL_COLUMNS = new Set([
  "taskId",
  "runId",
  "harness",
  "status",
  "claim",
  "rewards",
  "error",
  "log",
  "steps",
  "artifacts",
  "startedAt",
  "solverStartedAt",
  "agentStartedAt",
  "agentFinishedAt",
  "finishedAt",
  "apiCostUsd",
  "billedCostUsd",
  "costSource",
  "tokenUsage",
  "failureSummary",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function evaluationArtifactPrefix(scope: EvaluationScope, id = ""): string {
  if (id && !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid evaluation identity");
  return `evaluations/${scopePath(scope)}/${id ? `${id}/` : ""}`;
}

function asDate(value: string | undefined): Date | null {
  return value ? new Date(value) : null;
}

function omitKeys(source: Record<string, unknown>, omitted: Set<string>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!omitted.has(key) && value !== undefined) result[key] = value;
  }
  return result;
}

/** Writes non-empty trial `{ log, steps }` as an immutable content-addressed JSON object. */
export async function writeTrialOutput(
  artifacts: ArtifactStore,
  scope: EvaluationScope,
  evaluationId: string,
  index: number,
  trial: Pick<EvaluationTrial, "log" | "steps">,
): Promise<string | null> {
  if (!trial.log && trial.steps.length === 0) return null;
  const bytes = Buffer.from(JSON.stringify({ log: trial.log, steps: trial.steps }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const key = `${evaluationArtifactPrefix(scope, evaluationId)}trials/${index}/output-${digest}.json`;
  await artifacts.put(key, bytes, "application/json");
  return key;
}

/** Reads `{ log, steps }` from an immutable trial output key, defaulting to empty when absent. */
export async function readTrialOutput(
  artifacts: ArtifactStore,
  outputKey: string | null,
): Promise<{ log: string; steps: SolverStep[] }> {
  if (!outputKey) return { log: "", steps: [] };
  const bytes = await artifacts.getByKey(outputKey);
  if (!bytes) return { log: "", steps: [] };
  const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
    log?: unknown;
    steps?: unknown;
  };
  return {
    log: typeof parsed.log === "string" ? parsed.log : "",
    steps: Array.isArray(parsed.steps) ? (parsed.steps as SolverStep[]) : [],
  };
}

export const readTrialOutputs = (artifacts: ArtifactStore, rows: readonly TrialRow[]) =>
  Promise.all(rows.map((row) => readTrialOutput(artifacts, row.outputKey)));

export function toEvaluationInsert(run: EvaluationRun, hydrated = true): EvaluationInsert {
  const normalized = withBatchId(run);
  const { repoId = null, benchmarkId = null, groupId = null } = scopeOf(normalized);
  const batchId = normalized.batchId && UUID.test(normalized.batchId) ? normalized.batchId : null;
  return {
    id: normalized.id,
    repoId,
    benchmarkId,
    groupId,
    batchId,
    revision: Math.max(1, normalized.revision),
    status: normalized.status,
    model: normalized.model,
    modelName: normalized.modelName,
    modelLabel: normalized.modelLabel,
    sandbox: normalized.sandbox,
    tenant: normalized.tenant,
    startedBy: normalized.startedBy,
    datasetKey: normalized.datasetKey ?? null,
    error: normalized.error ?? null,
    createdAt: new Date(normalized.createdAt),
    finishedAt: asDate(normalized.finishedAt),
    deletedAt: asDate(normalized.deletedAt),
    deletedBy: normalized.deletedBy ?? null,
    config: omitKeys(normalized as unknown as Record<string, unknown>, EVALUATION_COLUMNS),
    hydrated,
  };
}

export function toTrialInsert(
  evaluationId: string,
  trialIndex: number,
  trial: EvaluationTrial,
  outputKey: string | null,
): TrialInsert {
  const metadata = omitKeys(trial as unknown as Record<string, unknown>, TRIAL_COLUMNS);
  return {
    evaluationId,
    trialIndex,
    taskId: trial.taskId,
    runId: trial.runId,
    harness: trial.harness,
    status: trial.status,
    claim: trial.claim && UUID.test(trial.claim) ? trial.claim : null,
    rewards: trial.rewards ?? {},
    error: trial.error ?? null,
    startedAt: asDate(trial.startedAt),
    solverStartedAt: asDate(trial.solverStartedAt),
    agentStartedAt: asDate(trial.agentStartedAt),
    agentFinishedAt: asDate(trial.agentFinishedAt),
    finishedAt: asDate(trial.finishedAt),
    apiCostUsd: trial.apiCostUsd ?? null,
    billedCostUsd: trial.billedCostUsd ?? null,
    costSource: trial.costSource ?? null,
    tokenUsage: trial.tokenUsage ?? null,
    failureSummary: trial.failureSummary ?? null,
    artifacts: trial.artifacts ?? [],
    outputKey,
    metadata: Object.keys(metadata).length > 0 ? metadata : null,
  };
}

export function trialFromRow(
  row: TrialRow,
  output: { log: string; steps: SolverStep[] } = { log: "", steps: [] },
): EvaluationTrial {
  const trial: EvaluationTrial = {
    ...(row.metadata ?? {}),
    taskId: row.taskId,
    runId: row.runId,
    harness: row.harness as Harness,
    status: row.status,
    rewards: row.rewards ?? {},
    log: output.log,
    steps: output.steps,
    artifacts: row.artifacts ?? [],
  };
  if (row.error !== null) trial.error = row.error;
  if (row.claim !== null) trial.claim = row.claim;
  if (row.startedAt !== null) trial.startedAt = row.startedAt.toISOString();
  if (row.solverStartedAt !== null) trial.solverStartedAt = row.solverStartedAt.toISOString();
  if (row.agentStartedAt !== null) trial.agentStartedAt = row.agentStartedAt.toISOString();
  if (row.agentFinishedAt !== null) trial.agentFinishedAt = row.agentFinishedAt.toISOString();
  if (row.finishedAt !== null) trial.finishedAt = row.finishedAt.toISOString();
  if (row.apiCostUsd !== null) trial.apiCostUsd = row.apiCostUsd;
  if (row.billedCostUsd !== null) trial.billedCostUsd = row.billedCostUsd;
  if (row.costSource !== null)
    trial.costSource = row.costSource as NonNullable<EvaluationTrial["costSource"]>;
  if (row.tokenUsage !== null) trial.tokenUsage = row.tokenUsage;
  if (row.failureSummary !== null) trial.failureSummary = row.failureSummary;
  return trial;
}

export function evaluationFromRows(
  row: EvaluationRow,
  trialRows: readonly TrialRow[],
  outputs?: readonly { log: string; steps: SolverStep[] }[],
): EvaluationRun {
  const scope: EvaluationScope =
    row.repoId !== null
      ? { repoId: row.repoId }
      : row.benchmarkId !== null
        ? { benchmarkId: row.benchmarkId }
        : { groupId: row.groupId ?? 0 };
  const run = {
    ...(row.config ?? {}),
    ...scope,
    id: row.id,
    revision: row.revision,
    status: row.status,
    model: row.model,
    modelName: row.modelName,
    modelLabel: row.modelLabel,
    sandbox: row.sandbox,
    tenant: row.tenant,
    startedBy: row.startedBy,
    createdAt: row.createdAt.toISOString(),
    trials: trialRows.map((trial, index) => trialFromRow(trial, outputs?.[index])),
  } as EvaluationRun;
  if (row.batchId !== null) run.batchId = row.batchId;
  if (row.datasetKey !== null) run.datasetKey = row.datasetKey;
  if (row.error !== null) run.error = row.error;
  if (row.finishedAt !== null) run.finishedAt = row.finishedAt.toISOString();
  if (row.deletedAt !== null) run.deletedAt = row.deletedAt.toISOString();
  if (row.deletedBy !== null) run.deletedBy = row.deletedBy;
  return run;
}
