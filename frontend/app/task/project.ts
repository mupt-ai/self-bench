import type { TaskFiles } from "../../shared/lib/types";

export interface SolutionChange {
  label: "Added" | "Changed" | "Deleted" | "Renamed";
  /** This file's section of the reference solution's patch. */
  patch: string;
}

const DRAFT_PREFIX = "workspace/";

/**
 * Where a task's starting project is read from. A draft carries it as `workspace/`; a compiled
 * task written from a scenario holds it in its snapshot, which the server unpacks. A task from a
 * pull request starts from the whole repository, so it has no project to show.
 */
export function projectKind(files: TaskFiles): "draft" | "compiled" | null {
  if (files.files.some((file) => file.path.startsWith(DRAFT_PREFIX))) return "draft";
  const toml = files.files.find((file) => file.path === "task.toml")?.text;
  return toml && /^source = "scenario"$/m.test(toml) ? "compiled" : null;
}

export function draftProject(files: TaskFiles): TaskFiles {
  return {
    taskId: files.taskId,
    files: files.files
      .filter((file) => file.path.startsWith(DRAFT_PREFIX))
      .map((file) => ({ ...file, path: file.path.slice(DRAFT_PREFIX.length) })),
  };
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A path as a patch header writes it: unusual ones are quoted, their UTF-8 bytes in octal. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  for (const [part, escaped] of path.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/g)) {
    if (escaped === undefined) bytes.push(...new TextEncoder().encode(part));
    else if (escaped.length === 3) bytes.push(Number.parseInt(escaped, 8));
    else bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The files the reference solution's Git patch touches, by their path in the starting project. */
export function solutionChanges(patch = ""): Map<string, SolutionChange> {
  const changes = new Map<string, SolutionChange>();
  for (const section of patch.split(/^(?=diff --git )/m)) {
    if (!section.startsWith("diff --git ")) continue;
    // Only the header: a hunk's lines can look like one.
    const header = section.split("\n@@", 1)[0] ?? section;
    const line = (pattern: RegExp) => {
      const found = pattern.exec(header)?.[1];
      return found === undefined ? undefined : unquote(found);
    };
    const renamed = line(/^rename from (.+)$/m);
    if (renamed) {
      changes.set(renamed, { label: "Renamed", patch: section });
      const to = line(/^rename to (.+)$/m);
      if (to) changes.set(to, { label: "Added", patch: section });
      continue;
    }
    // Git ends a name with spaces with a tab. Binary and empty files have no ---/+++ lines.
    const path = (
      line(/^\+\+\+ ("?b\/.+?)\t?$/m) ??
      line(/^--- ("?a\/.+?)\t?$/m) ??
      line(/^diff --git .+? ("b\/.+"|b\/.+)$/m)
    )?.slice(2);
    if (!path) continue;
    const label = /^new file mode /m.test(header)
      ? "Added"
      : /^deleted file mode /m.test(header)
        ? "Deleted"
        : "Changed";
    changes.set(path, { label, patch: section });
  }
  return changes;
}
