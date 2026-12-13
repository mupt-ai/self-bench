import type { IncomingMessage, ServerResponse } from "node:http";
import type { EvaluationScope } from "../../contracts/evaluation-scope.js";
import type { Org, User } from "../../db/users.js";
import { unfinished } from "../../evaluation/batches/create.js";
import { tenantFor } from "../auth/tenant.js";
import { sendJson, trustedMutation } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";

/** A response: its status and body. */
export type Reply = readonly [status: number, body: unknown];

/**
 * What an org's collection of evaluation scopes (benchmarks, repository groups) checks first:
 * the org is the person's, and a change comes from the app itself. Answers and returns undefined
 * when not; otherwise the org, and `send`, which answers and says the response was sent.
 */
export async function openOrgScope(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  response: ServerResponse,
  user: User,
  login: string,
  available: boolean,
): Promise<{ tenant: Org; send: (reply: Reply) => true } | { sent: true }> {
  response.setHeader("cache-control", "no-store");
  const send = ([status, body]: Reply): true => {
    sendJson(response, status, body);
    request.resume();
    return true;
  };
  const tenant = await tenantFor(options.users, user, login);
  if (!tenant || !available) return { sent: send([404, { error: "Organization not found" }]) };
  if (request.method !== "GET" && !trustedMutation(request, options.publicUrl, user))
    return { sent: send([403, { error: "Same-origin JSON request required" }]) };
  return { tenant, send };
}

/**
 * What an org's credentials and membership routes check first: the org is the person's, and a
 * change is a POST from an org admin through the app itself. Answers 404 or 403 and returns
 * undefined when not; otherwise the org and whether the request changes anything.
 */
export async function openAdminOrg(
  options: Pick<EvaluationRoutesOptions, "users" | "publicUrl">,
  request: IncomingMessage,
  response: ServerResponse,
  user: User,
  login: string,
): Promise<{ org: Org; mutation: boolean } | undefined> {
  response.setHeader("cache-control", "no-store");
  const org = await tenantFor(options.users, user, login);
  if (!org) {
    sendJson(response, 404, { error: "Organization not found" });
    return undefined;
  }
  const mutation = request.method !== "GET";
  if (
    mutation &&
    (org.role !== "admin" ||
      request.method !== "POST" ||
      !trustedMutation(request, options.publicUrl, user))
  ) {
    sendJson(response, 403, { error: "Organization admin and same-origin JSON request required" });
    return undefined;
  }
  return { org, mutation };
}

/** Why a scope cannot be removed yet: its runs are followed and cancelled only through it. */
export async function unfinishedRuns(
  options: EvaluationRoutesOptions,
  scope: EvaluationScope,
  noun: string,
  checked?: Set<string>,
): Promise<Reply | undefined> {
  const records = options.vault ? await options.vault.batches.listForScope(scope) : [];
  const active = await unfinished(
    options.artifacts,
    scope,
    records.flatMap((record) => record.inputs.map(({ id }) => id)),
  );
  for (const record of records) checked?.add(record.id);
  return active
    ? [409, { error: `Cancel this ${noun}'s unfinished runs before removing it` }]
    : undefined;
}
