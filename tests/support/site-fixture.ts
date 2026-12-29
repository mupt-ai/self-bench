import { createServer, type Server } from "node:http";
import type { AuthConfig } from "../../src/api/auth/config.js";
import { sendExpiredSession } from "../../src/api/auth/session-expired.js";
import { requireTrustedMutation, sendApiError } from "../../src/api/http.js";
import { createApiKeyRoutes } from "../../src/api/routes/api-keys.js";
import { createSiteAuth, sendIdentityError } from "../../src/api/routes/auth.js";
import { createGitHubRepoRoutes } from "../../src/api/routes/github-repos.js";
import { createPullRequestRoutes } from "../../src/api/routes/pull-requests.js";
import { createConnectedRepoRoutes } from "../../src/api/routes/repos.js";
import { createRepoRunArtifactRoutes } from "../../src/api/routes/run-artifacts.js";
import { createTaskRoutes } from "../../src/api/routes/tasks.js";
import type { ArtifactStore } from "../../src/artifacts/index.js";
import { loadConfig } from "../../src/contracts/config/index.js";
import { type ApiKeyStore, apiKeyDenies, createApiKeyStore } from "../../src/db/api-keys.js";
import type { Database } from "../../src/db/client.js";
import { createRepoStore } from "../../src/db/repos.js";
import { createRunStore } from "../../src/db/runs.js";
import { createTaskStore } from "../../src/db/tasks.js";
import { createUserStore, type UserStore } from "../../src/db/users.js";
import type { WorkflowStarter } from "../../src/generation/tasks/start.js";
import type { TaskWorkflows } from "../../src/generation/tasks/workflow-client.js";

import { testDatabase } from "./test-database.js";

export { type TestDatabase, testDatabase } from "./test-database.js";

export const testAuthConfig: AuthConfig = {
  clientId: "client-id",
  clientSecret: "client-secret",
  sessionSecret: "test-session-secret-that-is-long-enough-0123456789",
  publicUrl: "http://127.0.0.1:0",
  databaseUrl: "postgres://unused",
  githubUrl: "https://github.example",
  githubApiUrl: "https://api.github.example",
  allowedOrgs: [],
};

export interface FakeGitHubOptions {
  readonly login?: string;
  readonly orgs?: readonly string[];
  readonly codeAccepted?: boolean;
  /** Repos returned for every repo listing, and the merged-PR count for every search. */
  readonly repos?: readonly { full_name: string; private?: boolean; pushed_at?: string }[];
  readonly mergedPullRequests?: number;
  /** Answers /repos/:owner/:name/pulls/:number; the merge commit's parent is "b" × 40. */
  readonly pullRequests?: Record<number, Record<string, unknown>>;
}

/** A fetch that answers GitHub's OAuth and API endpoints for one signing-in user. */
export function fakeGitHub(options: FakeGitHubOptions = {}): {
  fetch: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const login = options.login ?? "avyay";
  const orgs = options.orgs ?? ["Mupt-AI"];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/login/oauth/access_token")) {
      return options.codeAccepted === false
        ? Response.json({ error: "bad_verification_code", error_description: "code is stale" })
        : Response.json({ access_token: "gho_test_token", scope: "read:user,read:org,repo" });
    }
    if (url.endsWith("/user")) {
      return Response.json({ id: 42, login, name: "Avyay", avatar_url: "https://a/x.png" });
    }
    const pull = /\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(url);
    if (pull?.[1]) {
      const found = options.pullRequests?.[Number(pull[1])];
      return found ? Response.json(found) : new Response("", { status: 404 });
    }
    const commit = /\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})$/.exec(url);
    if (commit?.[1]) {
      return Response.json({ sha: commit[1], parents: [{ sha: "b".repeat(40) }] });
    }
    // Every other ref but the default branch's HEAD is unknown.
    if (/\/repos\/[^/]+\/[^/]+\/commits\/HEAD$/.test(url)) {
      return Response.json({ sha: "c".repeat(40), parents: [{ sha: "b".repeat(40) }] });
    }
    if (/\/repos\/[^/]+\/[^/]+\/commits\/[^/]+$/.test(url)) {
      return new Response("", { status: 404 });
    }
    const one = /\/repos\/([^/?]+\/[^/?]+)$/.exec(url);
    if (one?.[1]) {
      const index = (options.repos ?? []).findIndex(
        (repo) => repo.full_name.toLowerCase() === one[1]?.toLowerCase(),
      );
      const repo = options.repos?.[index];
      if (!repo) return new Response("", { status: 404 });
      return Response.json({
        id: 5000 + index,
        full_name: repo.full_name,
        name: repo.full_name.split("/")[1],
        private: repo.private ?? false,
        default_branch: "main",
      });
    }
    if (url.includes("/repos?") || url.includes("/user/repos")) {
      return Response.json(
        (options.repos ?? []).map((repo, index) => ({
          id: 5000 + index,
          full_name: repo.full_name,
          name: repo.full_name.split("/")[1],
          private: repo.private ?? false,
          archived: false,
          default_branch: "main",
          language: "TypeScript",
          pushed_at: repo.pushed_at ?? "2026-09-01T00:00:00Z",
        })),
      );
    }
    if (url.includes("/search/issues")) {
      const query = new URL(url);
      if (query.searchParams.get("per_page") === "20") {
        const rows = Object.values(options.pullRequests ?? {})
          .filter((row) => row.merged === true)
          .sort((a, b) => Number(b.number) - Number(a.number));
        const offset = (Number(query.searchParams.get("page")) - 1) * 20;
        return Response.json({
          total_count: rows.length,
          items: rows.slice(offset, offset + 20).map((row) => ({
            ...row,
            pull_request: { merged_at: "2026-09-01T00:00:00Z" },
          })),
        });
      }
      return Response.json({ total_count: options.mergedPullRequests ?? 0 });
    }
    if (url.includes("/user/memberships/orgs")) {
      return Response.json(
        orgs.map((org, index) => ({
          role: index === 0 ? "admin" : "member",
          state: "active",
          organization: { id: 1000 + index, login: org, avatar_url: `https://a/${org}.png` },
        })),
      );
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

export interface AuthServer {
  readonly db: Database;
  readonly origin: string;
  readonly users: UserStore;
  readonly apiKeys: ApiKeyStore;
  /** fetch without following redirects, so Location and Set-Cookie can be asserted. */
  request(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
}

export interface AuthServerOptions {
  readonly activitySource?: import("../../src/api/activity.js").ActivitySource;
  readonly vault?: import("../../src/db/vault.js").Vault;
  readonly config?: AuthConfig;
  readonly fetchImpl?: typeof fetch;
  readonly artifacts?: ArtifactStore;
  readonly start?: WorkflowStarter;
  readonly workflows?: TaskWorkflows;
  readonly reviewChanged?: (taskRowId: number) => Promise<void>;
  readonly now?: () => Date;
  readonly managedOffering?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

/** The site's routes over a fresh PGlite database on a real loopback server; other paths 404. */
export async function startAuthServer(options: AuthServerOptions = {}): Promise<AuthServer> {
  const config = options.config ?? testAuthConfig;
  const database = await testDatabase();
  const users = createUserStore(database.db, { secret: config.sessionSecret });
  const apiKeys = createApiKeyStore(database.db);
  const repos = createRepoStore(database.db);
  const runs = createRunStore(database.db);
  const tasks = createTaskStore(database.db);
  const fetchImpl = options.fetchImpl ?? fetch;
  const auth = createSiteAuth({
    config,
    users,
    apiKeys,
    ...(options.vault ? { records: options.vault.records } : {}),
    fetchImpl,
    ...(options.now ? { now: options.now } : {}),
    ...(options.managedOffering ? { managedOffering: true } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  let origin = "";
  const keyRoutes = createApiKeyRoutes({
    keys: apiKeys,
    ...(options.env ? { env: options.env } : {}),
    get publicUrl() {
      return origin;
    },
  });
  const github = createGitHubRepoRoutes({ config, users, fetchImpl });
  const source = options.activitySource ?? (async () => ({ workflows: [], incomplete: false }));
  const { db } = database;
  const connected = createConnectedRepoRoutes({ db, config, users, repos, fetchImpl, source });
  const taskRoutes = options.artifacts
    ? createTaskRoutes({
        users,
        repos,
        tasks,
        artifacts: options.artifacts,
        ...(options.workflows ? { workflows: options.workflows } : {}),
        ...(options.reviewChanged ? { reviewChanged: options.reviewChanged } : {}),
      })
    : undefined;
  const runArtifactRoutes = options.artifacts
    ? createRepoRunArtifactRoutes({ users, repos, runs, tasks, artifacts: options.artifacts })
    : undefined;
  const pullRequestRoutes =
    options.artifacts && options.start
      ? createPullRequestRoutes({
          ...(options.vault ? { vault: options.vault } : {}),
          config: loadConfig({}),
          auth: config,
          users,
          repos,
          tasks,
          artifacts: options.artifacts,
          start: options.start,
          ...(options.workflows ? { workflows: options.workflows } : {}),
          fetchImpl,
        })
      : undefined;
  const server: Server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (await auth.handle(request, url, response)) return;
      if (url.pathname.startsWith("/api/")) {
        const user = await auth.authenticate(request);
        if (!user) {
          response.writeHead(401).end();
          return;
        }
        const denied = apiKeyDenies(user, request.method);
        if (denied) {
          response.writeHead(403, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: denied }));
          return;
        }
        response.setHeader("cache-control", "no-store");
        if (!requireTrustedMutation(request, response, origin, user)) return;
        if (await keyRoutes.handle(request, url, response, user)) return;
        if (await github.handle(request, url, response, user)) return;
        if (await connected.handle(request, url, response, user)) return;
        if (pullRequestRoutes && (await pullRequestRoutes.handle(request, url, response, user))) {
          return;
        }
        if (taskRoutes && (await taskRoutes.handle(request, url, response, user))) return;
        if (runArtifactRoutes && (await runArtifactRoutes.handle(request, url, response, user))) {
          return;
        }
      }
      response.writeHead(404).end();
    } catch (error) {
      if (sendIdentityError(response, error, config.publicUrl)) return;
      if (sendExpiredSession(response, error, config.publicUrl)) return;
      sendApiError(response, error);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    db: database.db,
    users,
    apiKeys,
    request: (path, init) => fetch(`${origin}${path}`, { redirect: "manual", ...init }),
    stop: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await database.close();
    },
  };
}

/** Pulls `name=value` out of a response's Set-Cookie headers; undefined when not set. */
export function cookieValue(response: Response, name: string): string | undefined {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(";");
    if (pair?.startsWith(`${name}=`)) return decodeURIComponent(pair.slice(name.length + 1));
  }
  return undefined;
}

export function cookieAttributes(response: Response, name: string): string[] {
  for (const header of response.headers.getSetCookie()) {
    if (header.startsWith(`${name}=`)) return header.split(";").map((part) => part.trim());
  }
  return [];
}
