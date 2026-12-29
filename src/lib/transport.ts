/** Node's fetch says only "fetch failed"; its cause's code says what happened. */
export function failureMessage(error: Error): string {
  const { code } = (error.cause ?? {}) as { code?: unknown };
  return error.message === "fetch failed" && typeof code === "string"
    ? `fetch failed (${code})`
    : error.message;
}

/** Transport errors are safe to retry only at an idempotent operation boundary. */
export function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause;
  return [error, cause].some(
    (e) =>
      e instanceof Error &&
      /^(?:fetch failed|network connection lost|socket hang up|(?:502|503|504)\b)|\b(?:ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b/i.test(
        `${e.message} ${"code" in e ? e.code : ""}`,
      ),
  );
}
