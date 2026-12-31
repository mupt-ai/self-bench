import { requestJson } from "../../shared/api/client";
import type { TaskFiles } from "../../shared/lib/types";

const MAX_CACHED = 8;
/** A task's files by address, oldest first. A case is content-addressed, so its files never change. */
const loaded = new Map<string, Promise<TaskFiles>>();

/**
 * A Code Review task's files: its diff, rubric and provenance. Kept once read, so the next task in
 * a queue can be loaded ahead of the reviewer and coming back to one is instant.
 */
export function reviewTaskFiles(base: string, caseId: string): Promise<TaskFiles> {
  const url = `${base}/${caseId}/files`;
  const found = loaded.get(url);
  if (found) {
    loaded.delete(url);
    loaded.set(url, found);
    return found;
  }
  const loading = requestJson<TaskFiles>(url).catch((error: unknown) => {
    loaded.delete(url);
    throw error;
  });
  loaded.set(url, loading);
  for (const oldest of loaded.keys()) {
    if (loaded.size <= MAX_CACHED) break;
    loaded.delete(oldest);
  }
  return loading;
}
