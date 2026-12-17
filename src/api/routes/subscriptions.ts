import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { User } from "../../db/users.js";
import { plans, privateApp } from "../../gateway/dari-link/private-app.js";
import { subscriptions } from "../../gateway/dari-link/private-store.js";
import { readBody } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openOrgScope } from "./org-scope.js";

const action = z.union([
  z.object({ kind: z.enum(plans), name: z.string().trim().min(1).max(48) }).strict(),
  z.object({ state: z.string().min(1).max(128), code: z.string().min(1).max(2048) }).strict(),
  z.object({ remove: z.uuid() }).strict(),
]);
export async function subscriptionRoutes(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/subscriptions$/.exec(url.pathname);
  if (!match) return false;
  const app = privateApp(options.env ?? process.env);
  const scope = await openOrgScope(
    options,
    request,
    response,
    user,
    match[1] ?? "",
    !!app && !!options.vault && !user.apiKey,
  );
  if ("sent" in scope || !options.vault || !app) return true;
  const { tenant, send } = scope;
  const store = subscriptions(options.vault.records, { orgId: tenant.id, userId: user.id }, app);
  try {
    if (request.method === "GET") return send([200, await store.list()]);
    if (request.method !== "POST") return send([405, { error: "Method not allowed" }]);
    const body = action.parse(JSON.parse((await readBody(request, 4096)).toString()));
    if ("kind" in body) return send([200, await store.begin(body.kind, body.name)]);
    if ("remove" in body) await store.revoke(body.remove);
    else await store.finish(body.state, body.code);
    return send([200, await store.list()]);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return send([400, { error: "Invalid subscription request." }]);
    return send([
      403,
      { error: "Could not verify the subscription. Check the account and try again." },
    ]);
  }
}
