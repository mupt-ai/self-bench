import { isDeepStrictEqual } from "node:util";
import type { DocsIdea } from "../../contracts/docs-suggestions.js";
import { EVAL_OWNER } from "../../contracts/evals.js";
import { docsDatasetName, type GitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import {
  generationRecordPath,
  saveGenerationRecords,
} from "../../generation/settings/credentials.js";
import {
  type Job,
  type JobKey,
  jobPath,
  present,
  type Snapshot,
} from "../../generation/suggestions/store.js";
import {
  scenarioCandidateId,
  scenarioRequestSchema,
  scenarioRunId,
  stageScenario,
  startTaskFromScenario,
} from "../../generation/tasks/scenario-start.js";
import { HttpError } from "../../lib/http-error.js";
import { consumerScenario } from "../docs-checks.js";
import { requestedGeneration } from "./generation-request.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

// The encrypted record's version serializes reviews across tabs and CLI processes.
// Freeze each accepted draft before the first side effect. After a lost response
// resume the exact same run/workflow; never allocate a second paid candidate.
export async function reviewDrafts(
  options: PullRequestRoutesOptions,
  user: User,
  repo: GitHubRepo,
  key: JobKey,
  job: Job,
  version: number,
  ideas: DocsIdea[],
  pick: number[],
) {
  const { vault, suggestions, repos, tasks, artifacts } = options;
  if (!vault || !suggestions) throw new HttpError(503, "Generation unavailable.");
  const { records } = vault;
  if (job.status !== "ready" || job.submittingUntil > Date.now())
    throw new HttpError(409, "This job is not ready for changes. Refresh and try again.");
  if (
    ideas.length !== job.suggestions.length ||
    ideas.some((idea, i) => job.runs[i + 1] && !isDeepStrictEqual(job.suggestions[i], idea))
  )
    throw new HttpError(409, "Cannot change a submitted draft.");
  if (
    pick.some((n) => !ideas[n - 1] || job.submitted.includes(n)) ||
    new Set(pick).size !== pick.length
  )
    throw new HttpError(400, "Choose unsubmitted suggestions by number.");
  const path = jobPath(key);
  const save = async () => {
    await records.write(path, job, version);
    version++;
  };
  job.suggestions = ideas;
  if (!pick.length) {
    await save();
    return present(job, version);
  }
  const name = docsDatasetName(repo.orgId, repo.githubId);
  const { orgId } = key;
  const dataset =
    (await repos.createEval({
      orgId,
      slug: name.slice(EVAL_OWNER.length + 1),
      createdBy: user.id,
      docsEval: true,
    })) ?? (await repos.find(orgId, name));
  if (dataset?.kind !== "eval") throw new HttpError(409, "Cannot open the docs dataset.");
  if (
    job.generation.subscriptionUserId !== undefined &&
    job.generation.subscriptionUserId !== user.id
  )
    throw new HttpError(
      403,
      "Only the owner of this private subscription can generate tasks from this job.",
    );
  const requested = await requestedGeneration(
    options,
    { orgId, repoId: dataset.id },
    job.generation.settings,
    user,
  );
  if ("status" in requested) throw new HttpError(requested.status, String(requested.body.error));
  const snapshot = await records.read<Snapshot>(job.source);
  if (!snapshot || !requested.generation)
    throw new HttpError(409, "Missing documentation or generation settings.");
  const generation = requested.generation;
  const scenarios = pick.map((n) => {
    const idea = ideas[n - 1];
    if (!idea) throw new HttpError(400, "Invalid selection.");
    const body = scenarioRequestSchema.parse(
      consumerScenario(
        repo.fullName,
        job.paths,
        idea.description,
        { name: "With Docs", fileCount: job.fileCount, archive: snapshot.value.archive },
        idea,
      ),
    );
    const runId = job.runs[n] ?? scenarioRunId(name);
    job.runs[n] = runId;
    if (!job.pending.includes(n)) job.pending.push(n);
    return { n, runId, body, candidateId: scenarioCandidateId(body.title) };
  });
  job.submittingUntil = Date.now() + 120000;
  await save();
  try {
    for (const { n, runId, body, candidateId } of scenarios) {
      const saved = await records.read<typeof generation>(generationRecordPath(runId));
      if (!saved) await saveGenerationRecords(records, runId, generation, undefined);
      else if (saved.value.repoId !== dataset.id)
        throw new HttpError(409, "The dataset changed. Start a new suggestion job.");
      const staged = await stageScenario({
        artifacts,
        runId,
        candidateId,
        title: body.title,
        difficulty: body.difficulty,
        scenario: body.scenario,
        attachments: body.attachments,
      });
      const existing = await tasks.find(dataset.id, runId, candidateId);
      if (!existing) {
        await tasks.reserveStarted(
          {
            repoId: dataset.id,
            runId,
            candidateId,
            taskId: candidateId,
            title: body.title,
            difficulty: body.difficulty,
            stage: "authoring",
            startedBy: user.id,
          },
          { exactRunId: true },
        );
      }
      if (!existing || existing.pipelineStatus === "in_progress")
        await startTaskFromScenario({
          config: options.config,
          start: suggestions.startTask,
          repository: dataset,
          runId,
          ...staged,
          generation: saved?.value ?? generation,
          ...(options.auth.githubUrl && { githubUrl: options.auth.githubUrl }),
        });
      job.submitted.push(n);
      job.pending = job.pending.filter((i) => i !== n);
      await save();
    }
  } catch {
    throw new HttpError(
      503,
      "Some tasks could not be confirmed. Reopen this job to retry the remaining drafts.",
    );
  } finally {
    job.submittingUntil = 0;
    await save();
  }
  if (job.submitted.length === ideas.length) await records.destroy(job.source);
  return present(job, version);
}
