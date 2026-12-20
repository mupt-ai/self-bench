import { expect, spyOn, test } from "bun:test";
import { PostHog } from "posthog-node";
import { SESSION_COOKIE } from "../src/api/auth/session.js";
import { OAUTH_STATE_COOKIE } from "../src/api/routes/auth.js";
import { closeAnalytics, initAnalytics } from "../src/lib/telemetry/posthog.js";
import {
  type AuthServer,
  cookieValue,
  fakeGitHub,
  startAuthServer,
} from "./support/site-fixture.js";

async function signIn(site: AuthServer, code: string) {
  const start = await site.request("/auth/github");
  const state = cookieValue(start, OAUTH_STATE_COOKIE);
  return site.request(`/auth/github/callback?code=${code}&state=${state}`, {
    headers: { cookie: `${OAUTH_STATE_COOKIE}=${state}` },
  });
}

test("only the creating OAuth callback marks the existing PostHog sign-in event as a signup", async () => {
  const hub = fakeGitHub({ login: "synthetic" });
  const site = await startAuthServer({ fetchImpl: hub.fetch });
  const capture = spyOn(PostHog.prototype, "capture").mockImplementation(() => {});
  try {
    initAnalytics({
      POSTHOG_API_KEY: "test",
      POSTHOG_HOST: "https://posthog.invalid",
      SELFBENCH_ENVIRONMENT: "prod",
    });
    expect(cookieValue(await signIn(site, ""), SESSION_COOKIE)).toBeFalsy();
    expect(capture).not.toHaveBeenCalled();
    const callbacks = await Promise.all([signIn(site, "first"), signIn(site, "second")]);
    for (const response of callbacks) expect(cookieValue(response, SESSION_COOKIE)).toBeTruthy();
    expect(cookieValue(await signIn(site, "returning"), SESSION_COOKIE)).toBeTruthy();
    const events = capture.mock.calls.map(([event]) => event);
    expect(events).toHaveLength(3);
    expect(events.filter((event) => event.properties?.is_signup)).toHaveLength(1);
    expect(events[2]?.properties?.is_signup).toBe(false);
    for (const event of events) {
      expect(event).toEqual({
        distinctId: "github:42",
        event: "user signed in",
        properties: {
          via: "session",
          environment: "prod",
          is_signup: expect.any(Boolean),
          $set: { login: "synthetic" },
        },
      });
    }
    expect(hub.calls.some((call) => call.includes("/user/emails"))).toBe(false);
  } finally {
    await closeAnalytics();
    capture.mockRestore();
    await site.stop();
  }
});
