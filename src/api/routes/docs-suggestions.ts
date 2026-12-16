import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { EXCERPT_LIMIT } from "../../contracts/docs-suggestions.js";
import { isGitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { requestedGeneration } from "./generation-request.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const input = z.strictObject({
  excerpt: z.string().trim().min(1).max(EXCERPT_LIMIT),
  generation: z.object({}).passthrough(),
});

// CLI clients supply their own preview, never the user's stored GitHub token.
export async function docsSuggestionsRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/docs-suggestions$/.exec(
    url.pathname,
  );
  if (request.method !== "POST" || !match?.[1] || !match[2]) return false;
  response.setHeader("cache-control", "no-store");
  if (options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return true;
  }
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { tenant, repo } = connected;
  if (!isGitHubRepo(repo) || !repo.docsCheck) {
    sendJson(response, 409, { error: "Connect the repository to Docs Checks first." });
    return true;
  }
  let body: z.infer<typeof input>;
  try {
    body = input.parse(JSON.parse((await readBody(request, 160000)).toString("utf8")));
  } catch {
    sendJson(response, 400, { error: "Select readable documentation and a generation model." });
    return true;
  }
  const requested = await requestedGeneration(
    options,
    { orgId: tenant.id, repoId: repo.id },
    body.generation,
  );
  if ("status" in requested) {
    sendJson(response, requested.status, requested.body);
    return true;
  }
  if (!options.suggestDocs || !requested.generation) {
    sendJson(response, 503, { error: "Task suggestions are unavailable on this deployment." });
    return true;
  }
  try {
    const result = await options.suggestDocs(requested.generation, repo.fullName, body.excerpt);
    sendJson(response, 200, result);
  } catch (error) {
    if (error instanceof HttpError) sendJson(response, error.status, { error: error.message });
    else
      sendJson(response, 502, {
        error:
          "Could not suggest tasks. Try different docs or a different model, or write your own task.",
      });
  }
  return true;
}
