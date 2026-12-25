/** Settings no other setting beats on both cost (lower) and accuracy (higher). */
export function frontierOf<T extends { id: string; accuracy: number; costPerTaskUsd: number }>(
  settings: readonly T[],
): Set<string> {
  return new Set(
    settings
      .filter(
        (setting) =>
          !settings.some(
            (other) =>
              other.costPerTaskUsd <= setting.costPerTaskUsd &&
              other.accuracy >= setting.accuracy &&
              (other.costPerTaskUsd < setting.costPerTaskUsd || other.accuracy > setting.accuracy),
          ),
      )
      .map((setting) => setting.id),
  );
}
