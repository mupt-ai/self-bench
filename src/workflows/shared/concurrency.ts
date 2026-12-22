/** Runs every item at once and waits for all of them before reporting the first failure. */
export async function runAllSettled<T>(
  items: readonly T[],
  run: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(items.map(run));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

/**
 * Runs items across at most `concurrency` deterministic lanes, waits for every active lane to
 * settle, and propagates the first failure if any lane rejected.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  run: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await run(items[index] as T, index);
    }
  };
  const lanes = Math.min(items.length, Math.max(1, concurrency));
  const results = await Promise.allSettled(Array.from({ length: lanes }, lane));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

export interface BackfillOptions {
  readonly concurrency?: number;
  readonly dryRun?: boolean;
}

export interface BackfillResult {
  readonly rows: number[];
  readonly outcomes: Record<number, string>;
}

/** Runs `step` on each row with bounded concurrency; a step that throws reports its error string. */
export async function runBackfill(
  rows: number[],
  options: BackfillOptions,
  step: (row: number) => Promise<string>,
): Promise<BackfillResult> {
  const outcomes: Record<number, string> = {};
  if (options.dryRun) return { rows, outcomes };
  await runWithConcurrency(rows, options.concurrency ?? 4, async (row) => {
    outcomes[row] = await step(row).catch(
      (error) => `error: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return { rows, outcomes };
}
