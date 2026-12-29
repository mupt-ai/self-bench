import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { mayUseSubscriptions } from "../../db/api-keys.js";
import type { User } from "../../db/users.js";
import { accounts, embedded, plans } from "../../gateway/subscriptions/accounts.js";
import { readBody, sendJson } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openOrgScope } from "./org-scope.js";

const start = z.object({ kind: z.enum(plans), name: z.string().trim().min(1).max(48) }).strict();
const remove = z.object({ remove: z.uuid() }).strict();
const action = z.union([
  start,
  remove,
  z.strictObject({ cancel: z.uuid() }),
  z.strictObject({ attempt: z.uuid(), code: z.string().trim().min(1).max(2048).optional() }),
]);
export async function subscriptionRoutes(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/subscriptions(\/limits)?$/.exec(url.pathname);
  if (!match) return false;
  const limits = match[2] !== undefined;
  const env = options.env ?? process.env;
  // Signing in again fixes this, so say so rather than hide the route.
  if (embedded(env) && !mayUseSubscriptions(user)) {
    sendJson(response, 403, {
      error:
        "This API key can't use My Subscriptions. Run sbench login again, or create a write key with Use My Subscriptions on.",
    });
    request.resume();
    return true;
  }
  const scope = await openOrgScope(
    options,
    request,
    response,
    user,
    match[1] ?? "",
    embedded(env) && !!options.vault,
  );
  if ("sent" in scope || !options.vault) return true;
  const { tenant, send } = scope;
  const owner = { orgId: tenant.id, userId: user.id };
  try {
    const store = accounts(options.vault, owner);
    if (request.method === "GET")
      return send([200, limits ? { accounts: await store.limits() } : await store.list()]);
    if (limits || request.method !== "POST") return send([405, { error: "Method not allowed" }]);
    const body = action.parse(JSON.parse((await readBody(request, 4096)).toString()));
    if ("kind" in body) return send([200, await store.begin(body.kind, body.name)]);
    if ("cancel" in body) {
      await store.cancel(body.cancel);
      return send([200, { status: "cancelled" }]);
    }
    if ("attempt" in body) return send([200, await store.finish(body.attempt, body.code)]);
    await store.remove(body.remove);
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
