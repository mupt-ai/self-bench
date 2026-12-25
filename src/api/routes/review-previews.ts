import type { reviewTaskFiles } from "../../code-review/snapshot/harbor.js";

type Preview = ReturnType<typeof reviewTaskFiles>;
const pending = new Map<number, Map<string, Preview>>();

/** Share a repeated open, and serialize distinct snapshots to bound memory per workspace. */
export function queueReviewPreview(
  tenant: number,
  key: string,
  load: () => Preview,
): Preview | undefined {
  const queue = pending.get(tenant) ?? new Map<string, Preview>();
  const existing = queue.get(key);
  if (existing) return existing;
  if (queue.size >= 8) return undefined;
  const tail = [...queue.values()].at(-1);
  const result = (tail ? tail.then(load, load) : Promise.resolve().then(load)).finally(() => {
    queue.delete(key);
    if (!queue.size) pending.delete(tenant);
  });
  queue.set(key, result);
  pending.set(tenant, queue);
  return result;
}
