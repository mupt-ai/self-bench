import type { ArtifactStore } from "../../artifacts/index.js";
import type { ArtifactEntry } from "../../artifacts/types.js";
import type { TaskProgress } from "../../contracts/index.js";
import {
  AGENT_RECORD_NAME,
  AGENT_RESULT_NAME,
  type AgentRunRecord,
  type AgentRunResult,
  ARTIFACT_GROUPS,
  type ArtifactGroup,
  type BundleRef,
  type BundleStage,
  type CandidateArtifacts,
} from "./types.js";

const BUNDLE_NAMES = ["execution-task.tar.gz", "harbor-task.tar.gz", "source-task.tar.gz"];

/**
 * A candidate's artifacts, with its bundles in the order the viewer opens them: the bundle the
 * task runs (`bundleKey`) first, then compiled Harbor trees, newest first.
 */
export async function candidateArtifacts(
  store: ArtifactStore,
  runId: string,
  task: Pick<TaskProgress, "taskId" | "candidateId"> & { readonly bundleKey?: string },
): Promise<CandidateArtifacts> {
  const listed = await Promise.all(
    ARTIFACT_GROUPS.map(async (group) => {
      const prefix = groupPrefix(runId, group, task);
      const listed = await store.list(prefix).catch(() => [] as ArtifactEntry[]);
      const entries =
        group === "provenance"
          ? listed.filter((entry) => entry.key.endsWith(`/${task.candidateId}.json`))
          : listed;
      return [group, entries] as const;
    }),
  );
  const groups = Object.fromEntries(listed) as unknown as Record<
    ArtifactGroup,
    readonly ArtifactEntry[]
  >;
  const bundles: BundleRef[] = [];
  for (const [group, entries] of listed) {
    const stage = bundleStage(group);
    if (!stage) continue;
    for (const entry of entries) {
      if (BUNDLE_NAMES.some((name) => entry.key.endsWith(`/${name}`))) {
        bundles.push({ ...entry, stage });
      }
    }
  }
  bundles.sort(compareBundles);
  const running = bundles.findIndex((bundle) => bundle.key === task.bundleKey);
  if (running > 0) bundles.unshift(...bundles.splice(running, 1));
  const agentEntries = [...groups.authoring, ...groups.review];
  const keys = new Set(agentEntries.map((entry) => entry.key));
  const agents = await Promise.all(
    agentEntries
      .filter((entry) => entry.key.endsWith(`/${AGENT_RECORD_NAME}`))
      .map(async (entry) => {
        const record = await readJson<AgentRunRecord>(store, entry.key);
        if (!record) return undefined; // Skipped; the sheet refreshes every few seconds.
        const resultKey = `${entry.key.slice(0, -AGENT_RECORD_NAME.length)}${AGENT_RESULT_NAME}`;
        const result = keys.has(resultKey)
          ? await readJson<AgentRunResult>(store, resultKey)
          : undefined;
        return { ...record, ...result };
      }),
  );
  return {
    runId,
    taskId: task.taskId,
    candidateId: task.candidateId,
    groups,
    bundles,
    agents: agents.filter((agent) => agent !== undefined),
  };
}

async function readJson<T>(store: ArtifactStore, key: string): Promise<T | undefined> {
  const bytes = await store.getByKey(key).catch(() => undefined);
  try {
    return bytes ? (JSON.parse(Buffer.from(bytes).toString("utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
}

function groupPrefix(
  runId: string,
  group: ArtifactGroup,
  task: Pick<TaskProgress, "taskId" | "candidateId">,
): string {
  switch (group) {
    case "authoring":
      return `runs/${runId}/authoring/${task.candidateId}`;
    case "review":
    case "verification":
      return `runs/${runId}/${group}/${task.candidateId}`;
    case "verify":
    case "conversion":
      return `runs/${runId}/${group}/${task.candidateId}`;
    case "provenance":
      return `runs/${runId}/provenance`;
    default:
      return `runs/${runId}/${group}/${task.taskId}`;
  }
}

function bundleStage(group: ArtifactGroup): BundleStage | undefined {
  switch (group) {
    case "conversion":
      return "conversion";
    case "review":
    case "verification":
      return "review";
    case "verify":
      return "verify";
    case "authoring":
      return "authoring";
    case "environments":
      return "environment";
    case "validation-repairs":
      return "validation-repair";
    case "repairs":
      return "repair";
    default:
      return undefined;
  }
}

const STAGE_ORDER: Record<BundleStage, number> = {
  conversion: 0,
  review: 1,
  verify: 2,
  repair: 3,
  "validation-repair": 4,
  environment: 5,
  authoring: 6,
};

/** Compiled Harbor trees first (they hold the environment, tests, and solution), newest first. */
function compareBundles(left: BundleRef, right: BundleRef): number {
  const rank = (key: string) =>
    key.endsWith("/execution-task.tar.gz") ? 2 : Number(key.endsWith("/harbor-task.tar.gz"));
  const compiled = rank(right.key) - rank(left.key);
  if (compiled !== 0) {
    return compiled;
  }
  if (left.updatedAt && right.updatedAt && left.updatedAt !== right.updatedAt) {
    return left.updatedAt < right.updatedAt ? 1 : -1;
  }
  return STAGE_ORDER[left.stage] - STAGE_ORDER[right.stage] || left.key.localeCompare(right.key);
}

export function isRunArtifactKey(runId: string, key: string): boolean {
  return (
    key.startsWith(`runs/${runId}/`) &&
    !key.includes("\\") &&
    !key.includes("\0") &&
    !key.split("/").some((part) => !part || part === "." || part === "..")
  );
}

export function artifactContentType(key: string): string {
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".jsonl")) return "application/x-ndjson; charset=utf-8";
  if (key.endsWith(".tar.gz") || key.endsWith(".tgz")) return "application/gzip";
  if (/\.(log|txt|md|patch|sh|toml|yaml|yml)$/.test(key)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}
