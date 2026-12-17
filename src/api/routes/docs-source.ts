import { z } from "zod";
import { docsPaths } from "../../contracts/docs-checks.js";
import type { Database } from "../../db/client.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import { createRepoStore, isGitHubRepo } from "../../db/repos.js";
import { readJob } from "../../generation/suggestions/store.js";
import { readToken } from "../../lib/signed-token.js";
import { docsSnapshots } from "../docs-snapshots.js";
import { docsReader } from "./docs-snapshots.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

// Only the worker can request staging for an active browser job. GitHub OAuth
// stays in the API. Neither a CLI key nor a sandbox's trial grant can use it.
const grant = z.object({
  id: z.uuid(),
  orgId: z.int(),
  repoId: z.int(),
  runId: z.string(),
  expires: z.number(),
});
export async function stageBrowserDocs(
  authorization: string | undefined,
  secret: string,
  options: Pick<PullRequestRoutesOptions, "users" | "auth" | "fetchImpl"> & {
    records: EncryptedRecordStore;
    db: Database;
  },
) {
  const denied = { status: 403, body: { error: "Cannot read docs." } };
  const parsed = grant.safeParse(
    readToken(authorization?.replace(/^Bearer /, "") ?? "", secret, "docs-source"),
  );
  if (!parsed.success || parsed.data.expires < Date.now()) return denied;
  const { records, users, db } = options;
  const key = parsed.data;
  const { job } = await readJob(records, key);
  if (!job.browserUser || job.runId !== key.runId || job.status !== "reading") return denied;
  const user = await users.findByGitHubId(job.browserUser);
  const tenant = user && (await users.orgsFor(user.id)).find((o) => o.id === key.orgId);
  const repo = await createRepoStore(db).find(key.orgId, job.repo);
  if (!user || !tenant || !repo || !isGitHubRepo(repo) || repo.id !== key.repoId || !repo.docsCheck)
    return denied;
  const { read, current } = await docsReader(options, user, tenant, repo);
  try {
    const [docs] = await docsSnapshots(read, current.defaultBranch, docsPaths(job.paths));
    if (!docs) return denied;
    const latest = await readJob(records, key);
    if (latest.job.runId !== key.runId || latest.job.status !== "reading") return denied;
    await records.write(job.source, { archive: docs.archive, fileCount: docs.fileCount }, 0);
    return { status: 200, body: { ok: true } };
  } catch (error) {
    const reason =
      error instanceof Error &&
      /^(Up to |No files |Unsupported documentation |GitHub )/.test(error.message)
        ? error.message
        : "Check the selected files and repository access, then retry.";
    return { status: 400, body: { error: reason } };
  }
}
