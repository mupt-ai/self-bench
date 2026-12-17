const RELEASE_ACCOUNTS = "SELFBENCH_RELEASE_GITHUB_IDS";

/**
 * The GitHub accounts whose workspaces may release, from `SELFBENCH_RELEASE_GITHUB_IDS`: a
 * comma-separated list of GitHub account ids (the stable `id` GitHub reports for an organization
 * or user, never a login, which can be renamed and claimed by someone else). Unset or empty, the
 * default, no workspace may, so a self-hosted deployment gets the feature only by naming itself.
 */
export function releaseAccountIds(env: NodeJS.ProcessEnv = process.env): ReadonlySet<number> {
  const ids = (env[RELEASE_ACCOUNTS] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error(`${RELEASE_ACCOUNTS} must be a comma-separated list of GitHub account ids`);
  return new Set(ids);
}

/** What a workspace that may not release is told. */
export const RELEASE_REFUSED = "This workspace cannot release.";

/** Whether a workspace may release (and have groups, which exist only to be released): one of its connected GitHub accounts is listed. */
export function canRelease(
  workspace: { readonly github: readonly { readonly githubId: number }[] },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const allowed = releaseAccountIds(env);
  return workspace.github.some((account) => allowed.has(account.githubId));
}
