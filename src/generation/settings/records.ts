import { type GenerationReference, generationRecordPath } from "../../contracts/generation.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";

export { generationRecordPath };

/** The submitter's GitHub token for this run; the hosted worker has no GH_TOKEN of its own. */
function generationGitHubTokenPath(runId: string) {
  return `${generationRecordPath(runId)}/github-token`;
}

/** Persist the run's configuration and GitHub token before any paid work starts. */
export async function saveGenerationRecords(
  records: EncryptedRecordStore,
  runId: string,
  reference: GenerationReference,
  /** None for a scenario, whose run never reads GitHub. */
  githubToken: string | undefined,
) {
  await records.write(generationRecordPath(runId), reference, 0);
  if (githubToken) await saveGenerationGitHubToken(records, runId, githubToken);
}

/** Persist the submitter's GitHub token for a run's worker; the hosted worker has none. */
export async function saveGenerationGitHubToken(
  records: EncryptedRecordStore,
  runId: string,
  githubToken: string,
) {
  await records.write(generationGitHubTokenPath(runId), { value: githubToken }, 0);
}

/** The submitter's saved GitHub token, when this run stored one. */
export async function readGenerationGitHubToken(
  records: EncryptedRecordStore,
  runId: string,
): Promise<string | undefined> {
  return (await records.read<{ value: string }>(generationGitHubTokenPath(runId)))?.value.value;
}
