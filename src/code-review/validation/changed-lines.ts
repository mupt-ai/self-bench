/** Exact per-file changed-line citations; unchanged context and headers do not count. */
export function changedLines(diff: string) {
  const lines = new Map<string, Set<string>>();
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = newPath = undefined;
      inHunk = false;
    } else if (line.startsWith("@@ ")) inHunk = true;
    else if (!inHunk) {
      if (line.startsWith("--- a/")) oldPath = line.slice(6).split("\t")[0];
      if (line.startsWith("+++ b/")) newPath = line.slice(6).split("\t")[0];
      else if (line === "+++ /dev/null") newPath = oldPath;
    } else if (newPath && /^[+-]/.test(line)) {
      const path = lines.get(newPath) ?? new Set<string>();
      path.add(line.slice(1).trim());
      lines.set(newPath, path);
    }
  }
  return ({ path, quote }: { path: string; quote: string }) =>
    lines.get(path)?.has(quote.trim()) === true;
}
