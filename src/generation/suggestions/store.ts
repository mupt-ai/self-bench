import type { SuggestionJob } from "../../contracts/docs-suggestions.js";
import type { GenerationReference } from "../../contracts/generation.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import { HttpError } from "../../lib/http-error.js";

export type JobKey = { orgId: number; repoId: number; id: string };
export type Attempt = JobKey & { runId: string };
export type Job = Omit<SuggestionJob, "version"> & {
  generation: GenerationReference;
  runId: string;
  source: string;
  browserUser?: number;
  deadline: number;
  // A reserved row keeps its identity and reviewed text across an ambiguous start.
  runs: Record<number, string>;
  submittingUntil: number;
};
export type Snapshot = { archive: string; fileCount: number };
export const jobPrefix = (orgId: number, repoId: number) =>
  `organizations/${orgId}/docs-jobs/${repoId}/`;
export const jobPath = (key: JobKey) => jobPrefix(key.orgId, key.repoId) + key.id;
const expired = (job: Job) =>
  (job.status === "queued" || job.status === "reading") && Date.now() > job.deadline;
export const failed = (job: Job, error: string): Job => ({ ...job, status: "failed", error });

export async function readJob(records: EncryptedRecordStore, key: JobKey) {
  const saved = await records.read<Job>(jobPath(key));
  if (!saved) throw new HttpError(404, "Suggestion job not found.");
  const job = expired(saved.value)
    ? failed(saved.value, "The job timed out. Retry to start a new sandbox.")
    : saved.value;
  return { job, version: saved.version };
}
export function present(job: Job, version: number): SuggestionJob {
  const {
    id,
    repo,
    paths,
    fileCount,
    coverage,
    model,
    sandbox,
    createdAt,
    status,
    error,
    suggestions,
    submitted,
    pending,
  } = job;
  return {
    id,
    repo,
    paths,
    fileCount,
    coverage,
    model,
    sandbox,
    createdAt,
    status,
    error,
    suggestions,
    submitted,
    pending,
    taskRuns: submitted.flatMap((n) => job.runs[n] ?? []),
    version,
  };
}
