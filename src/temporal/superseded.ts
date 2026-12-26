/** How long the API has to answer before the check is skipped. */
const TIMEOUT_MS = 10_000;

/**
 * Whether a newer release has replaced this worker's, going by the commit the API reports at
 * `/healthz`. True once the API, having reported this worker's own commit, twice in a row reports
 * another. A worker that starts before the API is updated has not seen its own commit yet, so it
 * is not mistaken for an old one. An unreachable API, or one that names no commit, says nothing.
 */
export function supersededCheck(
  own: string,
  apiUrl: string,
  fetchFn: typeof fetch = fetch,
): () => Promise<boolean> {
  let current = false;
  let others = 0;
  return async () => {
    let commit: unknown;
    try {
      const response = await fetchFn(new URL("/healthz", apiUrl), {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) ({ commit } = (await response.json()) as { commit?: unknown });
    } catch {
      return false;
    }
    if (typeof commit !== "string") return false;
    if (commit === own) {
      current = true;
      others = 0;
    } else if (current) others += 1;
    return others >= 2;
  };
}
