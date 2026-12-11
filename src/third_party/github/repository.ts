export const DEFAULT_GITHUB_URL = "https://github.com";
const DEFAULT_GITHUB_API_URL = "https://api.github.com";

const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const HOST =
  /^(?:localhost|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$/;
const SSH_REMOTE = /^git@([^:]+):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i;
const SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

interface ParsedGitHubRepository {
  readonly fullName: string;
  readonly host: string;
  readonly origin: string;
}

function isValidSegment(value: string): boolean {
  return SEGMENT.test(value) && value !== "." && value !== "..";
}

function parseGitHubRepository(value: string): ParsedGitHubRepository {
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`unsupported GitHub repository: ${value}`);
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !HOST.test(url.hostname)
    ) {
      throw new Error(`unsupported GitHub repository: ${value}`);
    }
    const parts = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
    const [owner, rawRepo] = parts;
    const repo = rawRepo?.replace(/\.git$/i, "");
    if (parts.length !== 2 || !owner || !repo || !isValidSegment(owner) || !isValidSegment(repo)) {
      throw new Error(`unsupported GitHub repository: ${value}`);
    }
    return {
      fullName: `${owner}/${repo}`.toLowerCase(),
      host: url.host.toLowerCase(),
      origin: url.origin.toLowerCase(),
    };
  }
  const ssh = SSH_REMOTE.exec(value);
  if (ssh?.[1] && ssh[2] && ssh[3]) {
    const host = ssh[1].toLowerCase();
    if (!HOST.test(host) || !isValidSegment(ssh[2]) || !isValidSegment(ssh[3])) {
      throw new Error(`unsupported GitHub repository: ${value}`);
    }
    return {
      fullName: `${ssh[2]}/${ssh[3]}`.toLowerCase(),
      host,
      origin: `https://${host}`,
    };
  }
  const bare = SHORTHAND.exec(value);
  if (bare?.[1] && bare[2] && isValidSegment(bare[1]) && isValidSegment(bare[2])) {
    return {
      fullName: `${bare[1]}/${bare[2]}`.toLowerCase(),
      host: "github.com",
      origin: DEFAULT_GITHUB_URL,
    };
  }
  throw new Error(`unsupported GitHub repository: ${value}`);
}

/** Default GitHub REST API base URL for `githubUrl`: `api.github.com` for GitHub.com, `<url>/api/v3` for GHES. */
export function defaultGitHubApiUrl(githubUrl: string): string {
  const base = githubUrl.replace(/\/+$/, "");
  try {
    if (new URL(base).hostname.toLowerCase() === "github.com") return DEFAULT_GITHUB_API_URL;
  } catch {
    return DEFAULT_GITHUB_API_URL;
  }
  return `${base}/api/v3`;
}

/** Resolves the GraphQL endpoint from `githubApiUrl` (mapping GHES `/api/v3` to `/api/graphql`) or `repositoryUrl`. */
export function githubGraphqlUrl(githubApiUrl?: string, repositoryUrl?: string): string {
  const explicit = githubApiUrl?.trim().replace(/\/+$/, "");
  if (explicit) {
    if (explicit.endsWith("/api/v3")) return `${explicit.slice(0, -"/api/v3".length)}/api/graphql`;
    if (explicit.endsWith("/graphql")) return explicit;
    return `${explicit}/graphql`;
  }
  if (repositoryUrl) {
    const parsed = parseGitHubRepository(repositoryUrl);
    if (parsed.host !== "github.com") return `${parsed.origin}/api/graphql`;
  }
  return `${DEFAULT_GITHUB_API_URL}/graphql`;
}

/** Builds a repository web/clone URL under `githubUrl` (defaults to `https://github.com`). */
export function githubRepositoryUrl(fullName: string, githubUrl = DEFAULT_GITHUB_URL): string {
  return `${githubUrl.replace(/\/+$/, "")}/${fullName}`;
}

export function assertPullRequestBelongsToRepository(
  repositoryUrl: string,
  pullRequestUrl: string,
  pullRequestNumber: number,
): void {
  const repository = parseGitHubRepository(repositoryUrl);
  let parsed: URL;
  try {
    parsed = new URL(pullRequestUrl);
  } catch {
    throw new Error(`invalid GitHub pull request URL: ${pullRequestUrl}`);
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/i.exec(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !match?.[1] ||
    !match[2] ||
    !match[3]
  ) {
    throw new Error(`invalid GitHub pull request URL: ${pullRequestUrl}`);
  }
  const candidateRepository = `${match[1]}/${match[2]}`.toLowerCase();
  if (
    parsed.origin.toLowerCase() !== repository.origin ||
    candidateRepository !== repository.fullName ||
    Number(match[3]) !== pullRequestNumber
  ) {
    throw new Error(
      `pull request ${pullRequestUrl} does not match ${repository.fullName}#${pullRequestNumber}`,
    );
  }
}

export function githubRepository(value: string): string {
  return parseGitHubRepository(value).fullName;
}

/** Sets `GH_HOST` and `GH_ENTERPRISE_TOKEN` when cloning/inspecting a non-github.com host. */
export function githubAgentAuth(
  repositoryUrl: string,
  token: string | undefined,
): {
  readonly environment: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, string>>;
} {
  let host: string | undefined;
  try {
    host = new URL(repositoryUrl).host.toLowerCase();
  } catch {
    host = undefined;
  }
  const enterpriseHost = host && host !== "github.com" ? host : undefined;
  return {
    environment: enterpriseHost ? { GH_HOST: enterpriseHost } : {},
    secrets: {
      ...(token ? { GH_TOKEN: token } : {}),
      ...(token && enterpriseHost ? { GH_ENTERPRISE_TOKEN: token } : {}),
    },
  };
}
