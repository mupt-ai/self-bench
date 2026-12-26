import type { Org, UserStore } from "../../db/users.js";
import { lookupRepo } from "./github-repos.js";

// Both browser requests and worker callbacks revalidate the exact GitHub identity.
export async function reviewAccess(
  users: UserStore,
  userGithubId: number,
  tenant: Org,
  repository: string,
  githubId: number,
  fetchImpl: typeof fetch = fetch,
) {
  const token = await users.gitHubToken(userGithubId);
  const current =
    token &&
    (await lookupRepo({ githubApiUrl: "https://api.github.com" }, token, repository, fetchImpl));
  if (
    !current ||
    !token ||
    current.githubId !== githubId ||
    current.fullName.toLowerCase() !== repository.toLowerCase() ||
    (current.private &&
      tenant.kind === "org" &&
      !tenant.github.some((a) =>
        current.fullName.toLowerCase().startsWith(`${a.login.toLowerCase()}/`),
      ))
  )
    return;
  return { token, current };
}
