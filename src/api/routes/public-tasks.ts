import type { IncomingMessage, ServerResponse } from "node:http";
import { BundleNotFoundError, expandBundle } from "../../artifacts/bundle.js";
import type { ArtifactStore } from "../../artifacts/index.js";
import { editTaskToml } from "../../artifacts/task-toml.js";
import { tomlWithLimits } from "../../harnesses/harbor/task-limits.js";
import type { ReleaseTask } from "../../public/release-rule.js";
import { type ReleasedResults, settingIdOf } from "../../public/release-trials.js";
import type {
  PublishedRelease,
  PublishedTask,
  PublishedTaskFiles,
} from "../../public/release-types.js";
import { TaskArchiveTooLarge, taskArchive } from "../../public/task-archive.js";
import { sendJson } from "../http.js";
import { sendTagged, type TaggedBody, tagged } from "../tagged.js";
import { type ChosenTrial, createTrialBodies, type TrialBodiesOptions } from "./public-trials.js";

/**
 * A release's tasks, their files and their downloads never change (each release pins the
 * compiled task its evaluations ran, and artifacts are written once), but they must go when the
 * release is withdrawn or replaced, within the minute the Public Results page promises. So the CDN and
 * browsers keep them a minute, then ask again, and a copy that is still current costs a bodyless
 * 304. A new release has new addresses, so none of this delays one.
 */
const TASK_DATA = "public, max-age=60, s-maxage=60";
const JSON_TYPE = "application/json; charset=utf-8";
/**
 * A task id, once decoded from its address segment: letters, digits, `.`, `_`, `~` and `-`, with
 * `/` between names, as a public benchmark's `datacurve/httpx-…` has (sent encoded, as `%2F`).
 */
const TASK_ID = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
const ARCHIVE = ".tar.gz";
/** Releases whose task lists are kept, most recently used last. */
const KEPT_RELEASES = 64;

/** Where a published task's compiled bundle is, and the limits its task.toml is shown with. */
type PublishedBundle = Pick<ReleaseTask, "limits"> & { key: string };

type TaskRelease = Pick<PublishedRelease, "releaseId" | "settings" | "trialsPublished">;

/**
 * One release's tasks: the list it answers with, each task's compiled bundle by id, and, when the
 * release published its trials, each trial by task id and then setting id.
 */
interface TaskIndex {
  list: TaggedBody;
  bundles: Map<string, PublishedBundle>;
  trials: Map<string, Map<string, ChosenTrial>>;
}

/**
 * Each task's public id, in key order: its own id, or, when two tasks of the release share one
 * (the same pull request from two batches), the later ones numbered `~2`, `~3`, …
 */
export function publishedTasks(
  tasks: readonly ReleaseTask[],
): { key: string; task: PublishedTask; bundle?: PublishedBundle }[] {
  const seen = new Map<string, number>();
  return [...tasks]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((task) => {
      const count = (seen.get(task.taskId) ?? 0) + 1;
      seen.set(task.taskId, count);
      return {
        key: task.key,
        task: {
          id: count === 1 ? task.taskId : `${task.taskId}~${count}`,
          ...(task.difficulty ? { difficulty: task.difficulty } : {}),
          ...(task.repository ? { repository: task.repository } : {}),
          ...(task.sourcePr !== undefined ? { sourcePr: task.sourcePr } : {}),
          ...(task.sourceUrl ? { sourceUrl: task.sourceUrl } : {}),
        },
        ...(task.bundleKey
          ? {
              bundle: { key: task.bundleKey, ...(task.limits ? { limits: task.limits } : {}) },
            }
          : {}),
      };
    });
}

export interface PublicTaskRoutesOptions {
  /** A release's tasks as its row records them (`ReleaseStore.releasedTasks`). */
  releasedTasks(id: string): Promise<ReleaseTask[] | undefined>;
  /**
   * Its results and where their trials are (`ReleaseStore.releasedResults`); with `trials`,
   * a release that published its trials shows them. Without, it shows its tasks alone.
   */
  releasedResults?(id: string): Promise<ReleasedResults | undefined>;
  trials?: TrialBodiesOptions["trials"];
  artifacts: Pick<ArtifactStore, "stat" | "openReadByKey" | "getByKey">;
}

/**
 * The tasks of a release that published them: the list, each task's files for the viewer, and
 * each task as a download. The caller has checked that the release is current and published its
 * tasks. None of it is for search engines: the tasks are a benchmark, kept out of crawls so it
 * stays out of training data (robots.txt says so too).
 */
export function createPublicTaskRoutes(options: PublicTaskRoutesOptions) {
  const indexes = new Map<string, Promise<TaskIndex | undefined>>();
  const files = new Map<string, TaggedBody>();
  const { releasedResults, trials } = options;
  const trialBody = trials ? createTrialBodies({ trials }) : undefined;
  const indexOf = ({
    releaseId,
    settings,
    trialsPublished,
  }: TaskRelease): Promise<TaskIndex | undefined> => {
    const found = indexes.get(releaseId);
    if (found) {
      indexes.delete(releaseId);
      indexes.set(releaseId, found);
      return found;
    }
    const ids = trialsPublished ? new Set(settings.map(({ id }) => id)) : undefined;
    const reading = Promise.all([
      options.releasedTasks(releaseId),
      ids && trialBody ? releasedResults?.(releaseId) : undefined,
    ]).then(([tasks, released]) => {
      if (!tasks) return undefined;
      const entries = publishedTasks(tasks);
      const trials = new Map<string, Map<string, ChosenTrial>>();
      for (const { key: taskKey, task } of entries) {
        if (!released) break;
        const bySetting = new Map<string, ChosenTrial>();
        for (const [settingKey, results] of Object.entries(released.results)) {
          const settingId = settingIdOf(settingKey);
          const result = results[taskKey];
          // Stored results are counted grades; old releases can omit pass for a failure.
          if (!settingId || !ids?.has(settingId) || !result) continue;
          bySetting.set(settingId, {
            line: released.line,
            settingKey,
            settingId,
            taskKey,
            taskId: task.id,
            result,
            endpointHosts: released.endpointHosts,
            ...(released.releasedAt ? { releasedAt: released.releasedAt } : {}),
          });
        }
        if (bySetting.size > 0) {
          trials.set(task.id, bySetting);
          task.passed = Object.fromEntries(
            [...bySetting].map(([settingId, chosen]) => [settingId, chosen.result.pass === true]),
          );
          const minutes = Object.fromEntries(
            [...bySetting].flatMap(([settingId, chosen]) =>
              chosen.result.minutes === undefined ? [] : [[settingId, chosen.result.minutes]],
            ),
          );
          if (Object.keys(minutes).length) task.minutes = minutes;
        }
      }
      return {
        list: tagged(JSON.stringify({ tasks: entries.map((entry) => entry.task) })),
        bundles: new Map(
          entries.flatMap((entry) => (entry.bundle ? [[entry.task.id, entry.bundle]] : [])),
        ),
        trials,
      };
    });
    // A failed read is not kept: the next request reads again.
    reading.catch(() => indexes.delete(releaseId));
    indexes.set(releaseId, reading);
    for (const oldest of indexes.keys()) {
      if (indexes.size <= KEPT_RELEASES) break;
      indexes.delete(oldest);
    }
    return reading;
  };
  const missing = (response: ServerResponse, error = "not found") => {
    response.setHeader("cache-control", "no-store");
    sendJson(response, 404, { error });
  };

  return {
    /** Answers `/api/public/releases/<releaseId>/tasks` and below; `rest` follows `tasks`. */
    async handle(
      request: IncomingMessage,
      response: ServerResponse,
      release: TaskRelease,
      rest: readonly string[],
    ): Promise<void> {
      response.setHeader("x-robots-tag", "noindex");
      const { releaseId } = release;
      const index = await indexOf(release);
      if (!index) return missing(response);
      if (rest.length === 0) {
        sendTagged(request, response, index.list, {
          "cache-control": TASK_DATA,
          "content-type": JSON_TYPE,
        });
        return;
      }
      // `<task>` is its files; `<task>/<task>.tar.gz` its download, named so `curl -O` keeps the
      // name. A task's own id may end in `.tar.gz`, so the two never share a shape. A setting's
      // trial on it is `<task>/trials/<setting id>`, the one shape of three.
      const [encodedId = "", file] = rest;
      let id: string;
      try {
        id = decodeURIComponent(encodedId);
      } catch {
        return missing(response, "No such task in this release");
      }
      if (rest.length === 3 && file === "trials") {
        let settingId: string;
        try {
          settingId = decodeURIComponent(rest[2] ?? "");
        } catch {
          return missing(response, "No such trial in this release");
        }
        const chosen = index.trials.get(id)?.get(settingId);
        const body = chosen && (await trialBody?.(releaseId, chosen));
        if (!body) return missing(response, "No such trial in this release");
        sendTagged(request, response, body, {
          "cache-control": TASK_DATA,
          "content-type": JSON_TYPE,
        });
        return;
      }
      const download = rest.length === 2 && file === `${encodedId}${ARCHIVE}`;
      const bundle =
        (rest.length === 1 || download) && id.length <= 160 && TASK_ID.test(id)
          ? index.bundles.get(id)
          : undefined;
      if (!bundle) return missing(response, "No such task in this release");
      // A benchmark's `org/name` id is named `org-name`, one folder and a plain file name.
      if (download) return sendArchive(request, response, options, bundle, id.replaceAll("/", "-"));
      const key = `${releaseId}/${id}`;
      let body = files.get(key);
      if (!body) {
        let expanded: Awaited<ReturnType<typeof expandBundle>>;
        try {
          expanded = await expandBundle(options.artifacts, bundle.key);
        } catch (error) {
          if (error instanceof BundleNotFoundError)
            return missing(response, "Task files not found");
          throw error;
        }
        const { limits } = bundle;
        // Only a task SelfBench built has limits; a public benchmark's is shown as published.
        const { files: shown } = limits
          ? editTaskToml(expanded, (text) => tomlWithLimits(text, limits))
          : expanded;
        const answer: PublishedTaskFiles = { taskId: id, files: shown };
        body = tagged(JSON.stringify(answer));
        files.set(key, body);
        for (const oldest of files.keys()) {
          if (files.size <= KEPT_RELEASES) break;
          files.delete(oldest);
        }
      }
      sendTagged(request, response, body, {
        "cache-control": TASK_DATA,
        "content-type": JSON_TYPE,
      });
    },
  };
}

/** The task as a `.tar.gz` named after it, or a 304 when the browser already holds it. */
async function sendArchive(
  request: IncomingMessage,
  response: ServerResponse,
  options: Pick<PublicTaskRoutesOptions, "artifacts">,
  bundle: PublishedBundle,
  id: string,
): Promise<void> {
  let archive: Awaited<ReturnType<typeof taskArchive>>;
  try {
    archive = await taskArchive(options.artifacts, bundle.key, id, bundle.limits);
  } catch (error) {
    if (!(error instanceof TaskArchiveTooLarge)) throw error;
    response.setHeader("cache-control", "no-store");
    sendJson(response, 413, { error: "This task is too large to download here" });
    return;
  }
  if (!archive) {
    response.setHeader("cache-control", "no-store");
    sendJson(response, 404, { error: "Task files not found" });
    return;
  }
  response.setHeader("etag", archive.etag);
  response.setHeader("cache-control", TASK_DATA);
  const held = request.headers["if-none-match"]
    ?.split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === archive.etag);
  if (held) {
    response.writeHead(304).end();
    return;
  }
  response.writeHead(200, {
    "content-type": "application/gzip",
    "content-length": archive.bytes.length,
    "content-disposition": `attachment; filename="${id}${ARCHIVE}"`,
    "x-content-type-options": "nosniff",
  });
  response.end(archive.bytes);
}
