import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { User } from "../../db/users.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody } from "../http.js";
import type { EvaluationRoutesOptions } from "./evaluations.js";
import { openOrgScope } from "./org-scope.js";

const add = z
  .object({ provider: z.enum(["Codex", "Claude Code"]), name: z.string().trim().min(1).max(48) })
  .strict();
const change = z.union([add, z.object({ remove: z.string().uuid() }).strict()]);
type Entry = z.infer<typeof add> & { id: string };
export function previewEnabled(options: EvaluationRoutesOptions, user: User) {
  return !user.apiKey && (options.env ?? process.env).SELFBENCH_SUBSCRIPTION_PREVIEW === "true";
}
// Preview labels only. These records are deliberately not executable credentials.
export async function subscriptionPreview(
  options: EvaluationRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/subscription-preview$/.exec(url.pathname);
  if (!match || !previewEnabled(options, user)) return false;
  const records = options.vault?.records;
  const scope = await openOrgScope(options, request, response, user, match[1] ?? "", !!records);
  if ("sent" in scope || !records) return true;
  const { tenant, send } = scope;
  const path = `subscription-preview/${tenant.id}/${user.id}`;
  try {
    const current = await records.read<Entry[]>(path);
    const entries = current?.value ?? [];
    if (request.method === "GET") return send([200, entries]);
    if (request.method !== "POST") return send([405, { error: "Method not allowed" }]);
    const input = change.parse(JSON.parse((await readBody(request, 1024)).toString()));
    if ("remove" in input) {
      const index = entries.findIndex((e) => e.id === input.remove);
      if (index < 0) return send([404, { error: "Subscription not found." }]);
      entries.splice(index, 1);
    } else {
      if (entries.length >= 32) return send([400, { error: "Preview limit reached." }]);
      if (
        entries.some(
          (e) => e.provider === input.provider && e.name.toLowerCase() === input.name.toLowerCase(),
        )
      )
        return send([409, { error: "Choose a different subscription name." }]);
      entries.push({ ...input, id: crypto.randomUUID() });
    }
    await records.write(path, entries, current?.version ?? 0);
    return send([200, entries]);
  } catch (e) {
    if (e instanceof HttpError) return send([e.status, { error: e.message }]);
    if (e instanceof SyntaxError || e instanceof z.ZodError)
      return send([400, { error: "Invalid subscription." }]);
    throw e;
  }
}
