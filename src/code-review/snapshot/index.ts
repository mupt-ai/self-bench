import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { withBlobs } from "./blobs.js";

interface Point {
  repository: string;
  baseSha: string;
  headSha: string;
}
export interface ReviewSnapshot {
  readonly diff: string;
  readonly files: Pick<ReadonlyMap<string, Buffer>, "get" | "has" | "keys" | "size"> &
    Iterable<[string, Buffer]>;
  readonly point: Point;
  readonly modes: ReadonlyMap<string, string>;
}
/** A change without its repository: the diff, and head files fetched one by one as they are read. */
export interface ReviewChange {
  readonly diff: string;
  readonly point: Point;
  /** A file of the head tree. Undefined when there is none, or it is larger than `maxBytes`. */
  read(path: string, maxBytes: number): Promise<Buffer | undefined>;
}
const MiB = 1024 ** 2;
const sha = /^[a-f0-9]{40}$/;
const decode = (bytes: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

// No checkout, archive attributes (export-subst/export-ignore), smudge filters,
// replace refs, hooks, local configuration or credentials from the caller.
type Options = { token?: string; localRepo?: string; signal?: AbortSignal };
interface Commits {
  cwd: string;
  env: NodeJS.ProcessEnv;
  git(args: string[], maxBuffer?: number): Promise<Buffer>;
  point: Point;
}

export function materializeReviewSnapshot(point: Point, options: Options = {}) {
  return withReviewSnapshot(point, options, async (snapshot) => {
    const files = new Map<string, Buffer>();
    let total = 0;
    for (const [path, bytes] of snapshot.files) {
      total += bytes.length;
      if (total > 192 * MiB) throw new Error("Review repository exceeds snapshot limit");
      files.set(path, bytes);
    }
    return { ...snapshot, files };
  });
}

/**
 * A private bare repository holding the two commits. `lean` downloads their file lists but no file
 * contents: git then fetches a file from GitHub when a later command reads it.
 */
async function withCommits<T>(
  { repository, baseSha, headSha }: Point,
  options: Options,
  lean: boolean,
  use: (commits: Commits) => Promise<T>,
): Promise<T> {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    repository.split("/").some((p) => /^\.+$/.test(p)) ||
    !sha.test(baseSha) ||
    !sha.test(headSha)
  )
    throw new Error("Invalid review repository or commit");
  const cwd = await mkdtemp(join(tmpdir(), "review-objects-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: "https",
    LC_ALL: "C",
  };
  // POSIX sh limits each file, in 512-byte blocks. Keep even a small fetch packed so the limit
  // covers the whole incoming pack, not each blob. A lean repository needs far less.
  const blocks = lean ? 524288 : 1572864;
  function git(args: string[], maxBuffer = MiB, extra?: NodeJS.ProcessEnv) {
    return new Promise<Buffer>((ok, fail) => {
      const fetch = args[0] === "fetch";
      // Any command may download in a lean repository, so each one runs under the same limits.
      const guarded = fetch || lean;
      const child = execFile(
        guarded ? "/bin/sh" : "git",
        guarded
          ? [
              "-c",
              `ulimit -f ${blocks} && exec git -c http.followRedirects=false -c fetch.unpackLimit=1 -c gc.auto=0 "$@"`,
              "git",
              ...args,
            ]
          : args,
        {
          cwd,
          env: { ...env, ...extra },
          encoding: "buffer",
          timeout: fetch ? 300000 : 120000,
          maxBuffer,
          ...(options.signal && { signal: options.signal }),
        },
        (error, out) => {
          // Do not include git diagnostics, object contents or authentication headers in logs.
          if (error) fail(new Error(`Review snapshot: git ${args[0]} failed or exceeded limits`));
          else ok(out);
        },
      );
      child.stdin?.on("error", () => {}).end();
    });
  }
  try {
    await git(["init", "--bare", "--template="]);
    if (options.localRepo) {
      const root = resolve(options.localRepo);
      const dot = join(root, ".git");
      const objects = join(
        (await stat(dot).then(
          (s) => s.isDirectory(),
          () => false,
        ))
          ? dot
          : root,
        "objects",
      );
      if (objects.includes(":")) throw new Error("Unsupported object path");
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    } else {
      const auth = options.token
        ? {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.extraHeader",
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${options.token}`).toString("base64")}`,
          }
        : {};
      const url = `https://github.com/${repository}.git`;
      const fetch = ["fetch", "--no-tags", "--no-recurse-submodules", "--depth=1"];
      if (lean) {
        // Later reads download from the named remote, with the same credentials.
        Object.assign(env, auth);
        await git(["remote", "add", "origin", url]);
        await git([...fetch, "--filter=blob:none", "origin", baseSha, headSha]);
      } else await git([...fetch, url, baseSha, headSha], MiB, auth);
    }
    for (const id of [baseSha, headSha])
      if ((await git(["cat-file", "-t", id])).toString().trim() !== "commit")
        throw new Error("Review point must name commits");
    return await use({ cwd, env, git, point: { repository, baseSha, headSha } });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** The head tree's files. `sized` also reads each file's size, which needs its contents. */
async function headFiles({ git, point }: Commits, sized: boolean) {
  const listing = decode(await git(["ls-tree", sized ? "-rlz" : "-rz", point.headSha], 32 * MiB));
  const entries = [];
  let total = 0;
  for (const row of listing.split("\0")) {
    if (!row) continue;
    const match = /^(100644|100755|120000) blob ([a-f0-9]{40})(?: +(\d+))?\t(.+)$/.exec(row);
    if (!match || (sized && !match[3]))
      throw new Error("Unsupported review tree entry (submodule or unsafe name)");
    const [, mode, id, bytes, path] = match;
    if (
      !mode ||
      !id ||
      !path ||
      /[\p{Cc}\\]/u.test(path) ||
      path.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p))
    )
      throw new Error("Unsafe review path");
    const size = Number(bytes ?? 0);
    total += size;
    if (total > 1536 * MiB || size > 128 * MiB || entries.length >= 100000)
      throw new Error("Review repository exceeds snapshot limit");
    entries.push({ id, size, path, mode });
  }
  return entries;
}

async function changeDiff({ git, point }: Commits) {
  const diff = decode(
    await git(
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-textconv",
        "--no-ext-diff",
        "--no-renames",
        "--full-index",
        point.baseSha,
        point.headSha,
        "--",
      ],
      8 * MiB,
    ),
  );
  if (!diff) throw new Error("Empty review diff");
  return diff;
}

/** The whole repository at the head. The file index is valid only for the duration of the callback. */
export function withReviewSnapshot<T>(
  point: Point,
  options: Options,
  use: (snapshot: ReviewSnapshot) => Promise<T>,
): Promise<T> {
  return withCommits(point, options, false, async (commits) => {
    const entries = await headFiles(commits, true);
    const diff = await changeDiff(commits);
    const modes = new Map(entries.map((e) => [e.path, e.mode]));
    return withBlobs(commits.cwd, commits.env, entries, (files) =>
      use({ diff, files, modes, point: commits.point }),
    );
  });
}

/**
 * The change alone: only the files the diff touches are downloaded, and `read` fetches any other
 * head file on request. The head's file list is checked as a whole snapshot's is, apart from file
 * sizes, which are unknown until a file is read. Reads work only during the callback.
 */
export function withReviewChange<T>(
  point: Point,
  options: Options,
  use: (change: ReviewChange) => Promise<T>,
): Promise<T> {
  return withCommits(point, options, true, async (commits) => {
    const ids = new Map((await headFiles(commits, false)).map((e) => [e.path, e.id]));
    const diff = await changeDiff(commits);
    return use({
      diff,
      point: commits.point,
      async read(path, maxBytes) {
        const id = ids.get(path);
        if (!id) return undefined;
        const size = Number((await commits.git(["cat-file", "-s", id])).toString());
        if (!(size <= maxBytes)) return undefined;
        return commits.git(["cat-file", "blob", id], size + 1);
      },
    });
  });
}

/** A change's diff, downloading nothing but the files it touches. */
export function reviewDiff(point: Point, options: Options = {}) {
  return withCommits(point, options, true, changeDiff);
}
