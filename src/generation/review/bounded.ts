/**
 * Maps `items` with at most `limit` calls in flight, keeping input order in the result. A slow
 * item holds one slot, not the whole batch, so the rest keep moving. Workflow-safe: it uses only
 * promises, so Temporal replays it the same way every time.
 */
export async function boundedMap<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Concurrency must be at least 1");
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
