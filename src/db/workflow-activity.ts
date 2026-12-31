import { and, eq, inArray, isNull } from "drizzle-orm";
import { reviewBatchWorkflowId } from "../code-review/batch.js";
import type { JobScope, RunningJob } from "../contracts/activity.js";
import type { Database } from "./client.js";
import { docsDatasetName } from "./repos.js";
import {
  benchmarks,
  evaluations,
  generationBatches,
  repos,
  repositoryGroups,
  taskEnvironments,
  tasks,
  taskVariants,
} from "./schema.js";

export interface LiveWorkflow {
  type: string;
  id: string;
  started: Date;
  repoId?: unknown;
  jobId?: unknown;
  model?: unknown;
  trials?: unknown;
}

/** Resolve only active workflow IDs against the workspace. Never return workflow arguments or memos. */
export async function workflowJobs(
  db: Database,
  orgId: number,
  includeGroups: boolean,
  workflows: LiveWorkflow[],
): Promise<RunningJob[]> {
  const jobs: RunningJob[] = [];
  const authors = workflows.filter((w) => w.type === "selfBenchAuthorWorkflow").map((w) => w.id);
  const others = workflows.filter(
    (w) => w.type !== "selfBenchAuthorWorkflow" && w.type !== "selfBenchBatchWorkflow",
  );
  if (!authors.length && !others.length) return jobs;
  const [repositories, publicSets, groups, individual, variants] = await Promise.all([
    db
      .select({
        id: repos.id,
        name: repos.fullName,
        docs: repos.docsCheck,
        backing: repos.docsEval,
        github: repos.githubId,
        review: repos.codeReview,
      })
      .from(repos)
      .where(eq(repos.orgId, orgId)),
    others.length
      ? db
          .select({ id: benchmarks.id, name: benchmarks.name, status: benchmarks.status })
          .from(benchmarks)
          .where(eq(benchmarks.orgId, orgId))
      : [],
    includeGroups && others.length
      ? db
          .select({
            id: repositoryGroups.id,
            name: repositoryGroups.name,
            slug: repositoryGroups.slug,
          })
          .from(repositoryGroups)
          .where(eq(repositoryGroups.orgId, orgId))
      : [],
    authors.length
      ? db
          .select({
            id: tasks.id,
            repo: tasks.repoId,
            runId: tasks.runId,
            taskId: tasks.taskId,
            stage: tasks.stage,
            revision: tasks.revisedFrom,
            createdAt: tasks.createdAt,
          })
          .from(tasks)
          .innerJoin(repos, eq(repos.id, tasks.repoId))
          .leftJoin(generationBatches, eq(generationBatches.runId, tasks.runId))
          .where(
            and(
              eq(repos.orgId, orgId),
              inArray(tasks.workflowId, authors),
              eq(tasks.pipelineStatus, "in_progress"),
              isNull(tasks.deletedAt),
              isNull(generationBatches.runId),
            ),
          )
      : [],
    authors.length
      ? db
          .select({
            id: taskVariants.id,
            repo: taskVariants.repoId,
            taskId: taskVariants.taskId,
            environment: taskEnvironments.name,
            createdAt: taskVariants.createdAt,
          })
          .from(taskVariants)
          .innerJoin(repos, eq(repos.id, taskVariants.repoId))
          .innerJoin(
            taskEnvironments,
            and(
              eq(taskEnvironments.id, taskVariants.environmentId),
              eq(taskEnvironments.repoId, repos.id),
            ),
          )
          .innerJoin(tasks, and(eq(tasks.id, taskVariants.parentId), eq(tasks.repoId, repos.id)))
          .where(
            and(
              eq(repos.orgId, orgId),
              inArray(taskVariants.workflowId, authors),
              eq(taskVariants.pipelineStatus, "in_progress"),
              isNull(tasks.deletedAt),
              isNull(taskVariants.deletedAt),
              isNull(taskEnvironments.deletedAt),
            ),
          )
      : [],
  ]);
  const scopes = new Map<string, JobScope & { name: string }>();
  const docs = new Map<string, string>();
  for (const repo of repositories)
    if (repo.docs && repo.github !== null) docs.set(docsDatasetName(orgId, repo.github), repo.name);
  for (const repo of repositories) {
    const name = repo.backing ? docs.get(repo.name) : repo.name;
    if (name) scopes.set(String(repo.id), { name, scope: repo.backing ? "docs" : "repo" });
  }
  for (const b of publicSets) scopes.set(`benchmark-${b.id}`, { name: b.name, scope: "public" });
  for (const g of groups)
    scopes.set(`group-${g.id}`, { name: g.name, scope: "group", slug: g.slug });
  for (const row of individual) {
    const repo = scopes.get(String(row.repo));
    if (repo)
      jobs.push({
        kind: "task",
        id: String(row.id),
        name: repo.name,
        docs: repo.scope === "docs",
        runId: row.runId,
        taskId: row.taskId,
        stage: row.stage,
        revision: row.revision !== null,
        createdAt: row.createdAt.toISOString(),
      });
  }
  for (const row of variants) {
    const repo = scopes.get(String(row.repo));
    if (repo)
      jobs.push({
        kind: "environment",
        docs: repo.scope === "docs",
        id: String(row.id),
        name: repo.name,
        environment: row.environment,
        taskId: row.taskId,
        createdAt: row.createdAt.toISOString(),
      });
  }
  const byRepo = new Map(repositories.map((repo) => [repo.id, repo]));
  const runs: { scope: string; runId: string; job: RunningJob }[] = [];
  const submitted: RunningJob[] = [];
  for (const { type, id, started, repoId, jobId, model, trials } of others) {
    const base = { id, createdAt: started.toISOString() };
    if (
      type === "selfBenchDocsSuggestionsWorkflow" &&
      typeof repoId === "number" &&
      typeof jobId === "string"
    ) {
      const repo = byRepo.get(repoId);
      if (repo?.docs) jobs.push({ ...base, kind: "suggestions", name: repo.name, jobId });
    }
    if (type === "selfBenchReviewBatchWorkflow" && typeof jobId === "string") {
      const repo = byRepo.get(Number(id.split("-").at(-1)));
      if (repo?.review && id === reviewBatchWorkflowId(orgId, repo.id))
        jobs.push({ ...base, kind: "dataset", name: repo.name, jobId });
    }
    if (type === "selfBenchBenchmarkAddWorkflow") {
      const b = publicSets.find((b) => id === `benchmark-add/${b.id}` && b.status === "adding");
      if (b) jobs.push({ ...base, kind: "import", name: b.name });
    }
    const [prefix, key, runId, ...rest] = id.split("/");
    const scope = key && scopes.get(key);
    if (!scope || !key) continue;
    if (type === "selfBenchModelSummaryWorkflow" && prefix === "model-summaries")
      jobs.push({ ...base, ...scope, kind: "summary" });
    if (type === "selfBenchTaskAuditWorkflow" && prefix === "audit")
      jobs.push({ ...base, ...scope, kind: "audit", detail: rest.join("/") });
    if (
      prefix !== "evaluation" ||
      !runId ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(runId)
    )
      continue;
    if (
      type === "selfBenchEvaluationRunWorkflow" &&
      typeof model === "string" &&
      typeof trials === "number"
    )
      submitted.push({
        ...base,
        ...scope,
        kind: "evaluation",
        id: runId,
        state: "starting",
        model,
        done: 0,
        total: trials,
        active: 0,
      });
    if (type === "selfBenchRegradeWorkflow")
      runs.push({ scope: key, runId, job: { ...base, ...scope, kind: "regrade", runId } });
    if (type === "selfBenchFailedTrialWorkflow")
      runs.push({
        scope: key,
        runId,
        job: {
          ...base,
          ...scope,
          kind: "explanation",
          runId,
          detail: `Trial ${Number(rest[1]) + 1}`,
        },
      });
  }
  if (runs.length) {
    const rows = await db
      .select({
        id: evaluations.id,
        repo: evaluations.repoId,
        benchmark: evaluations.benchmarkId,
        group: evaluations.groupId,
      })
      .from(evaluations)
      .where(
        and(
          inArray(
            evaluations.id,
            runs.map((r) => r.runId),
          ),
          isNull(evaluations.deletedAt),
        ),
      );
    const keys = new Map(
      rows.map((row) => [
        row.id,
        row.repo
          ? String(row.repo)
          : row.benchmark
            ? `benchmark-${row.benchmark}`
            : `group-${row.group}`,
      ]),
    );
    for (const run of runs) if (keys.get(run.runId) === run.scope) jobs.push(run.job);
  }
  if (submitted.length) {
    // Once a run has a record, even a deleted one, the record decides whether it is listed.
    const recorded = await db
      .select({ id: evaluations.id })
      .from(evaluations)
      .where(
        inArray(
          evaluations.id,
          submitted.map((job) => job.id),
        ),
      );
    const ids = new Set(recorded.map((row) => row.id));
    jobs.push(...submitted.filter((job) => !ids.has(job.id)));
  }
  return jobs;
}
