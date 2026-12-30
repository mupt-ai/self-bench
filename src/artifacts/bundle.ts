import { basename, posix } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import { GATE_TASK_FILE, SNAPSHOT_PATHS } from "../sandbox/gate-bundle.js";
import type { ArtifactStore } from "./index.js";
import { attemptSnapshot } from "./snapshot-store.js";
import type { TaskFiles } from "./task-files.js";
import {
  type BundleFile,
  isInlineCandidate,
  taskBundlePrefix,
  taskFilesFromBundle,
} from "./task-files.js";

/** All a bundle is read with. */
type BundleStore = Pick<ArtifactStore, "stat" | "openReadByKey" | "getByKey">;

const MAX_BUNDLE_ENTRIES = 20_000;
const MAX_CACHED_BYTES = 64 * 1024 * 1024;

const inFlight = new Map<string, Promise<TaskFiles>>();
/** Expanded bundles by key and digest, least recently used first. */
const expanded = new Map<string, { files: TaskFiles; bytes: number }>();
let expandedBytes = 0;

/**
 * Viewer files for the bundle at `key`. A compiled bundle is read from the gate task the compiler
 * wrote beside it, which is the same tree without its repository snapshots, so opening a task
 * streams kilobytes instead of the hundreds of MB the snapshots weigh. Other bundles are streamed
 * whole. Results are kept in memory by content digest: a task page that re-reads the same bundle
 * costs one metadata lookup instead of a full pass.
 */
export async function expandBundle(store: BundleStore, key: string): Promise<TaskFiles> {
  const object = await store.stat(key);
  // Objects written without a recorded digest are expanded every time rather than cached.
  const identity = object ? `${key}@${object.sha256}` : undefined;
  const cached = identity ? expanded.get(identity) : undefined;
  if (identity && cached) {
    expanded.delete(identity);
    expanded.set(identity, cached);
    return cached.files;
  }
  const flight = identity ?? key;
  const pending = inFlight.get(flight);
  if (pending) return pending;
  const promise = expand(store, key)
    .then((files) => {
      if (identity) remember(identity, files);
      return files;
    })
    .finally(() => inFlight.delete(flight));
  inFlight.set(flight, promise);
  return promise;
}

function remember(identity: string, files: TaskFiles): void {
  const bytes = files.files.reduce(
    (total, file) => total + file.path.length + (file.text?.length ?? 0),
    0,
  );
  if (bytes > MAX_CACHED_BYTES) return;
  expanded.set(identity, { files, bytes });
  expandedBytes += bytes;
  for (const [oldest, entry] of expanded) {
    if (expandedBytes <= MAX_CACHED_BYTES) break;
    expanded.delete(oldest);
    expandedBytes -= entry.bytes;
  }
}

/** Read only named inline text files, without populating the task viewer's cache. */
export function readBundleTextFiles(
  store: BundleStore,
  key: string,
  paths: readonly string[],
): Promise<TaskFiles> {
  return expand(
    store,
    key,
    (name, size) =>
      isInlineCandidate(name, size) &&
      paths.some((path) => name === path || name === `harbor-task/${path}`),
  );
}

async function expand(
  store: BundleStore,
  key: string,
  keep = isInlineCandidate,
): Promise<TaskFiles> {
  const light = await withoutSnapshots(store, key);
  if (light) {
    const files = await readArchive(store, light.key, keep);
    if (files) return taskFilesFromBundle([...files, ...light.snapshots], taskIdFromKey(key));
  }
  const files = await readArchive(store, key, keep);
  if (!files) throw new BundleNotFoundError(key);
  return taskFilesFromBundle(files, taskIdFromKey(key));
}

/**
 * The gate task beside a compiled bundle, with the snapshot entries it leaves out listed by size.
 * Tasks with services, and bundles compiled before the split existed, have no gate task.
 */
async function withoutSnapshots(
  store: BundleStore,
  key: string,
): Promise<{ key: string; snapshots: BundleFile[] } | undefined> {
  const suffix = "/harbor-task.tar.gz";
  if (!key.endsWith(suffix)) return undefined;
  const directory = key.slice(0, -suffix.length);
  // Optional: any trouble finding the split files only means reading the full bundle.
  const [gate, snapshot] = await Promise.all([
    store.stat(`${directory}/${GATE_TASK_FILE}`).catch(() => undefined),
    attemptSnapshot(store, directory).catch(() => undefined),
  ]);
  if (!gate || !snapshot) return undefined;
  return {
    key: `${directory}/${GATE_TASK_FILE}`,
    snapshots: SNAPSHOT_PATHS.map((path) => ({ path, sizeBytes: snapshot.sizeBytes })),
  };
}

/**
 * Streams an archive straight from the artifact store and keeps only the small text files the
 * viewer shows; undefined when there is no object at `key`. Nothing touches disk: large entries
 * are skipped as they stream past, where a persistent unpacked cache once filled the API's disk.
 */
export async function readArchive(
  store: Pick<BundleStore, "openReadByKey">,
  key: string,
  keep = isInlineCandidate,
): Promise<BundleFile[] | undefined> {
  const body = await store.openReadByKey(key);
  return body ? readEntries(body, keep) : undefined;
}

/** The files of a `.tar.gz` stream, with the bytes of those `keep` asks for. */
export async function readEntries(body: Readable, keep = isInlineCandidate): Promise<BundleFile[]> {
  const archive = extract();
  const streaming = pipeline(body, createGunzip(), archive);
  // A stream failure also ends the loop below; it is rethrown by the final await.
  streaming.catch(() => undefined);
  const files: BundleFile[] = [];
  const seen = new Set<string>();
  for await (const entry of archive) {
    const { name, size = 0, type } = entry.header;
    if (type !== "file") {
      entry.resume();
      continue;
    }
    const path = bundlePath(name);
    if (seen.has(path) || seen.size >= MAX_BUNDLE_ENTRIES) {
      archive.destroy();
      throw new Error(`bundle repeats ${path} or has too many files`);
    }
    seen.add(path);
    if (!keep(path, size)) {
      entry.resume();
      files.push({ path, sizeBytes: size });
      continue;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk as Buffer);
    files.push({ path, sizeBytes: size, bytes: Buffer.concat(chunks) });
  }
  await streaming;
  return files;
}

/** Read a single video on demand, never as part of the task listing. */
export async function readBundleVideo(store: BundleStore, key: string, path: string) {
  const type = /\.mp4$/i.test(path) ? "video/mp4" : /\.webm$/i.test(path) ? "video/webm" : null;
  if (!type) return undefined;
  const keep = (name: string, size: number) =>
    size > 0 && size <= 16 * 1024 * 1024 && (name === path || name === `harbor-task/${path}`);
  const light = await withoutSnapshots(store, key);
  const files =
    (light && (await readArchive(store, light.key, keep))) ?? (await readArchive(store, key, keep));
  if (!files) return undefined;
  const bytes = files.find((file) => file.path === taskBundlePrefix(files) + path)?.bytes;
  return bytes ? { type, bytes } : undefined;
}

function bundlePath(name: string): string {
  const path = posix.normalize(name.replace(/^\.\/+/, ""));
  if (!path || path === "." || path === ".." || path.startsWith("/") || path.startsWith("../")) {
    throw new Error(`bundle path escapes its root: ${name}`);
  }
  return path;
}

function taskIdFromKey(key: string): string {
  const segments = key.split("/");
  const name = basename(key);
  // .../authoring/<candidateId>/source-task.tar.gz or .../<group>/<taskId>/<hash>/.../harbor-task.tar.gz
  const groupIndex = segments.findIndex((segment, index) => index >= 2 && segment !== "runs");
  const taskSegment = segments[groupIndex + 1];
  return taskSegment ?? name.replace(/\.tar\.gz$/, "");
}

export class BundleNotFoundError extends Error {
  constructor(key: string) {
    super(`bundle not found: ${key}`);
  }
}
