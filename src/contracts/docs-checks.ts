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
    paths.length > 20 ||
    paths.some((path) => path.length > 240 || !safeDocsPath(path))
  )
    throw new Error("Enter up to 20 repository-relative files or folders, separated by commas.");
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
  excerpt?: string;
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
