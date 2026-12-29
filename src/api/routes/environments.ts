import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_DOC_ARCHIVE_BASE64 } from "../../contracts/docs-checks.js";
import type { User } from "../../db/users.js";
import { stopVariantChecks } from "../../generation/tasks/variant.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { buildEnvironment } from "./build-environment.js";
import { connectedRepo } from "./connected-repo.js";
import { environmentItem, environmentTasks } from "./environment-items.js";
import type { RevisionRouteOptions } from "./task-feedback.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/environments(?:\/(?:(\d{1,15})(?:\/(build))?|(docs)))?$/;

const JSON_LIMIT = 1024 * 1024;
/**
 * A repository's environments change each approved task's files. Each task is built and checked
 * as a variant, so a run condition can run them all.
 *
 * - `GET {repo}/environments`: each environment and how many of its tasks are ready.
 * - `POST {repo}/environments {environment, generation}`: saves one and builds every approved task.
 * - `POST {repo}/environments/docs`: builds variants with one frozen Docs snapshot.
 * - `GET {repo}/environments/{id}`: one, with each task's check.
 * - `POST {repo}/environments/{id}/build {generation}`: builds the approved tasks it has none ready
 *   or checking for: tasks approved since, and ones whose check failed.
 * - `DELETE {repo}/environments/{id}`: removes it and its variants.
 */
export async function environmentsRoute(
  options: RevisionRouteOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
): Promise<boolean> {
  const match = route.exec(url.pathname);
  if (!match) return false;
  const [, org = "", owner, name, id, action, docs] = match;
  const method = request.method ?? "GET";
  const allowed = docs
    ? method === "POST"
    : id
      ? action
        ? method === "POST"
        : method === "GET" || method === "DELETE"
      : method === "GET" || method === "POST";
  if (!allowed) return false;
  if (method !== "GET" && options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return true;
  }
  const { users, repos, tasks } = options;
  const connected = await connectedRepo({ users, repos }, user, org, `${owner}/${name}`, response);
  if (!connected) return true;
  const { tenant, repo } = connected;
  if (docs && repo.kind !== "eval") {
    sendJson(response, 409, { error: "Documentation comparisons require an eval dataset." });
    return true;
  }
  const store = tasks.variants;
  if (!id && method === "GET") {
    const [environments, variants] = await Promise.all([
      store.listEnvironments(repo.id),
      store.listForRepo(repo.id),
    ]);
    sendJson(response, 200, {
      environments: environments.map((environment) => environmentItem(environment, variants)),
    });
    return true;
  }
  if (id && method === "DELETE") {
    // Deleted first, so no build starts a check after the stop below; repeating it retries the stop.
    if (!(await store.deleteEnvironment(repo.id, Number(id)))) {
      sendJson(response, 404, { error: "environment not found" });
      return true;
    }
    const running = await store.runningChecks(repo.id, { environmentId: Number(id) });
    const unstopped = await stopVariantChecks(running, options.workflows, store);
    if (unstopped > 0) {
      sendJson(response, 502, {
        error: `Deleted, but ${unstopped} running ${unstopped === 1 ? "check" : "checks"} did not stop. Delete it again to retry.`,
      });
      return true;
    }
    sendJson(response, 200, { deleted: true });
    return true;
  }
  const environment = id ? await store.findEnvironment(repo.id, Number(id)) : undefined;
  if (id && !environment) {
    sendJson(response, 404, { error: "environment not found" });
    return true;
  }
  if (environment && method === "GET") {
    const [variants, approved] = await Promise.all([
      store.listForRepo(repo.id),
      tasks.listForRepo(repo.id),
    ]);
    sendJson(response, 200, {
      environment: environmentItem(environment, variants),
      tasks: environmentTasks(environment, variants, approved),
    });
    return true;
  }
  // Creating one, or building one's missing tasks: both start checks with generation settings.
  let raw: Record<string, unknown>;
  try {
    const text = (
      await readBody(request, JSON_LIMIT + (docs ? MAX_DOC_ARCHIVE_BASE64 : 0))
    ).toString("utf8");
    raw = text ? JSON.parse(text) : {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
  } catch {
    sendJson(response, 400, { error: "Send the environment as JSON." });
    return true;
  }
  const result = await buildEnvironment(options, { user, tenant, repo }, raw, !!docs, environment);
  sendJson(response, result.status, result.body);
  return true;
}
