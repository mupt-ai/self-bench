import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { localPayloadLimit } from "../../contracts/local-generation.js";
import { mayRunSubscriptions } from "../../db/api-keys.js";
import type { LocalGenerationStore } from "../../db/local-generation.js";
import type { User } from "../../db/users.js";
import { readBody, sendJson } from "../http.js";

const command = z
  .object({
    id: z.uuid(),
    lease: z.uuid(),
    action: z.enum(["claim", "heartbeat", "upload", "complete"]),
    result: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export async function localGenerationRoute(
  store: LocalGenerationStore | undefined,
  scope: { runId: string; orgId: number; repoId: number; owner: number },
  request: IncomingMessage,
  response: ServerResponse,
  user: User,
) {
  if (!store || !user.apiKey || !mayRunSubscriptions(user) || !(await store.active(scope))) {
    sendJson(response, 404, { error: "No active local batch for this key and workspace." });
    return;
  }
  response.setHeader("cache-control", "no-store");
  if (request.method === "GET") {
    sendJson(response, 200, { job: (await store.next(scope, user.apiKey.id)) ?? null });
    return;
  }
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse((await readBody(request, localPayloadLimit)).toString());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const parsed = command.safeParse(body);
  if (
    !parsed.success ||
    (parsed.data.action === "complete") !== (parsed.data.result !== undefined)
  ) {
    sendJson(response, 400, { error: "Invalid local attempt action." });
    return;
  }
  const { id, lease, action, result } = parsed.data;
  const claim = { id, lease, key: user.apiKey.id };
  const ok = await (action === "claim"
    ? store.claim(scope, claim)
    : store.report(scope, claim, result, action === "upload")
  ).catch(() => undefined);
  if (ok === undefined) {
    sendJson(response, 503, { error: "Could not reach the local approval queue." });
    return;
  }
  sendJson(
    response,
    ok ? 200 : 409,
    ok ? { ok } : { error: "This local attempt is no longer available." },
  );
}
