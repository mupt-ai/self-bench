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

/** The files the reference solution's Git patch touches, by their path in the starting project. */
export function solutionChanges(patch = ""): Map<string, SolutionChange> {
  const changes = new Map<string, SolutionChange>();
  for (const section of patch.split(/^(?=diff --git )/m)) {
    if (!section.startsWith("diff --git ")) continue;
    // Only the header: a hunk's lines can look like one.
    const header = section.split("\n@@", 1)[0] ?? section;
    const renamed = /^rename from (.+)$/m.exec(header)?.[1];
    const path =
      renamed ??
      /^\+\+\+ b\/(.+?)\t?$/m.exec(header)?.[1] ??
      /^--- a\/(.+?)\t?$/m.exec(header)?.[1] ??
      // Binary and empty files have no ---/+++ lines.
      /^diff --git a\/.+? b\/(.+)$/m.exec(header)?.[1];
    if (!path) continue;
    const label = renamed
      ? "Renamed"
      : /^new file mode /m.test(header)
        ? "Added"
        : /^deleted file mode /m.test(header)
          ? "Deleted"
          : "Changed";
    changes.set(path, { label, patch: section });
  }
  return changes;
}
