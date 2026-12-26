import { z } from "zod";
import {
  DOC_LIMITS,
  legacyDocsScript,
  MAX_DOC_BYTES,
  MAX_DOC_FILE_BYTES,
  MAX_DOC_FILES,
  safeDocsPath,
} from "../contracts/docs-checks.js";
import { packDocs } from "../lib/docs-archive.js";
import { sha256 } from "../lib/hash.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const tree = z.object({
  truncated: z.literal(false),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), sha, size: z.number().optional() })),
});

/** A deterministic, data-only archive. Neither file names nor file contents become shell code. */
async function snapshot(label: string, files: Map<string, Buffer>) {
  const bytes = await packDocs(files);
  const archive = bytes.toString("base64");
  // Keep the existing display names so a small snapshot can reuse a legacy script environment.
  const legacy = legacyDocsScript(archive);
  const archiveSha256 = sha256(bytes);
  return {
    name: `${label} ${(legacy ? sha256(legacy) : archiveSha256).slice(0, 10)}`,
    archive,
    archiveSha256,
    fileCount: files.size,
  };
}

type Read = (path: string) => Promise<unknown>;
async function listTree(read: Read, ref: string) {
  const parsed = tree.safeParse(await read(`git/trees/${encodeURIComponent(ref)}?recursive=1`));
  if (!parsed.success) throw new Error("GitHub did not return a complete repository tree.");
  return parsed.data.tree;
}
async function comparisonRefs(read: Read, pr: number) {
  const side = z.object({ sha });
  const { base, head } = z.object({ base: side, head: side }).parse(await read(`pulls/${pr}`));
  const { merge_base_commit } = z
    .object({ merge_base_commit: side })
    .parse(await read(`compare/${base.sha}...${head.sha}?per_page=1`));
  return [merge_base_commit.sha, head.sha] as const;
}

/** Browse metadata only. A folder selects its entire subtree, including non-doc files. */
export async function docsChoices(read: Read, branch: string, pr?: number) {
  const refs = pr ? await comparisonRefs(read, pr) : [branch];
  const choices = new Set<string>();
  const invalid = new Set<string>();
  for (const ref of refs) {
    const folders = new Map<string, { count: number; bytes: number }>();
    for (const { path, mode, size } of await listTree(read, ref)) {
      if (mode === "040000") continue;
      const valid =
        safeDocsPath(path) &&
        /^100(644|755)$/.test(mode) &&
        size !== undefined &&
        size <= MAX_DOC_FILE_BYTES;
      if (!valid) invalid.add(path);
      else if (path.length <= 240 && path === path.trim()) choices.add(path);
      for (let i = path.indexOf("/"); i >= 0 && i <= 240; i = path.indexOf("/", i + 1)) {
        const folder = path.slice(0, i);
        if (folder !== folder.trim()) continue;
        const total = folders.get(folder) ?? { count: 0, bytes: 0 };
        total.count++;
        total.bytes += size ?? 0;
        folders.set(folder, total);
        if (!valid || total.count > MAX_DOC_FILES || total.bytes > MAX_DOC_BYTES)
          invalid.add(folder);
        else choices.add(`${folder}/`);
      }
    }
  }
  // If a file became a directory, show only the folder to make the broader scope explicit.
  return [...choices].filter(
    (path) => !invalid.has(path.replace(/\/$/, "")) && !choices.has(`${path}/`),
  );
}

/** Load complete snapshots, not just the diff: a consumer workspace has no source checkout. */
export async function docsSnapshots(
  read: (path: string) => Promise<unknown>,
  branch: string,
  paths: string[],
  pr?: number,
) {
  const cache = new Map<string, Promise<Buffer>>();
  const selected = new Set(paths);
  const matched = new Set<string>();
  async function files(ref: string) {
    const entries = (await listTree(read, ref)).filter((entry) => {
      if (entry.mode === "040000") return false;
      let included = false;
      for (let i = entry.path.length; i > 0; i = entry.path.lastIndexOf("/", i - 1)) {
        const part = entry.path.slice(0, i);
        if (selected.has(part)) {
          matched.add(part);
          included = true;
        }
      }
      return included;
    });
    if (
      entries.length > MAX_DOC_FILES ||
      entries.some((e) => (e.size ?? 0) > MAX_DOC_FILE_BYTES) ||
      entries.reduce((sum, f) => sum + (f.size ?? 0), 0) > MAX_DOC_BYTES
    )
      throw new Error(DOC_LIMITS);
    for (const entry of entries)
      if (
        !safeDocsPath(entry.path) ||
        !/^100(644|755)$/.test(entry.mode) ||
        entry.size === undefined ||
        entry.size < 0 ||
        entry.path.length > 1024
      )
        throw new Error(`Unsupported documentation path: ${entry.path}`);
    async function load(id: string) {
      const blob = z
        .object({ encoding: z.literal("base64"), content: z.string().max(2 * MAX_DOC_FILE_BYTES) })
        .parse(await read(`git/blobs/${id}`));
      return Buffer.from(blob.content, "base64");
    }
    const result = new Map<string, Buffer>();
    // Bound parallel requests, coalesce duplicate blobs and preserve tree order.
    for (let at = 0; at < entries.length; at += 8) {
      const batch = await Promise.all(
        entries.slice(at, at + 8).map(async (entry) => {
          const pending = cache.get(entry.sha) ?? load(entry.sha);
          cache.set(entry.sha, pending);
          const bytes = await pending;
          if (bytes.length !== entry.size)
            throw new Error("GitHub returned incomplete file content.");
          return [entry.path, bytes] as const;
        }),
      );
      for (const [path, bytes] of batch) result.set(path, bytes);
    }
    return result;
  }
  function requireSelection() {
    const missing = paths.find((path) => !matched.has(path));
    if (missing) throw new Error(`No files match ${missing}. Check the selected paths.`);
  }
  if (!pr) {
    const current = await files(branch);
    if (!current.size) throw new Error("No files match the documentation paths.");
    requireSelection();
    return [await snapshot("With Docs", current)];
  }
  const [baseRef, headRef] = await comparisonRefs(read, pr);
  const before = await snapshot(`PR ${pr} Before`, await files(baseRef));
  const after = await snapshot(`PR ${pr} After`, await files(headRef));
  requireSelection();
  if (before.archive === after.archive)
    throw new Error("This PR does not change the selected docs.");
  return [before, after];
}
