import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { RunningJob } from "../contracts/activity.js";
import { BATCH_LIFETIME_MS, BATCH_START_GRACE_MS } from "../contracts/config/execution-limits.js";
import type { Database } from "./client.js";
import { docsDatasetName } from "./repos.js";
import {
  generationBatches as batches,
  benchmarks,
  repositoryGroups as groups,
  repoRuns,
  repos,
  reviewRunJobs as reviews,
  evaluations as runs,
  trials,
} from "./schema.js";
import { type LiveWorkflow, workflowJobs } from "./workflow-activity.js";

/** Only live work, without loading trial outputs, batch plans or model credentials. */
export async function runningJobs(
  db: Database,
  orgId: number,
  userId: number,
  includeGroups: boolean,
  workflows: LiveWorkflow[],
): Promise<RunningJob[]> {
  const phase = sql<
    Extract<RunningJob, { kind: "generation" }>["phase"]
  >`${batches.state}->>'phase'`;
  // A run with no trial running is starting, between trials, or blocked; only its live workflow
  // tells it from one that was abandoned.
  const liveRuns = workflows
    .filter((w) => w.type === "selfBenchEvaluationRunWorkflow")
    .map((w) => w.id.split("/").at(-1) ?? "");
  const [evaluations, generation, review, background] = await Promise.all([
    db
      .select({
        id: runs.id,
        createdAt: runs.createdAt,
        model: runs.modelLabel,
        repo: repos.fullName,
        docs: repos.docsEval,
        benchmark: benchmarks.name,
        group: groups.name,
        slug: groups.slug,
        blocked: sql<string | null>`${runs.config}->'blocked'->>'reason'`,
        total: sql<number>`count(*)::int`,
        done: sql<number>`(count(*) filter (where ${trials.status} in ('completed','failed')))::int`,
        active: sql<number>`(count(*) filter (where ${trials.status} = 'running'))::int`,
      })
      .from(runs)
      .leftJoin(repos, eq(repos.id, runs.repoId))
      .leftJoin(benchmarks, eq(benchmarks.id, runs.benchmarkId))
      .leftJoin(groups, eq(groups.id, runs.groupId))
      .innerJoin(trials, eq(trials.evaluationId, runs.id))
      .where(
        and(
          or(
            sql`${runs.status} = 'running'`,
            and(eq(runs.status, "queued"), inArray(runs.id, liveRuns)),
          ),
          isNull(runs.deletedAt),
          or(
            eq(repos.orgId, orgId),
            eq(benchmarks.orgId, orgId),
            includeGroups ? eq(groups.orgId, orgId) : undefined,
          ),
        ),
      )
      .groupBy(runs.id, repos.id, benchmarks.id, groups.id)
      .having(or(sql`bool_or(${trials.status} = 'running')`, inArray(runs.id, liveRuns))),
    db
      .select({ id: batches.runId, name: repos.fullName, createdAt: batches.createdAt, phase })
      .from(repos)
      .innerJoin(repoRuns, eq(repoRuns.repoId, repos.id))
      .innerJoin(batches, eq(batches.runId, repoRuns.runId))
      .where(
        and(
          eq(repos.orgId, orgId),
          gt(batches.createdAt, new Date(Date.now() - BATCH_LIFETIME_MS - BATCH_START_GRACE_MS)),
          sql`${phase} in ('preparing','discovering','authoring','exporting','cancelling')`,
        ),
      ),
    // The review Run page lists only the signed-in user's jobs.
    db
      .select({ id: reviews.id, name: repos.fullName, createdAt: reviews.createdAt })
      .from(reviews)
      .innerJoin(repos, eq(repos.id, reviews.repoId))
      .where(
        and(
          eq(reviews.orgId, orgId),
          eq(repos.orgId, orgId),
          eq(repos.codeReview, true),
          eq(reviews.userId, userId),
          eq(reviews.status, "running"),
          gt(reviews.expiresAt, new Date()),
        ),
      ),
    workflowJobs(db, orgId, includeGroups, workflows),
  ]);
  // A run recorded while these were read concurrently may come back from both.
  const recorded = new Set(evaluations.map((row) => row.id));
  const jobs = background.filter((job) => job.kind !== "evaluation" || !recorded.has(job.id));
  const sources = new Map<string, string>();
  if (evaluations.some((row) => row.docs)) {
    const docs = await db
      .select({ githubId: repos.githubId, name: repos.fullName })
      .from(repos)
      .where(and(eq(repos.orgId, orgId), eq(repos.docsCheck, true)));
    for (const repo of docs)
      if (repo.githubId !== null) sources.set(docsDatasetName(orgId, repo.githubId), repo.name);
  }
  for (const {
    id,
    createdAt,
    repo,
    docs,
    benchmark,
    group,
    slug,
    blocked,
    model,
    done,
    total,
    active,
  } of evaluations) {
    const name = docs && repo ? sources.get(repo) : (repo ?? benchmark ?? group);
    if (!name) continue;
    jobs.push({
      kind: "evaluation",
      id,
      createdAt: createdAt.toISOString(),
      name,
      scope: docs ? "docs" : benchmark ? "public" : group ? "group" : "repo",
      ...(slug ? { slug } : {}),
      state: blocked !== null ? "blocked" : active + done === 0 ? "starting" : "running",
      ...(blocked !== null ? { reason: blocked } : {}),
      model,
      done,
      total,
      active,
    });
  }
  const liveBatches = new Set(
    workflows.filter((w) => w.type === "selfBenchBatchWorkflow").map((w) => w.id),
  );
  for (const row of generation)
    if (liveBatches.has(row.id))
      jobs.push({ ...row, kind: "generation", createdAt: row.createdAt.toISOString() });
  for (const row of review)
    jobs.push({ ...row, kind: "review", createdAt: row.createdAt.toISOString() });
  return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}
