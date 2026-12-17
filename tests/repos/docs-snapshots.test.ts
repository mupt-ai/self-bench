import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { docsChoices, docsSnapshots } from "../../src/api/docs-snapshots.js";
import { docsPaths, docsScript } from "../../src/contracts/docs-checks.js";

const base = "a".repeat(40);
const head = "b".repeat(40);
const ancestor = "c".repeat(40);
const shared = "d".repeat(40);
const entry = (path: string, sha: string) => ({ path, sha, mode: "100644", size: 40 });
function github(changed: boolean) {
  const reads: string[] = [];
  const read = async (path: string) => {
    reads.push(path);
    if (path === "pulls/17") return { base: { sha: base }, head: { sha: head } };
    if (path === `compare/${base}...${head}?per_page=1`)
      return { merge_base_commit: { sha: ancestor } };
    if (path.startsWith("git/blobs/"))
      return { encoding: "base64", content: Buffer.from(path.slice(10)).toString("base64") };
    if (path.startsWith("git/trees/"))
      return {
        truncated: false,
        tree: [
          entry("docs/common.md", shared),
          entry("docs/use.md", changed && path.includes(head) ? head : ancestor),
          entry("docs-other/source.ts", base),
        ],
      };
    throw new Error(path);
  };
  return { reads, read };
}

test("PR snapshots keep unchanged docs, compare against the merge base and never fetch source", async () => {
  const { read, reads } = github(true);
  const snapshots = await docsSnapshots(read, "main", docsPaths("docs/**, docs"), 17);
  expect(reads).toContain(`git/trees/${ancestor}?recursive=1`);
  expect(reads.filter((path) => path === `git/blobs/${shared}`)).toHaveLength(1);
  expect(reads).not.toContain(`git/blobs/${base}`);
  const contents = snapshots.map((s) => gunzipSync(Buffer.from(s.archive, "base64")).toString());
  expect(contents[0]).toContain(ancestor);
  expect(contents[1]).toContain(head);
  for (const text of contents) expect(text).toContain(shared);
});

test("a manual snapshot is stable; unchanged PRs and missing docs do not start checks", async () => {
  const { read } = github(false);
  const current = () => docsSnapshots(read, "main", ["docs"]);
  expect(await current()).toEqual(await current());
  await expect(docsSnapshots(read, "main", ["docs"], 17)).rejects.toThrow("does not change");
  await expect(docsSnapshots(read, "main", ["missing"])).rejects.toThrow("No files");
});

test("reject traversal, shell input, symlinks, incomplete trees and oversized docs", async () => {
  for (const path of ["../source", "docs/.git/config", "/etc", ":(glob)**", "./", "docs/*"])
    expect(() => docsPaths(path)).toThrow();
  expect(() => docsScript("' ; echo bad")).toThrow();
  const file = entry("docs/file", head);
  const load = (tree: unknown[], truncated = false) =>
    docsSnapshots(async () => ({ tree, truncated }), "main", ["docs"]);
  await expect(load([{ ...file, mode: "120000" }])).rejects.toThrow("Unsupported");
  await expect(load([], true)).rejects.toThrow("complete");
  await expect(load([{ ...file, size: 1024 * 1024 + 1 }])).rejects.toThrow("1 MB");
});

test("documentation picker combines both PR trees without downloading any blobs", async () => {
  const { read, reads } = github(true);
  const options = await docsChoices(
    async (path) => {
      if (!path.startsWith("git/trees")) return read(path);
      reads.push(path);
      return {
        truncated: false,
        tree: [
          entry("readme.MD", shared),
          entry(path.includes(head) ? "docs/new.md" : "docs/old.md", head),
        ],
      };
    },
    "main",
    17,
  );
  expect(options.sort()).toEqual(["docs/", "docs/new.md", "docs/old.md", "readme.MD"]);
  expect(reads).toEqual([
    "pulls/17",
    `compare/${base}...${head}?per_page=1`,
    `git/trees/${ancestor}?recursive=1`,
    `git/trees/${head}?recursive=1`,
  ]);
});
test("picker excludes unsupported files and folders that cannot form snapshots", async () => {
  const tree = [
    entry("README.md", head),
    entry("docs/guide/a.md", head),
    { ...entry("docs/link", head), mode: "120000" },
    entry("bad,path", head),
    { ...entry("bin/major", head), size: 1024 * 1024 + 1 },
    ...Array.from({ length: 65 }, (_, i) => entry(`big/file${i}`, head)),
  ];
  const options = await docsChoices(async () => ({ tree, truncated: false }), "main");
  expect(options.filter((s) => !s.startsWith("big/file"))).toEqual([
    "README.md",
    "docs/guide/a.md",
    "docs/guide/",
    "big/",
  ]);
  await expect(docsChoices(async () => ({ tree, truncated: true }), "main")).rejects.toThrow(
    "complete",
  );
});

test("the Node CLI and Bun API produce one reusable environment for the same docs", async () => {
  const replies = {
    "git/trees/main?recursive=1": {
      truncated: false,
      tree: [entry("packages/sdk/docs/use.md", shared)],
    },
    [`git/blobs/${shared}`]: {
      encoding: "base64",
      content: Buffer.from(shared).toString("base64"),
    },
  };
  const api = await docsSnapshots(async (path) => replies[path], "main", ["packages/sdk/docs"]);
  const cli = execFileSync(
    "node",
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    import { docsSnapshots } from "./src/api/docs-snapshots.ts";
    import { readFileSync } from "node:fs";
    const replies = JSON.parse(readFileSync(0, "utf8"));
    const docs = await docsSnapshots(async path => replies[path], "main", ["packages/sdk/docs"]);
    process.stdout.write(JSON.stringify(docs));
  `,
    ],
    { input: JSON.stringify(replies), encoding: "utf8" },
  );
  expect(JSON.parse(cli)).toEqual(api);
});
