import type { ServerResponse } from "node:http";
import type { Org, User } from "../../db/users.js";
import { tenantFor } from "../auth/tenant.js";
import { sendJson } from "../http.js";

/** The repository store, as far as finding a connected repository goes. */
type RepoLookup<Repo> = { find(orgId: number, fullName: string): Promise<Repo | undefined> };

/**
 * The org and repository a route's address names, when the person belongs to the org and the
 * repository is connected to it. Otherwise answers 404 and returns undefined, so the route
 * returns `true` (the request is handled).
 */
export async function connectedRepo<Repo>(
  options: { readonly users: Parameters<typeof tenantFor>[0]; readonly repos: RepoLookup<Repo> },
  user: User,
  org: string,
  fullName: string,
  response: ServerResponse,
): Promise<{ tenant: Org; repo: Repo } | undefined> {
  const tenant = await tenantFor(options.users, user, org);
  const repo = tenant ? await options.repos.find(tenant.id, fullName) : undefined;
  if (!tenant || !repo) {
    sendJson(response, 404, { error: "repository is not connected here" });
    return undefined;
  }
  return { tenant, repo };
}
