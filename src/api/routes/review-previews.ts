const pending = new Map<number, Map<string, Promise<string>>>();

/** Share a repeated open, and fetch a workspace's diffs one at a time, at most eight waiting. */
export function queueReviewDiff(
  tenant: number,
  key: string,
  load: () => Promise<string>,
): Promise<string> | undefined {
  const queue = pending.get(tenant) ?? new Map<string, Promise<string>>();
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
