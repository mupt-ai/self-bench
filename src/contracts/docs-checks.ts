export const MAX_DOC_FILES = 4096;
export const MAX_DOC_BYTES = 12 * 1024 * 1024;
export const MAX_DOC_FILE_BYTES = 1024 * 1024;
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
  fileCount: number;
}

export function docsScript(archive: string) {
  if (!/^[A-Za-z0-9+/]+=*$/.test(archive)) throw new Error("Invalid documentation archive.");
  return `set -eo pipefail\ncd /app\nprintf '%s' '${archive}' | base64 -d | tar -xzf -\n`;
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
