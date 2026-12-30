import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { BundleNotFoundError, expandBundle } from "../../artifacts/bundle.js";
import type { ArtifactStore } from "../../artifacts/index.js";
import { readProject } from "../../artifacts/project.js";
import { rewriteTaskToml } from "../../artifacts/rewrite-archive.js";
import { editTaskToml } from "../../artifacts/task-toml.js";
import type { RepoStore } from "../../db/repos.js";
import type { RunStore } from "../../db/runs.js";
import type { TaskStore } from "../../db/tasks.js";
import type { User, UserStore } from "../../db/users.js";
import { artifactContentType, isRunArtifactKey } from "../../generation/runs/artifacts.js";
import { tomlWithLimits } from "../../harbor/tasks/task-limits.js";
import { sendJson } from "../http.js";
import { serveBundleVideo } from "./bundle-video.js";
import { connectedRepo } from "./connected-repo.js";

const ORG = "([A-Za-z0-9_.-]+)";
const REPO = "([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)";
const RUN_ID = "([a-z0-9][a-z0-9-]{2,62})";
const operatorRoute = new RegExp(`^/v1/runs/${RUN_ID}/(artifacts|bundle)$`);
const repoRunRoute = new RegExp(
  `^/api/orgs/${ORG}/repos/${REPO}/runs/${RUN_ID}/(artifacts|bundle)$`,
);

export interface RepoRunArtifactRoutesOptions {
  readonly users: UserStore;
  readonly repos: RepoStore;
  readonly runs: Pick<RunStore, "hasRun">;
  readonly tasks: Pick<TaskStore, "hasRun" | "listForRun">;
  readonly artifacts: ArtifactStore;
}

export interface RepoRunArtifactRoutes {
  handle(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    user: User,
  ): Promise<boolean>;
}

/**
 * Org- and repo-scoped run artifacts and expanded task bundles for the web app. Verifies that the
 * caller belongs to the org, the repository is connected to it, and the run belongs to that repo.
 */
export function createRepoRunArtifactRoutes(
  options: RepoRunArtifactRoutesOptions,
): RepoRunArtifactRoutes {
  const { users, repos, runs, tasks, artifacts } = options;
  return {
    async handle(request, url, response, user) {
      if (request.method !== "GET") return false;
      const match = repoRunRoute.exec(url.pathname);
      if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) return false;
      const connected = await connectedRepo(
        { users, repos },
        user,
        match[1],
        `${match[2]}/${match[3]}`,
        response,
      );
      if (!connected) return true;
      const runId = match[4];
      const kind = match[5] as "artifacts" | "bundle";
      const owned =
        (await runs.hasRun(connected.repo.id, runId)) ||
        (await tasks.hasRun(connected.repo.id, runId));
      if (!owned) {
        sendJson(response, 404, { error: "run not found in this repository" });
        return true;
      }
      const video = url.searchParams.get("video");
      if (kind === "bundle" && video !== null) {
        const key = url.searchParams.get("key") ?? "";
        if (!isRunArtifactKey(runId, key) || !key.endsWith(".tar.gz")) {
          sendJson(response, 400, { error: "invalid bundle key" });
        } else {
          await serveBundleVideo(request, response, artifacts, key, video);
        }
        return true;
      }
      if (kind === "bundle" && url.searchParams.has("project")) {
        await serveProject(response, artifacts, runId, url.searchParams.get("key") ?? "");
        return true;
      }
      // The task's own bundle shows the limits it runs with now, which edits keep on its row.
      const key = url.searchParams.get("key");
      const task = key?.endsWith(".tar.gz")
        ? (await tasks.listForRun(runId)).find((each) => each.bundleKey === key)
        : undefined;
      const edit = task && ((text: string) => tomlWithLimits(text, task.limits));
      await serveRunArtifact(url, response, artifacts, runId, kind, edit);
      return true;
    },
  };
}

/** Operator-only `/v1/runs/:runId/{artifacts,bundle}` route. */
export async function handleRunArtifactRoute(
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  context: { readonly store: ArtifactStore; readonly operator: boolean },
): Promise<boolean> {
  if (request.method !== "GET") return false;
  const match = operatorRoute.exec(url.pathname);
  if (!match?.[1] || !match[2]) return false;
  if (!context.operator) {
    sendJson(response, 403, { error: "run routes need the API token" });
    return true;
  }
  await serveRunArtifact(
    url,
    response,
    context.store,
    match[1],
    match[2] as "artifacts" | "bundle",
  );
  return true;
}

async function serveProject(
  response: ServerResponse,
  store: ArtifactStore,
  runId: string,
  key: string,
): Promise<void> {
  if (!isRunArtifactKey(runId, key) || !key.endsWith(".tar.gz")) {
    sendJson(response, 400, { error: "invalid bundle key" });
    return;
  }
  const project = await readProject(store, key, runId);
  if (project) sendJson(response, 200, project);
  else sendJson(response, 404, { error: "project files are not available" });
}

async function serveRunArtifact(
  url: URL,
  response: ServerResponse,
  store: ArtifactStore,
  runId: string,
  kind: "artifacts" | "bundle",
  /** What the bundle's task.toml is shown and downloaded as, for a task's own bundle. */
  toml?: (text: string) => string,
): Promise<void> {
  const key = url.searchParams.get("key") ?? "";
  if (kind === "bundle") {
    if (!isRunArtifactKey(runId, key) || !key.endsWith(".tar.gz")) {
      sendJson(response, 400, { error: "invalid bundle key" });
      return;
    }
    try {
      const files = await expandBundle(store, key);
      sendJson(response, 200, toml ? editTaskToml(files, toml) : files);
    } catch (error) {
      if (error instanceof BundleNotFoundError) {
        sendJson(response, 404, { error: error.message });
        return;
      }
      throw error;
    }
    return;
  }
  if (!isRunArtifactKey(runId, key)) {
    sendJson(response, 400, { error: "invalid artifact key" });
    return;
  }
  const startText = url.searchParams.get("start");
  const start = startText === null ? 0 : Number(startText);
  if (!Number.isInteger(start) || start < 0) {
    sendJson(response, 400, { error: "invalid start offset" });
    return;
  }
  // A bundle whose task.toml is rewritten is served whole: an offset into it means nothing in the
  // stored one.
  const from = toml ? 0 : start;
  const body = await store.openReadByKey(key, from > 0 ? { start: from } : {});
  if (!body) {
    sendJson(response, 404, { error: "artifact not found" });
    return;
  }
  response.writeHead(from > 0 ? 206 : 200, {
    "content-type": artifactContentType(key),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  await pipeline(toml ? rewriteTaskToml(body, toml) : body, response);
}
