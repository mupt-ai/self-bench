import { MAX_ENVIRONMENT_SCRIPT_BYTES } from "./variants.js";

/** A reserved data-only file in variant submissions and their private build contexts. */
export const DOCS_CONTEXT_ARCHIVE = "selfbench-docs.tar.gz";

export const MAX_DOC_FILES = 4096;
export const MAX_DOC_BYTES = 12 * 1024 * 1024;
export const MAX_DOC_FILE_BYTES = 1024 * 1024;
// Allow for tar headers and gzip overhead within the API's bounded upload.
export const MAX_DOC_ARCHIVE_BYTES = 20 * 1024 * 1024;
export const MAX_DOC_ARCHIVE_BASE64 = 4 * Math.ceil(MAX_DOC_ARCHIVE_BYTES / 3);
export const MAX_DOC_PATHS = MAX_DOC_FILES * 242;
export const DOC_LIMITS = "Up to 4,096 files, 1 MB per file and 12 MB total.";
export function selectionLabel(paths: string) {
  const items = docsPaths(paths);
  return items.length > 3 ? `${items.length.toLocaleString()} paths` : items.join(", ");
}

/** Relative paths shared by GitHub's docs snapshot and the runner's Git pathspecs. */
export function docsPaths(input: string): string[] {
  const paths = [
    ...new Set(
      input
        .split(/[,\n]/)
        .map((item) => item.trim().replace(/\/(?:\*\*)?$/, ""))
        .filter(Boolean),
    ),
  ];
  if (
    !paths.length ||
    paths.length > MAX_DOC_FILES ||
    paths.some((path) => path.length > 240 || !safeDocsPath(path))
  )
    throw new Error(
      "Enter up to 4,096 repository-relative files or folders, each up to 240 characters.",
    );
  return paths;
}

export function safeDocsPath(path: string) {
  return path
    .split("/")
    .every(
      (part) => /^[a-zA-Z0-9_.-][a-zA-Z0-9_. -]*$/.test(part) && !/^\.{1,2}$|^\.git$/i.test(part),
    );
}

export interface DocsSnapshot {
  name: string;
  archive: string;
  archiveSha256: string;
  fileCount: number;
}

export function docsScript(archive: string) {
  if (!/^[A-Za-z0-9+/]+=*$/.test(archive)) throw new Error("Invalid documentation archive.");
  return `set -eo pipefail\ncd /app\nprintf '%s' '${archive}' | base64 -d | tar -xzf -\n`;
}

/** For reusing existing small, script-backed environments only. */
export function legacyDocsScript(archive: string) {
  if (archive.length > MAX_ENVIRONMENT_SCRIPT_BYTES) return undefined;
  const script = docsScript(archive);
  return script.length <= MAX_ENVIRONMENT_SCRIPT_BYTES ? script : undefined;
}

/** Rank documentation at any package depth, without selecting anything for the user. */
export function docsPriority(path: string) {
  if (/(^|\/)(docs?|documentation|guides?)\/$/i.test(path)) return 0;
  if (/(^|\/)readme(?:\.(mdx?|rst|txt|adoc))?$/i.test(path)) return 1;
  if (/\.(mdx?|rst|adoc)$/i.test(path)) return 2;
  return 3;
}

/** Match a selected file or parent folder without scanning thousands of selections per row. */
export function coveredPath(path: string, selected: ReadonlySet<string>) {
  if (selected.has(path)) return true;
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
    if (selected.has(path.slice(0, i)) || selected.has(path.slice(0, i + 1))) return true;
  return false;
}
