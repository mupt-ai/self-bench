import { expandBundle } from "./bundle.js";
import type { ArtifactStore } from "./index.js";
import type { TaskFiles } from "./task-files.js";

type Store = Pick<ArtifactStore, "stat" | "openReadByKey" | "getByKey" | "put">;

/**
 * The text of the task.toml in the bundle at `bundleKey`. Finding it can mean streaming hundreds
 * of MB, and a stored bundle never changes, so the first read keeps a copy under a key of its own.
 */
export async function readTaskToml(store: Store, bundleKey: string): Promise<string | undefined> {
  const kept = `task-toml/${bundleKey}.toml`;
  const bytes = await store.getByKey(kept);
  if (bytes) return Buffer.from(bytes).toString("utf8");
  const { files } = await expandBundle(store, bundleKey);
  const text = files.find((file) => file.path === "task.toml")?.text;
  if (text !== undefined) await store.put(kept, Buffer.from(text), "text/plain; charset=utf-8");
  return text;
}

/** `files` with their task.toml's text replaced by what `edit` makes of it. */
export function editTaskToml(files: TaskFiles, edit: (text: string) => string): TaskFiles {
  return {
    ...files,
    files: files.files.map((file) => {
      if (file.path !== "task.toml" || file.text === undefined) return file;
      const text = edit(file.text);
      return { ...file, text, sizeBytes: Buffer.byteLength(text) };
    }),
  };
}
