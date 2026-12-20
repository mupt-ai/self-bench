import { afterEach, describe, expect, test } from "bun:test";
import { loadAuthConfig } from "../src/api/auth/config.js";
import { SESSION_COOKIE } from "../src/api/auth/session.js";
import { notifySignup } from "../src/api/auth/signup-slack.js";
import { OAUTH_STATE_COOKIE } from "../src/api/routes/auth.js";
import { redactSecrets } from "../src/lib/redact.js";
import { authorizeUrl } from "../src/third_party/github/oauth.js";
import {
  type AuthServer,
  cookieValue,
  fakeGitHub,
  startAuthServer,
  testAuthConfig,
} from "./support/site-fixture.js";

let server: AuthServer | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function signIn(site: AuthServer) {
  const start = await site.request("/auth/github");
  const state = cookieValue(start, OAUTH_STATE_COOKIE);
  return site.request(`/auth/github/callback?code=synthetic&state=${state}`, {
    headers: { cookie: `${OAUTH_STATE_COOKIE}=${state}` },
  });
}

describe("hosted signup alerts", () => {
  const webhook = "https://hooks.slack.com/services/TEST/ONLY/fake";
  const config = {
    ...testAuthConfig,
    publicUrl: "https://app.selfbench.dev",
    signupSlackWebhook: webhook,
  };

  test("only a valid hosted opt-in adds the GitHub email scope", () => {
    const env = {
      GITHUB_OAUTH_CLIENT_ID: "id",
      GITHUB_OAUTH_CLIENT_SECRET: "secret",
      SELFBENCH_SESSION_SECRET: "x".repeat(32),
      SELFBENCH_DATABASE_URL: "postgres://unused",
      SELFBENCH_PUBLIC_URL: config.publicUrl,
    };
    expect(loadAuthConfig(env)?.signupSlackWebhook).toBeUndefined();
    expect(
      loadAuthConfig({ ...env, SIGNUP_SLACK_WEBHOOK_URL: `${webhook}?redirect=x` })
        ?.signupSlackWebhook,
    ).toBeUndefined();
    expect(
      loadAuthConfig({
        ...env,
        SELFBENCH_PUBLIC_URL: "https://preview.example",
        SIGNUP_SLACK_WEBHOOK_URL: webhook,
      })?.signupSlackWebhook,
    ).toBeUndefined();
    const hosted = loadAuthConfig({ ...env, SIGNUP_SLACK_WEBHOOK_URL: webhook });
    if (!hosted) throw new Error("missing config");
    expect(hosted.signupSlackWebhook).toBe(webhook);
    expect(new URL(authorizeUrl(hosted, "s")).searchParams.get("scope")).toContain("user:email");
  });

  test("concurrent callbacks and another login issue sessions without waiting for the one Slack post", async () => {
    const hub = fakeGitHub();
    const posts: RequestInit[] = [];
    const pending = Promise.withResolvers<Response>();
    const lookups: RequestInit[] = [];
    const fetchImpl = (async (url, init) => {
      if (url === `${config.githubApiUrl}/user/emails?per_page=100`) {
        lookups.push(init ?? {});
        return Response.json([
          { primary: false, verified: true, email: "other@example.com" },
          { primary: true, verified: true, email: "user@example.com" },
        ]);
      }
      if (url === webhook) {
        posts.push(init ?? {});
        return pending.promise;
      }
      return hub.fetch(url, init);
    }) as typeof fetch;
    const site = await startAuthServer({ config, fetchImpl });
    server = site;
    const responses = await Promise.all([signIn(site), signIn(site)]);
    responses.push(await signIn(site));
    for (const response of responses) expect(cookieValue(response, SESSION_COOKIE)).toBeTruthy();
    expect(lookups).toHaveLength(1);
    expect(new Headers(lookups[0]?.headers).get("authorization")).toBe("Bearer gho_test_token");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
    });
    expect(new Headers(posts[0]?.headers).has("authorization")).toBe(false);
    expect(JSON.parse(String(posts[0]?.body))).toEqual({
      text: "BANG! user@example.com signed up on Self-Bench",
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    pending.reject(new Error("synthetic webhook failure"));
    expect(cookieValue(await signIn(site), SESSION_COOKIE)).toBeTruthy();
    expect(posts).toHaveLength(1);
  });

  test("ignores unverified and injected addresses and escapes Slack text", async () => {
    const messages: string[] = [];
    const addresses = [
      { primary: true, verified: false, email: "unverified@example.com" },
      { primary: true, verified: true, email: "<!channel>@example.com" },
      { primary: true, verified: true, email: "a@example.com\n@here" },
    ];
    const fetchImpl = (async (url, init) => {
      if (url !== webhook) return Response.json(addresses);
      messages.push(JSON.parse(String(init?.body)).text);
      return new Response("", { status: 503 });
    }) as typeof fetch;
    await notifySignup(config, "fake", fetchImpl);
    expect(messages).toEqual([]);
    addresses.push({ primary: true, verified: true, email: "a&b@example.com" });
    await notifySignup(config, "fake", fetchImpl);
    expect(messages).toEqual(["BANG! a&amp;b@example.com signed up on Self-Bench"]);
    expect(redactSecrets(webhook)).toBe("[REDACTED WEBHOOK]");
  });

  test("refused sign-ins never look up an email", async () => {
    const hub = fakeGitHub({ orgs: [] });
    server = await startAuthServer({
      config: { ...config, allowedOrgs: ["team"] },
      fetchImpl: hub.fetch,
    });
    expect(cookieValue(await signIn(server), SESSION_COOKIE)).toBeFalsy();
    expect(hub.calls.some((call) => call.includes("/user/emails") || call.includes(webhook))).toBe(
      false,
    );
  });

  test("no backfill for an existing user", async () => {
    const hub = fakeGitHub();
    const site = await startAuthServer({ config, fetchImpl: hub.fetch });
    server = site;
    await site.users.upsert({
      githubId: 42,
      login: "existing",
      token: "test",
      scopes: "",
      orgs: [],
    });
    expect(cookieValue(await signIn(site), SESSION_COOKIE)).toBeTruthy();
    expect(hub.calls.some((call) => call.includes("/user/emails") || call.includes(webhook))).toBe(
      false,
    );
  });
});
