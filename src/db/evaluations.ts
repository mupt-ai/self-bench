import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationInput, EvaluationRun } from "../contracts/evaluation.js";
import type { EvaluationScope } from "../contracts/evaluation-scope.js";
import type { Database } from "./client.js";
import {
  ensureLegacyImported,
  hydrateUnhydratedInScope,
  insertEvaluationIfAbsent,
} from "./evaluation-legacy.js";
import {
  evaluationFromRows,
  RepeatSpendError,
  readTrialOutputs,
  toEvaluationInsert,
  toTrialInsert,
  writeTrialOutput,
} from "./evaluation-rows.js";
import { evaluations, trials } from "./evaluation-schema.js";
import { hasUnfinishedEvaluations } from "./evaluation-status.js";
import { createTrialOperations } from "./evaluation-trials.js";
import {
  bumpRevision,
  failUnfinishedTrials,
  loadTrials,
  lockEvaluation,
  scopeMatch,
  upsertTrial,
} from "./evaluation-tx.js";

/** Postgres-backed evaluation, trial, and trial-attempt store paired with immutable object storage. */
export type EvaluationStore = ReturnType<typeof createEvaluationStore>;

const CLEAR_BLOCKED = sql`${evaluations.config} - 'blocked'`;

function createEvaluationStore(db: Database, artifacts: ArtifactStore) {
  const ensureImported = (scope: EvaluationScope, id: string) =>
    ensureLegacyImported(db, artifacts, scope, id);

  async function stopOrDelete(scope: EvaluationScope, id: string, login: string, del: boolean) {
    await ensureImported(scope, id);
    const now = new Date();
    return db.transaction(async (tx) => {
      const evalRow = await lockEvaluation(tx, scope, id);
      if (!evalRow) throw new Error("Evaluation record is missing");
      const unfinished = evalRow.status !== "completed" && evalRow.status !== "failed";
      const shouldMutate = del ? !evalRow.deletedAt : unfinished;
      let latest = evalRow;
      if (shouldMutate) {
        const [updated] = await tx
          .update(evaluations)
          .set({
            ...(unfinished
              ? {
                  status: "failed" as const,
                  error: `Cancelled by ${login}.`,
                  finishedAt: now,
                  config: CLEAR_BLOCKED,
                }
              : {}),
            ...(del ? { deletedAt: now, deletedBy: login } : {}),
            revision: sql`${evaluations.revision} + 1`,
          })
          .where(eq(evaluations.id, id))
          .returning();
        if (updated) latest = updated;
        if (unfinished)
          await failUnfinishedTrials(tx, id, "Cancelled before this trial completed", now, true);
      }
      return evaluationFromRows(latest, await loadTrials(tx, id));
    });
  }

  return {
    ...createTrialOperations(db, artifacts, ensureImported),

    createIfAbsent: (run: EvaluationRun) => insertEvaluationIfAbsent(db, artifacts, run, run),

    async save(run: EvaluationRun): Promise<void> {
      run.revision = (run.revision ?? 0) + 1;
      const outputKeys = await Promise.all(
        run.trials.map((trial, index) => writeTrialOutput(artifacts, run, run.id, index, trial)),
      );
      const evalInsert = toEvaluationInsert(run, true);
      const trialInserts = run.trials.map((trial, index) =>
        toTrialInsert(run.id, index, trial, outputKeys[index] ?? null),
      );
      run.revision = await db.transaction(async (tx) => {
        const { id: _, ...updateFields } = evalInsert;
        const [saved] = await tx
          .insert(evaluations)
          .values(evalInsert)
          .onConflictDoUpdate({
            target: evaluations.id,
            set: {
              ...updateFields,
              revision: sql`greatest(${evaluations.revision} + 1, ${evalInsert.revision})`,
            },
          })
          .returning({ revision: evaluations.revision });
        for (const row of trialInserts) await upsertTrial(tx, row);
        await tx
          .delete(trials)
          .where(and(eq(trials.evaluationId, run.id), gte(trials.trialIndex, trialInserts.length)));
        return saved?.revision ?? run.revision;
      });
    },

    hasUnfinished: (scope: EvaluationScope, ids: string[]) =>
      hasUnfinishedEvaluations(db, artifacts, scope, ids),

    async get(scope: EvaluationScope, id: string, { includeOutput = true } = {}) {
      await ensureImported(scope, id);
      const [evalRow] = await db
        .select()
        .from(evaluations)
        .where(and(eq(evaluations.id, id), scopeMatch(scope)));
      if (!evalRow) return undefined;
      const trialRows = await loadTrials(db, id);
      const outputs = includeOutput ? await readTrialOutputs(artifacts, trialRows) : undefined;
      return evaluationFromRows(evalRow, trialRows, outputs);
    },

    async list(
      scope: EvaluationScope,
      { includeDeleted = false, includeOutput = false } = {},
    ): Promise<EvaluationRun[]> {
      await hydrateUnhydratedInScope(db, artifacts, scope);
      const evalRows = await db
        .select()
        .from(evaluations)
        .where(
          includeDeleted
            ? scopeMatch(scope)
            : and(scopeMatch(scope), isNull(evaluations.deletedAt)),
        )
        .orderBy(desc(evaluations.createdAt));
      if (evalRows.length === 0) return [];
      const trialRows = await db
        .select()
        .from(trials)
        .where(
          inArray(
            trials.evaluationId,
            evalRows.map((row) => row.id),
          ),
        )
        .orderBy(asc(trials.trialIndex));
      const byEval = new Map<string, (typeof trialRows)[number][]>();
      for (const trial of trialRows) {
        const list = byEval.get(trial.evaluationId) ?? [];
        list.push(trial);
        byEval.set(trial.evaluationId, list);
      }
      return Promise.all(
        evalRows.map(async (row) => {
          const rows = byEval.get(row.id) ?? [];
          const outputs = includeOutput ? await readTrialOutputs(artifacts, rows) : undefined;
          return evaluationFromRows(row, rows, outputs);
        }),
      );
    },

    async revisions(scope: EvaluationScope): Promise<Map<string, number>> {
      await hydrateUnhydratedInScope(db, artifacts, scope);
      const rows = await db
        .select({ id: evaluations.id, revision: evaluations.revision })
        .from(evaluations)
        .where(scopeMatch(scope));
      return new Map(rows.map((row) => [row.id, row.revision]));
    },

    async start(input: EvaluationInput, initial: () => EvaluationRun): Promise<number> {
      await ensureImported(input, input.id);
      return db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, input, input.id);
        if (!evalRow) {
          const created = initial();
          created.status = "running";
          created.revision = 1;
          await tx.insert(evaluations).values(toEvaluationInsert(created, true));
          const inserts = created.trials.map((t, idx) => toTrialInsert(created.id, idx, t, null));
          if (inserts.length > 0) await tx.insert(trials).values(inserts);
          return created.trials.length;
        }
        const trialRows = await tx
          .select({ status: trials.status })
          .from(trials)
          .where(eq(trials.evaluationId, input.id));
        if (
          (evalRow.status !== "queued" && evalRow.status !== "running") ||
          trialRows.some((trial) => trial.status !== "queued")
        )
          throw new RepeatSpendError();
        if (evalRow.status === "queued") {
          await tx
            .update(evaluations)
            .set({ status: "running", revision: sql`${evaluations.revision} + 1` })
            .where(eq(evaluations.id, input.id));
        }
        return trialRows.length;
      });
    },

    async finish(scope: EvaluationScope, id: string): Promise<void> {
      await ensureImported(scope, id);
      const now = new Date();
      await db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (evalRow?.status !== "running") return;
        await failUnfinishedTrials(
          tx,
          id,
          "Not completed because the evaluation stopped",
          now,
          false,
        );
        const [failed] = await tx
          .select({ trialIndex: trials.trialIndex })
          .from(trials)
          .where(and(eq(trials.evaluationId, id), eq(trials.status, "failed")))
          .limit(1);
        await tx
          .update(evaluations)
          .set({ status: failed ? "failed" : "completed", finishedAt: now, config: CLEAR_BLOCKED })
          .where(eq(evaluations.id, id));
        await bumpRevision(tx, id);
      });
    },

    async fail(scope: EvaluationScope, id: string, error: string): Promise<void> {
      await ensureImported(scope, id);
      const now = new Date();
      await db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (!evalRow || evalRow.status === "completed" || evalRow.status === "failed") return;
        await tx
          .update(evaluations)
          .set({ status: "failed", error, finishedAt: now, config: CLEAR_BLOCKED })
          .where(eq(evaluations.id, id));
        await failUnfinishedTrials(
          tx,
          id,
          "Evaluation interrupted before this trial completed",
          now,
          false,
        );
        await bumpRevision(tx, id);
      });
    },

    cancel: (scope: EvaluationScope, id: string, login: string) =>
      stopOrDelete(scope, id, login, false),
    softDelete: (scope: EvaluationScope, id: string, login: string) =>
      stopOrDelete(scope, id, login, true),

    async update(scope: EvaluationScope, id: string, change: (run: EvaluationRun) => unknown) {
      await ensureImported(scope, id);
      return db.transaction(async (tx) => {
        const evalRow = await lockEvaluation(tx, scope, id);
        if (!evalRow) throw new Error("Evaluation record is missing");
        const trialRows = await loadTrials(tx, id);
        const outputs = await readTrialOutputs(artifacts, trialRows);
        const run = evaluationFromRows(evalRow, trialRows, outputs);
        const before = run.trials.map((trial) => JSON.stringify(trial));
        if ((await change(run)) === false) return run;
        run.revision = evalRow.revision + 1;
        const { id: _, ...evalFields } = toEvaluationInsert(run, evalRow.hydrated);
        await tx.update(evaluations).set(evalFields).where(eq(evaluations.id, id));
        for (let index = 0; index < run.trials.length; index += 1) {
          const trial = run.trials[index];
          if (!trial || JSON.stringify(trial) === before[index]) continue;
          const prev = trialRows[index];
          const prevOut = outputs[index];
          const outputChanged =
            !prev ||
            prevOut?.log !== trial.log ||
            JSON.stringify(prevOut?.steps) !== JSON.stringify(trial.steps);
          const outputKey = outputChanged
            ? await writeTrialOutput(artifacts, scope, id, index, trial)
            : prev.outputKey;
          await upsertTrial(tx, toTrialInsert(id, index, trial, outputKey));
        }
        return run;
      });
    },
  };
}

/** Pairs an `ArtifactStore` with Postgres evaluation storage without a global `WeakMap`. */
export function withEvaluationStore(artifacts: ArtifactStore, db: Database): ArtifactStore {
  const store = createEvaluationStore(db, artifacts);
  return new Proxy(artifacts, {
    get(target, property) {
      if (property === "evaluations") return store;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
