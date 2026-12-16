import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { docsPaths } from "../../contracts/docs-checks.js";
import { isGitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { apiHeaders } from "../../third_party/github/oauth.js";
import { docsChoices, docsSnapshots } from "../docs-snapshots.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { lookupRepo } from "./github-repos.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const prNumber = z.int().positive().optional();
const selection = z.union([
  z.strictObject({ paths: z.string().max(5000), pr: prNumber, excerpt: z.boolean().optional() }),
  z.strictObject({ browse: z.literal(true), pr: prNumber }),
]);
export async function docsSnapshotsRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/docs-snapshots$/.exec(
    url.pathname,
  );
  if (request.method !== "POST" || !match?.[1] || !match[2]) return false;
  if (user.apiKey || (options.publicUrl && !trustedMutation(request, options.publicUrl, user))) {
    sendJson(response, 403, { error: "Sign in to read documentation from GitHub." });
    return true;
  }
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { repo, tenant } = connected;
  if (!isGitHubRepo(repo) || !repo.docsCheck) {
    sendJson(response, 409, { error: "Connect the repository to Docs Checks first." });
    return true;
  }
  const token = await options.users.gitHubToken(user.githubId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const current = token && (await lookupRepo(options.auth, token, repo.fullName, fetchImpl));
  if (
    !token ||
    !current ||
    current.githubId !== repo.githubId ||
    (current.private &&
      tenant.kind === "org" &&
      !tenant.github.some((account) =>
        current.fullName.toLowerCase().startsWith(`${account.login.toLowerCase()}/`),
      ))
  ) {
    sendJson(response, 403, { error: "The connected repository is not accessible." });
    return true;
  }
  try {
    const input = selection.parse(
      JSON.parse((await readBody(request, 16 * 1024)).toString("utf8")),
    );
    const read = async (path: string) => {
      const res = await fetchImpl(
        `${options.auth.githubApiUrl}/repos/${current.fullName}/${path}`,
        {
          headers: apiHeaders(token),
          redirect: "error",
        },
      );
      if (!res.ok)
        throw new Error(
          `GitHub could not read the docs (${res.status}). Check the paths, PR number and repository access.`,
        );
      return res.json();
    };
    response.setHeader("cache-control", "no-store");
    if ("browse" in input) {
      const choices = await docsChoices(read, current.defaultBranch, input.pr);
      sendJson(response, 200, { choices });
      return true;
    }
    const snapshots = await docsSnapshots(
      read,
      current.defaultBranch,
      docsPaths(input.paths),
      input.pr,
      input.excerpt,
    );
    sendJson(response, 200, { snapshots, repo: current.fullName });
  } catch (error) {
    sendJson(response, 400, {
      error:
        error instanceof Error && !(error instanceof z.ZodError || error instanceof SyntaxError)
          ? error.message
          : "Invalid documentation selection or GitHub response.",
    });
  }
  return true;
}
