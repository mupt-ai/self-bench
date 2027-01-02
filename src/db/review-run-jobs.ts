import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import {
  REVIEW_RUN_DEADLINE_MS,
  REVIEW_RUN_EXPIRED,
  REVIEW_RUN_INTERRUPTED,
  REVIEW_RUN_QUEUE_MS,
  type RunKey,
  type RunOwner,
} from "../code-review/run/contracts.js";
import type { ValidationBenchRun } from "../code-review/store.js";
import type { Database } from "./client.js";
import { reviewRunJobs as jobs } from "./review-run-schema.js";

export type ReviewRunJob = typeof jobs.$inferSelect;
// A saved attempt can still be an execution failure. Never continue paid work without a metered score.
export function continuingBatch(row: ReviewRunJob) {
  if (
    row.status !== "completed" ||
    !row.result?.score ||
    row.result.totalCostUsd == null ||
    row.costUnknown
  )
    return undefined;
  return row.selection.batch;
}
export type NewReviewRunJob = Pick<
  ReviewRunJob,
  | keyof RunKey
  | "userGithubId"
  | "githubRepoId"
  | "repository"
  | "selection"
  | "revision"
  | "fingerprint"
>;
const scope = (owner: RunOwner) =>
  and(eq(jobs.orgId, owner.orgId), eq(jobs.repoId, owner.repoId), eq(jobs.userId, owner.userId));
const keyWhere = (key: RunKey) => and(scope(key), eq(jobs.id, key.id));
const active = inArray(jobs.status, ["queued", "running"]);

export function createReviewRunJobs(db: Database, now = () => new Date()) {
  const read = async (key: RunKey) => (await db.select().from(jobs).where(keyWhere(key)))[0];
  const running = (key: RunKey) =>
    and(keyWhere(key), eq(jobs.status, "running"), gt(jobs.expiresAt, now()));
  return {
    read,
    async expire(owner: RunOwner) {
      const at = now();
      await db
        .update(jobs)
        .set({
          status: "failed",
          updatedAt: at,
          error: sql`case when ${jobs.status} = 'queued' then ${REVIEW_RUN_EXPIRED} else ${REVIEW_RUN_INTERRUPTED} end`,
        })
        .where(and(scope(owner), active, lte(jobs.expiresAt, at)));
    },
    async list(owner: RunOwner) {
      return db
        .select()
        .from(jobs)
        .where(scope(owner))
        .orderBy(
          sql`(${jobs.status} in ('queued', 'running')) desc`,
          desc(jobs.createdAt),
          desc(jobs.id),
        )
        .limit(20);
    },
    async reserve(input: NewReviewRunJob) {
      const at = now();
      const [inserted] = await db
        .insert(jobs)
        .values({
          ...input,
          status: "queued",
          createdAt: at,
          updatedAt: at,
          expiresAt: new Date(at.getTime() + REVIEW_RUN_QUEUE_MS),
        })
        .onConflictDoNothing()
        .returning();
      return inserted ?? (await read(input));
    },
    async claim(key: RunKey) {
      const at = now();
      return (
        await db
          .update(jobs)
          .set({
            status: "running",
            updatedAt: at,
            expiresAt: new Date(at.getTime() + REVIEW_RUN_DEADLINE_MS + 60_000),
          })
          .where(and(keyWhere(key), eq(jobs.status, "queued"), gt(jobs.expiresAt, at)))
          .returning()
      )[0];
    },
    async fail(key: RunKey, error: string) {
      await db
        .update(jobs)
        .set({ status: "failed", error, updatedAt: now() })
        .where(and(keyWhere(key), active));
    },
    async complete(key: RunKey, result: ValidationBenchRun) {
      // Hand off the unique active slot atomically. A repeated completion cannot enqueue twice.
      await db.transaction(async (tx) => {
        const at = now();
        const [row] = await tx
          .update(jobs)
          .set({ status: "completed", updatedAt: at, result })
          .where(running(key))
          .returning();
        const batch = row && continuingBatch(row);
        if (!row || !batch) return;
        const [next, ...remaining] = batch.remaining;
        if (!next) return;
        const { reviewer, novelJudges } = row.selection;
        await tx.insert(jobs).values({
          ...key,
          id: next.id,
          userGithubId: row.userGithubId,
          githubRepoId: row.githubRepoId,
          repository: row.repository,
          selection: {
            requestId: next.id,
            caseId: next.caseId,
            reviewer,
            novelJudges,
            confirmSpend: true,
            batch: { ...batch, remaining },
          },
          revision: next.revision,
          fingerprint: next.fingerprint,
          status: "queued",
          createdAt: at,
          updatedAt: at,
          expiresAt: new Date(at.getTime() + REVIEW_RUN_QUEUE_MS),
        });
      });
    },
    async recentResults(owner: Pick<RunOwner, "orgId" | "repoId">) {
      const rows = await db
        .select({ result: jobs.result })
        .from(jobs)
        .where(
          and(
            eq(jobs.orgId, owner.orgId),
            eq(jobs.repoId, owner.repoId),
            eq(jobs.status, "completed"),
          ),
        )
        .orderBy(desc(jobs.createdAt), desc(jobs.id))
        .limit(101);
      return {
        runs: rows.slice(0, 100).flatMap(({ result }) => (result ? [result] : [])),
        truncated: rows.length > 100,
      };
    },
    async beginCall(key: RunKey) {
      // Mark the amount unknown before dispatch. A crash can never look like a zero-cost call.
      return (
        (
          await db
            .update(jobs)
            .set({ costUnknown: true, updatedAt: now() })
            .where(and(running(key), eq(jobs.costUnknown, false)))
            .returning({ id: jobs.id })
        ).length === 1
      );
    },
    async meterCall(key: RunKey, amount: number) {
      if (!Number.isFinite(amount) || amount < 0) return false;
      // A provider receipt may arrive after Temporal has marked this activity interrupted.
      // Reconcile the one already-claimed call without reopening the job or allowing new spend.
      return (
        (
          await db
            .update(jobs)
            .set({
              costUnknown: false,
              knownCostUsd: sql`${jobs.knownCostUsd} + ${amount}`,
              updatedAt: now(),
            })
            .where(
              and(
                keyWhere(key),
                inArray(jobs.status, ["running", "failed"]),
                eq(jobs.costUnknown, true),
              ),
            )
            .returning({ id: jobs.id })
        ).length === 1
      );
    },
  };
}
export type ReviewRunJobs = ReturnType<typeof createReviewRunJobs>;
