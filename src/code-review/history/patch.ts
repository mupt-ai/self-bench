import { type FileChange, requireEvidence } from "./github.js";

export function source(path: string) {
  return (
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|scala|swift|cs|cpp|cc|c|h|php|lua|sql|exs?|dart|vue|svelte)$/i.test(
      path,
    ) &&
    !/(^|[/. _-])(?:tests?|testing|specs?|fixtures?|snapshots?|generated|vendor|mocks?|__tests__)([/. _-]|$)/i.test(
      path,
    )
  );
}
export function file(files: FileChange[], path: string) {
  const found = files.find((f) => f.filename === path);
  requireEvidence(found, "No change on anchored path");
  return found;
}
interface Row {
  line: number;
  text: string;
}
export interface Edit {
  before: Row[];
  after: Row[];
}
// Preserve contiguous replacement boundaries: a change elsewhere in a hunk is not evidence.
export function edits(change: FileChange) {
  requireEvidence(
    change.patch && ["modified", "added"].includes(change.status),
    "Missing patch or changed identity",
  );
  const result: Edit[] = [];
  let old = 0,
    next = 0,
    edit: Edit | undefined;
  for (const row of change.patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (header) {
      old = Number(header[1]);
      next = Number(header[2]);
      edit = undefined;
    } else if (row.startsWith(" ")) {
      old++;
      next++;
      edit = undefined;
    } else if (/^[+-]/.test(row)) {
      if (!edit) {
        edit = { before: [], after: [] };
        result.push(edit);
      }
      if (row.startsWith("+")) edit.after.push({ line: next++, text: row.slice(1) });
      else edit.before.push({ line: old++, text: row.slice(1) });
    } else requireEvidence(!row || row.startsWith("\\"), "Malformed patch");
  }
  requireEvidence(
    result.flatMap((e) => e.before).length === change.deletions &&
      result.flatMap((e) => e.after).length === change.additions,
    "Truncated patch",
  );
  return result;
}
export function added(change: FileChange) {
  // Git reports moved or reindented lines as additions. If the same line was
  // already present in a removal anywhere in this file, do not claim authorship.
  const blocks = edits(change);
  const removed = new Set(blocks.flatMap((e) => e.before.map((r) => r.text.trim())));
  return blocks.flatMap((e) => e.after).filter((r) => !removed.has(r.text.trim()));
}
export function meaningful(text: string) {
  return (
    /[a-zA-Z_]{2}/.test(text) &&
    text.trim().length >= 6 &&
    !/^\s*\w+\s*:\s+[^()]*,\s*default\b/.test(text) &&
    !/^\s*(?:#|\/\/|\/\*|\*|import\b|from\b)/.test(text)
  );
}
export function replacement(edit: Edit) {
  const before = edit.before.map((r) => r.text).join("\n"),
    after = edit.after.map((r) => r.text).join("\n");
  requireEvidence(
    after &&
      before.length + after.length <= 1800 &&
      before.replace(/\s/g, "") !== after.replace(/\s/g, ""),
    "Missing or cosmetic replacement",
  );
  return { before, after };
}
