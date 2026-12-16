import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Point {
  repository: string;
  baseSha: string;
  headSha: string;
}
export interface ReviewSnapshot {
  readonly diff: string;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly point: Point;
  readonly modes: ReadonlyMap<string, string>;
}
const MiB = 1024 ** 2;
const sha = /^[a-f0-9]{40}$/;
const decode = (bytes: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

// No checkout, archive attributes (export-subst/export-ignore), smudge filters,
// replace refs, hooks, local configuration or credentials from the caller.
export async function materializeReviewSnapshot(
  { repository, baseSha, headSha }: Point,
  options: { token?: string; localRepo?: string } = {},
): Promise<ReviewSnapshot> {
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
      // POSIX sh limits each file to 512 Ki 512-byte blocks. Keep even a small
      // fetch packed so the limit covers the whole incoming pack, not each blob.
      const fetch = args[0] === "fetch";
      const child = execFile(
        fetch ? "/bin/sh" : "git",
        fetch
          ? [
              "-c",
              'ulimit -f 524288 && exec git -c http.followRedirects=false -c fetch.unpackLimit=1 -c gc.auto=0 "$@"',
              "git",
              ...args,
            ]
          : args,
        { cwd, env: { ...env, ...extra }, encoding: "buffer", timeout: 120000, maxBuffer },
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
    const listing = decode(await git(["ls-tree", "-rlz", headSha], 16 * MiB));
    const entries = [];
    let total = 0;
    for (const row of listing.split("\0")) {
      if (!row) continue;
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(row);
      if (!match) throw new Error("Unsupported review tree entry (submodule or unsafe name)");
      const [, , id, size, path] = match;
      if (
        !path ||
        /[\p{Cc}\\]/u.test(path) ||
        path.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p))
      )
        throw new Error("Unsafe review path");
      total += Number(size);
      if (total > 192 * MiB || entries.length >= 100000)
        throw new Error("Review repository exceeds snapshot limit");
      entries.push({ id, size: Number(size), path, mode: match[1] as string });
    }
    const diff = decode(
      await git(
        [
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
    const contents = await git(
      ["cat-file", "--batch"],
      total + entries.length * 80 + 1,
      entries.map((e) => `${e.id}\n`).join(""),
    );
    const files = new Map<string, Buffer>();
    const modes = new Map<string, string>();
    let offset = 0;
    for (const { id, path, mode, size } of entries) {
      const header = `${id} blob ${size}\n`;
      if (contents.toString("ascii", offset, offset + header.length) !== header)
        throw new Error("Invalid review blob");
      offset += header.length;
      files.set(path, contents.subarray(offset, offset + size));
      modes.set(path, mode);
      offset += size + 1;
    }
    if (offset !== contents.length || files.size !== entries.length)
      throw new Error("Invalid review tree");
    return { diff, files, modes, point: { repository, baseSha, headSha } };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
export { buildReviewDataset } from "./harbor.js";
