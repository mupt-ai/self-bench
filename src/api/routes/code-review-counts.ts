import type { IncomingMessage, ServerResponse } from "node:http";
import { reviewStore } from "../../code-review/store.js";
import { isCodeReview } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { tenantFor } from "../auth/tenant.js";
import { sendJson } from "../http.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const address = /^\/api\/orgs\/([\w.-]+)\/code-review-counts$/;

/** GET /api/orgs/:org/code-review-counts: how many review cases each Code Review repository has. */
export async function codeReviewCountsRoute(
  options: Pick<PullRequestRoutesOptions, "users" | "repos" | "artifacts">,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const org = address.exec(url.pathname)?.[1];
  if (!org || request.method !== "GET") return false;
  const tenant = await tenantFor(options.users, user, org);
  if (!tenant) {
    sendJson(response, 404, { error: "unknown organization" });
    return true;
  }
  const connected = (await options.repos.list(tenant.id)).filter(isCodeReview);
  const counts = await Promise.all(
    connected.map(async (repo) => [
      repo.fullName,
      await reviewStore(options.artifacts, tenant.id, repo.id).counts(),
    ]),
  );
  response.setHeader("cache-control", "private, no-store");
  sendJson(response, 200, { counts: Object.fromEntries(counts) });
  return true;
}
