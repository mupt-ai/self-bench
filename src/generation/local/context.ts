import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { ArtifactRef, PullRequestCandidate, RunRequest } from "../../contracts/index.js";
import type { Vault } from "../../db/vault.js";
import { extractRegularArchive } from "../../lib/archive.js";
import { redactSecrets } from "../../lib/redact.js";
import { apiHeaders } from "../../third_party/github/oauth.js";
import { defaultGitHubApiUrl, githubRepository } from "../../third_party/github/repository.js";
import { readGenerationGitHubToken } from "../settings/records.js";
import { readSubmission, SUBMISSION_FILES, type Submission } from "../task/submission.js";

export async function draftFiles(store: ArtifactStore, bundle: ArtifactRef) {
  const dir = await mkdtemp(join(tmpdir(), "selfbench-local-draft-"));
  try {
    const archive = join(dir, "draft.tar.gz");
    await writeFile(archive, await store.get(bundle));
    await extractRegularArchive(archive, dir, { maxEntries: SUBMISSION_FILES.length });
    return await readSubmission(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A fixed list of regular text files, never a model-supplied archive, path or mode. */
export async function packDraft(files: Submission) {
  const archive = pack();
  for (const name of SUBMISSION_FILES) {
    if (files[name])
      archive.entry({ name, mode: name.endsWith(".sh") ? 0o755 : 0o644 }, files[name]);
  }
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(Buffer.from(chunk));
  return gzipSync(Buffer.concat(chunks));
}

/** Use the same Enterprise host as batch preparation; never send a GHES token to GitHub.com. */
export function localGitHubApi(repositoryUrl: string, explicit = process.env.GITHUB_API_URL) {
  return explicit?.trim().replace(/\/+$/, "") || defaultGitHubApiUrl(new URL(repositoryUrl).origin);
}

export async function pullPatch(vault: Vault, run: RunRequest, candidate: PullRequestCandidate) {
  const token = await readGenerationGitHubToken(vault.records, run.runId);
  if (!token) throw new Error("The local batch has no GitHub access.");
  const api = localGitHubApi(run.repository.url);
  const repo = githubRepository(run.repository.url);
  const response = await fetch(
    `${api}/repos/${repo}/compare/${candidate.baseCommit}...${candidate.completedCommit}`,
    {
      headers: { ...apiHeaders(token), Accept: "application/vnd.github.diff" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok || !response.body)
    throw new Error("The pinned pull request diff is unavailable.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.length;
      if (size > 160 * 1024)
        throw new Error("The pull request diff is too large for local generation.");
      chunks.push(chunk);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const diff = Buffer.concat(chunks).toString();
  if (!diff.startsWith("diff --git "))
    throw new Error("The pinned pull request has no usable diff.");
  return redactSecrets(diff);
}
