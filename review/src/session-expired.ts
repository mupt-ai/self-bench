export const SESSION_EXPIRED = "selfbench:session-expired";

/** Notify the site shell without redirecting standalone bearer-token viewers. */
export function checkSessionExpired(response: Pick<Response, "status">): void {
  if (response.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new Event(SESSION_EXPIRED));
  }
}

/**
 * For the app's own requests: on a 401, sends the page to sign in and throws, so the caller stops
 * and nothing shows the failure. Any other response passes.
 */
export function signInOn401(response: Pick<Response, "status">): void {
  if (response.status !== 401) return;
  window.location.assign("/login");
  throw new Error("Session expired. Please sign in again.");
}
