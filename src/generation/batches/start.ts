import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { buildCommit } from "../../contracts/config/build-metadata.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import { type GenerationReference, generationSelectionSchema } from "../../contracts/generation.js";
import {
  commitSchema,
  type RunRequest,
  runRequestSchema,
  type TaskUnit,
} from "../../contracts/index.js";
import type { ConnectedRepo } from "../../db/repos.js";
import { apiHeaders, GitHubOAuthError } from "../../third_party/github/oauth.js";
import { githubRepositoryUrl } from "../../third_party/github/repository.js";
import { buildRunRequest, configureGenerationRun } from "../settings/run.js";

export const batchSubmissionSchema = z
  .object({
    candidateCounts: runRequestSchema.shape.candidateCounts,
    focus: runRequestSchema.shape.focus,
    unit: runRequestSchema.shape.unit,
    generation: generationSelectionSchema.optional(),
  })
  .strict();

export type BatchStarter = (input: RunRequest) => Promise<void>;

/** Resolve an immutable repository revision; workers collect merged-PR provenance, not the browser. */
export async function prepareBatch(options: {
  config: SelfBenchConfig;
  artifacts: ArtifactStore;
  repo: ConnectedRepo;
  token: string;
  githubApiUrl: string;
  githubUrl?: string;
  candidateCounts: RunRequest["candidateCounts"];
  focus?: string;
  unit?: TaskUnit;
  fetchImpl?: typeof fetch;
  generation?: GenerationReference;
}): Promise<RunRequest> {
  const { repo, token, config, artifacts, candidateCounts } = options;
  const response = await (options.fetchImpl ?? fetch)(
    `${options.githubApiUrl}/repos/${repo.fullName}/commits/${encodeURIComponent(repo.defaultBranch)}`,
    { headers: apiHeaders(token), signal: AbortSignal.timeout(15_000) },
  );
  if (!response.ok)
    throw new GitHubOAuthError(
      `Cannot resolve repository revision (${response.status})`,
      response.status,
    );
  const commit = commitSchema.parse(((await response.json()) as { sha?: unknown }).sha);
  const runId = `batch-${randomUUID()}`;
  // Run requests carry a provenance artifact; a batch's is empty because prepareGenerationBatch
  // reads merged PRs straight from GitHub. OAuth secrets never enter history.
  const provenance = await artifacts.put(
    `runs/${runId}/input/provenance.jsonl`,
    Buffer.alloc(0),
    "application/x-ndjson",
  );
  const run = buildRunRequest(config, {
    runId,
    repository: { url: githubRepositoryUrl(repo.fullName, options.githubUrl), commit },
    provenance,
    candidateCounts,
    selfbenchCommit: buildCommit,
  });
  if (options.focus) run.focus = options.focus;
  if (options.unit === "feature") run.unit = "feature";
  if (options.generation) configureGenerationRun(run, options.generation, config);
  return run;
}
