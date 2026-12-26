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
const MiB = 1024 ** 2;
const sha = /^[a-f0-9]{40}$/;
const decode = (bytes: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

// No checkout, archive attributes (export-subst/export-ignore), smudge filters,
// replace refs, hooks, local configuration or credentials from the caller.
type Options = { token?: string; localRepo?: string; signal?: AbortSignal };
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

/** The file index is valid only for the duration of the callback. */
export async function withReviewSnapshot<T>(
  { repository, baseSha, headSha }: Point,
  options: Options,
  use: (snapshot: ReviewSnapshot) => Promise<T>,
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
  function git(args: string[], maxBuffer = MiB, input?: string, extra?: NodeJS.ProcessEnv) {
    return new Promise<Buffer>((ok, fail) => {
      // POSIX sh limits each file to 1536 Ki 512-byte blocks. Keep even a small
      // fetch packed so the limit covers the whole incoming pack, not each blob.
      const fetch = args[0] === "fetch";
      const child = execFile(
        fetch ? "/bin/sh" : "git",
        fetch
          ? [
              "-c",
              'ulimit -f 1572864 && exec git -c http.followRedirects=false -c fetch.unpackLimit=1 -c gc.auto=0 "$@"',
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
      child.stdin?.on("error", () => {}).end(input);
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
      await git(
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--depth=1",
          `https://github.com/${repository}.git`,
          baseSha,
          headSha,
        ],
        MiB,
        undefined,
        auth,
      );
    }
    for (const id of [baseSha, headSha])
      if ((await git(["cat-file", "-t", id])).toString().trim() !== "commit")
        throw new Error("Review point must name commits");
    const listing = decode(await git(["ls-tree", "-rlz", headSha], 32 * MiB));
    const entries = [];
    let total = 0;
    for (const row of listing.split("\0")) {
      if (!row) continue;
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(row);
      if (!match) throw new Error("Unsupported review tree entry (submodule or unsafe name)");
      const [, , id, size, path] = match;
      if (
        !id ||
        !path ||
        /[\p{Cc}\\]/u.test(path) ||
        path.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p))
      )
        throw new Error("Unsafe review path");
      total += Number(size);
      if (total > 1536 * MiB || Number(size) > 128 * MiB || entries.length >= 100000)
        throw new Error("Review repository exceeds snapshot limit");
      entries.push({ id, size: Number(size), path, mode: match[1] as string });
    }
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
          baseSha,
          headSha,
          "--",
        ],
        8 * MiB,
      ),
    );
    if (!diff) throw new Error("Empty review diff");
    const modes = new Map(entries.map((e) => [e.path, e.mode]));
    return await withBlobs(cwd, env, entries, (files) =>
      use({ diff, files, modes, point: { repository, baseSha, headSha } }),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
