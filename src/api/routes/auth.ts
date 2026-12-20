import type { IncomingMessage, ServerResponse } from "node:http";
import { canRelease } from "../../contracts/config/release.js";
import { ApiKeyError, type ApiKeyStore, presentedApiKey } from "../../db/api-keys.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import type { Org, User, UserStore } from "../../db/users.js";
import { constantTimeEqual, randomToken } from "../../lib/crypto.js";
import { track } from "../../lib/telemetry/posthog.js";
import {
  authorizeUrl,
  exchangeCode,
  fetchOrgMemberships,
  fetchProfile,
  GitHubIdentityError,
  GitHubOAuthError,
  validateGitHubIdentity,
} from "../../third_party/github/oauth.js";
import { createOrgGate, OrgAccessError } from "../auth/allowed-orgs.js";
import { createCliLogin } from "../auth/cli-login.js";
import type { AuthConfig } from "../auth/config.js";
import { clearCookie, parseCookies, sendRedirect, setCookie } from "../auth/cookies.js";
import { createSessionSigner, SESSION_COOKIE, SESSION_TTL_SECONDS } from "../auth/session.js";
import { notifySignup } from "../auth/signup-slack.js";
import { bearerMatches, requireTrustedMutation, sendJson } from "../http.js";

export const OAUTH_STATE_COOKIE = "selfbench_oauth_state";
/** Where a sign-in started from a page that needs one returns: only the CLI's approval page. */
const OAUTH_NEXT_COOKIE = "selfbench_oauth_next";
const STATE_TTL_SECONDS = 10 * 60;
/**
 * How long a passed identity check is trusted. Pages poll the API every few seconds, and asking
 * GitHub on every request exhausts the user's token quota, which GitHub then answers with 403.
 */
const IDENTITY_TTL_MS = 60 * 1000;

/** Why a sign-in attempt bounced back to /login; the page renders one line per code. */
type LoginError = "state" | "denied" | "github" | "organization";

export interface SiteAuthOptions {
  readonly config: AuthConfig;
  readonly users: UserStore;
  /** When present, `Authorization: Bearer sbk_…` and `X-API-Key` resolve to their owner. */
  readonly apiKeys?: ApiKeyStore;
  /** Shared record store so single-use CLI login codes cannot replay across replicas. */
  readonly records?: EncryptedRecordStore;
  /** Whether the app shows the managed offering's Billing page; reported on /api/me. */
  readonly managedOffering?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
}

export interface SiteAuth {
  /** Answers /auth/* and /api/me. True when the response has been sent. */
  handle(request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean>;
  /**
   * Resolves the caller: an API key first, else the session cookie (validated against GitHub).
   * A matching CLI bearer is authorized separately. Throws ApiKeyError for an unknown key.
   */
  authenticate(request: IncomingMessage, apiToken?: string): Promise<User | undefined>;
}

export function createSiteAuth(options: SiteAuthOptions): SiteAuth {
  const { config, users } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const signer = createSessionSigner(config.sessionSecret, { now });
  const secure = config.publicUrl.startsWith("https://");
  const gate = createOrgGate({
    githubApiUrl: config.githubApiUrl,
    allowedOrgs: config.allowedOrgs,
    fetchImpl,
    now,
  });
  // One check per user and token, shared by concurrent requests; failures are never kept.
  const identities = new Map<number, { token: string; at: number; check: Promise<void> }>();
  const validateIdentity = (githubId: number, token: string): Promise<void> => {
    const cached = identities.get(githubId);
    if (cached && cached.token === token && now().getTime() - cached.at < IDENTITY_TTL_MS)
      return cached.check;
    const check = validateGitHubIdentity(config, token, githubId, fetchImpl);
    const entry = { token, at: now().getTime(), check };
    identities.set(githubId, entry);
    check.catch(() => {
      if (identities.get(githubId) === entry) identities.delete(githubId);
    });
    return check;
  };

  const authenticate = async (
    request: IncomingMessage,
    apiToken?: string,
  ): Promise<User | undefined> => {
    if (apiToken && bearerMatches(request, apiToken)) return undefined;
    const secret = presentedApiKey(request.headers);
    if (secret !== undefined) {
      const owner = await options.apiKeys?.authenticate(secret);
      if (!owner) throw new ApiKeyError();
      return owner;
    }
    const claims = signer.verify(parseCookies(request)[SESSION_COOKIE]);
    if (!claims) return undefined;
    const token = await users.gitHubToken(claims.githubId);
    if (!token) throw new GitHubIdentityError(401);
    await validateIdentity(claims.githubId, token);
    if (!(await gate.permits(claims.githubId, token))) throw new OrgAccessError();
    return users.findByGitHubId(claims.githubId);
  };

  const startSignIn = (response: ServerResponse, next: string | null): void => {
    const state = randomToken();
    if (next?.startsWith("/auth/cli?"))
      setCookie(response, OAUTH_NEXT_COOKIE, next, {
        maxAgeSeconds: STATE_TTL_SECONDS,
        secure,
        path: "/auth",
      });
    setCookie(response, OAUTH_STATE_COOKIE, state, {
      maxAgeSeconds: STATE_TTL_SECONDS,
      secure,
      path: "/auth",
    });
    sendRedirect(response, authorizeUrl(config, state));
  };

  const finishSignIn = async (
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
  ): Promise<void> => {
    const cookies = parseCookies(request);
    const expected = cookies[OAUTH_STATE_COOKIE];
    const next = cookies[OAUTH_NEXT_COOKIE]?.startsWith("/auth/cli?")
      ? cookies[OAUTH_NEXT_COOKIE]
      : "/";
    clearCookie(response, OAUTH_NEXT_COOKIE, { secure, path: "/auth" });
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    clearCookie(response, OAUTH_STATE_COOKIE, { secure, path: "/auth" });
    if (!expected || !state || !constantTimeEqual(expected, state)) {
      sendRedirect(response, loginPath("state"));
      return;
    }
    if (!code) {
      sendRedirect(response, loginPath("denied"));
      return;
    }
    let signedIn: { user: User; signupToken?: string } | { error: LoginError };
    try {
      const { token, scopes } = await exchangeCode(config, code, fetchImpl);
      const profile = await fetchProfile(config, token, fetchImpl);
      const orgs = await fetchOrgMemberships(config, token, fetchImpl);
      if (!gate.admits(profile.githubId, orgs)) {
        console.warn(`Sign-in refused for ${profile.login}: no allowed organization membership`);
        signedIn = { error: "organization" };
      } else {
        const { user, created } = await users.signIn({ ...profile, token, scopes, orgs });
        signedIn = created ? { user, signupToken: token } : { user };
      }
    } catch (error) {
      if (!(error instanceof GitHubOAuthError)) throw error;
      console.error(`GitHub sign-in failed: ${error.message}`);
      signedIn = { error: "github" };
    }
    if ("error" in signedIn) {
      sendRedirect(response, loginPath(signedIn.error));
      return;
    }
    track(signedIn.user, "user signed in");
    setCookie(response, SESSION_COOKIE, signer.issue(signedIn.user.githubId), {
      maxAgeSeconds: SESSION_TTL_SECONDS,
      secure,
    });
    sendRedirect(response, next);
    if (signedIn.signupToken) void notifySignup(config, signedIn.signupToken, fetchImpl);
  };

  const cliLogin = createCliLogin({
    config,
    users,
    ...(options.apiKeys ? { apiKeys: options.apiKeys } : {}),
    ...(options.records ? { records: options.records } : {}),
    now,
    // Only a browser session approves a CLI; an API key can't mint another key.
    sessionUser: async (request) => {
      if (presentedApiKey(request.headers) !== undefined) return undefined;
      return await authenticate(request);
    },
  });

  return {
    authenticate,
    async handle(request, url, response) {
      const method = request.method ?? "GET";
      if (method === "GET" && url.pathname === "/auth/github") {
        startSignIn(response, url.searchParams.get("next"));
        return true;
      }
      if (method === "GET" && url.pathname === "/auth/github/callback") {
        await finishSignIn(request, url, response);
        return true;
      }
      if (await cliLogin.handle(request, url, response)) return true;
      if (method === "POST" && url.pathname === "/auth/logout") {
        response.setHeader("cache-control", "no-store");
        if (!requireTrustedMutation(request, response, config.publicUrl, {})) return true;
        clearCookie(response, SESSION_COOKIE, { secure });
        sendJson(response, 200, { ok: true });
        return true;
      }
      if (method === "GET" && url.pathname === "/api/me") {
        response.setHeader("cache-control", "no-store");
        const user = await authenticate(request);
        if (!user) {
          sendJson(response, 401, { error: "sign in required" });
          return true;
        }
        const orgs = await users.orgsFor(user.id);
        sendJson(response, 200, {
          user: publicUser(user),
          orgs: orgs.map(publicOrg),
          auth: user.apiKey ? "api-key" : "session",
          managedOffering: options.managedOffering === true,
          githubUrl: config.githubUrl,
          ...(user.apiKey ? { apiKey: { name: user.apiKey.name, scope: user.apiKey.scope } } : {}),
        });
        return true;
      }
      return false;
    },
  };
}

/** The browser-facing shape of a user: display fields only. */
function publicUser(user: User): {
  githubId: number;
  login: string;
  name?: string;
  avatarUrl?: string;
} {
  return {
    githubId: user.githubId,
    login: user.login,
    ...(user.name ? { name: user.name } : {}),
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
  };
}

/** The browser-facing shape of a tenant. */
function publicOrg(org: Org): {
  login: string;
  kind: "org" | "user";
  role: "admin" | "member";
  name?: string;
  avatarUrl?: string;
  canRelease: boolean;
} {
  return {
    login: org.login,
    kind: org.kind,
    role: org.role,
    canRelease: canRelease(org),
    ...(org.name ? { name: org.name } : {}),
    ...(org.avatarUrl ? { avatarUrl: org.avatarUrl } : {}),
  };
}

function loginPath(error: LoginError): string {
  return `/login?error=${error}`;
}

export function sendIdentityError(
  response: ServerResponse,
  error: unknown,
  publicUrl: string,
): boolean {
  if (error instanceof ApiKeyError) {
    response.setHeader("cache-control", "no-store");
    sendJson(response, error.status, { error: error.message, code: "invalid_api_key" });
    return true;
  }
  if (error instanceof OrgAccessError) {
    clearCookie(response, SESSION_COOKIE, { secure: publicUrl.startsWith("https://") });
    response.setHeader("cache-control", "no-store");
    sendJson(response, 403, { error: error.message, code: "organization_required" });
    return true;
  }
  if (!(error instanceof GitHubIdentityError)) return false;
  if (error.status === 401)
    clearCookie(response, SESSION_COOKIE, { secure: publicUrl.startsWith("https://") });
  response.setHeader("cache-control", "no-store");
  sendJson(response, error.status, {
    error: error.message,
    code: error.status === 401 ? "session_expired" : "github_identity_unavailable",
  });
  return true;
}
