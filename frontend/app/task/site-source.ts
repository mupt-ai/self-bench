import { type TaskItem, taskArtifactsPath } from "../../shared/api/client";
import type { CandidateArtifacts, TaskFiles, TaskRow } from "../../shared/lib/types";
import { createApiClient, type TaskSource } from "../sources/types";
import type { TaskRef } from "./review-queue";

const MAX_CACHED_BUNDLES = 8;
/**
 * Bundles by key, oldest first. Bundle objects are written once, so a key goes stale only when its
 * task's limits change, which its task.toml shows (forgetTaskFiles).
 */
const bundles = new Map<string, Promise<TaskFiles>>();

/** Drops the files kept, after a change to what some task.toml says. */
export const forgetTaskFiles = () => bundles.clear();

function repoRunPath(org: string, fullName: string, runId: string): string {
  return `/api/orgs/${encodeURIComponent(org)}/repos/${fullName}/runs/${encodeURIComponent(runId)}`;
}

function cachedBundle(
  org: string,
  fullName: string,
  runId: string,
  key: string,
  /** The bundle's starting project rather than its own files. */
  project = false,
): Promise<TaskFiles> {
  const cacheKey = `${org}\0${fullName}\0${key}\0${project}`;
  const found = bundles.get(cacheKey);
  if (found) {
    bundles.delete(cacheKey);
    bundles.set(cacheKey, found);
    return found;
  }
  const loading = createApiClient("")
    .json<TaskFiles>(
      `${repoRunPath(org, fullName, runId)}/bundle?key=${encodeURIComponent(key)}${
        project ? "&project=1" : ""
      }`,
    )
    .catch((error: unknown) => {
      bundles.delete(cacheKey);
      throw error;
    });
  bundles.set(cacheKey, loading);
  for (const oldest of bundles.keys()) {
    if (bundles.size <= MAX_CACHED_BUNDLES) break;
    bundles.delete(oldest);
  }
  return loading;
}

/** Loads a task's files ahead of the reviewer opening it, so moving to the next task is instant. */
export async function prefetchTaskFiles(org: string, fullName: string, task: TaskRef) {
  const found = await createApiClient("").json<CandidateArtifacts>(
    taskArtifactsPath(org, fullName, task.runId, task.taskId),
  );
  const first = found.bundles[0];
  if (first) await cachedBundle(org, fullName, task.runId, first.key);
}

/**
 * The Ledger's TaskSource for one task in the site: artifacts, bundles, and raw run files all load
 * through the repo-scoped API routes so every read is authorized against the org and repository.
 */
export function siteTaskSource(org: string, fullName: string, task: TaskItem): TaskSource {
  const api = createApiClient("");
  const runBase = repoRunPath(org, fullName, task.runId);
  const artifacts = (): Promise<CandidateArtifacts> =>
    api.json<CandidateArtifacts>(taskArtifactsPath(org, fullName, task.runId, task.taskId));
  const loadBundle = (key: string): Promise<TaskFiles> =>
    cachedBundle(org, fullName, task.runId, key);
  return {
    kind: "run",
    label: task.runId,
    rows: [rowFor(task)],
    artifacts,
    loadBundle,
    loadProject: (key) => cachedBundle(org, fullName, task.runId, key, true),
    bundleVideoUrl: (key, video) => `${runBase}/bundle?${new URLSearchParams({ key, video })}`,
    readArtifact: (key, options) =>
      api.text(
        `${runBase}/artifacts?key=${encodeURIComponent(key)}${
          options?.start ? `&start=${options.start}` : ""
        }`,
      ),
    loadFiles: async (id) => {
      const found = await artifacts();
      const bundle = found.bundles[0];
      if (!bundle) return { taskId: id, files: [] };
      return loadBundle(bundle.key);
    },
  };
}

export function rowFor(task: TaskItem): TaskRow {
  return {
    id: task.taskId,
    name: task.taskId,
    candidateId: task.candidateId,
    difficulty: task.difficulty,
    status: task.pipelineStatus,
    stage: task.stage as TaskRow["stage"],
    ...(task.sourcePr ? { sourcePr: task.sourcePr } : {}),
    ...(task.sourceUrl ? { sourceUrl: task.sourceUrl } : {}),
    ...(task.reasonSummary ? { reasonSummary: task.reasonSummary } : {}),
  };
}
