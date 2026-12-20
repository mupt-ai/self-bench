import { z } from "zod";
import { emptyStringAsUndefined, fail } from "../../lib/util.js";
import {
  DEFAULT_GITHUB_URL,
  defaultGitHubApiUrl,
  githubRepository,
  githubRepositoryUrl,
} from "../../third_party/github/repository.js";

const githubWebUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      const parsed = new URL(value);
      if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
      githubRepository(githubRepositoryUrl("owner/repo", value));
      return true;
    } catch {
      return false;
    }
  }, "GITHUB_URL must be an https:// origin without path, credentials, or query");

const httpsUrl = z
  .string()
  .url()
  .refine((value) => {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  }, "expected an https:// URL without credentials");

const environmentSchema = z.object({
  GITHUB_OAUTH_CLIENT_ID: z.preprocess(emptyStringAsUndefined, z.string().min(1).optional()),
  GITHUB_OAUTH_CLIENT_SECRET: z.preprocess(emptyStringAsUndefined, z.string().min(1).optional()),
  SELFBENCH_SESSION_SECRET: z.preprocess(emptyStringAsUndefined, z.string().optional()),
  SELFBENCH_PUBLIC_URL: z.preprocess(emptyStringAsUndefined, z.string().url().optional()),
  SELFBENCH_DATABASE_URL: z.preprocess(emptyStringAsUndefined, z.string().min(1).optional()),
  GITHUB_URL: z.preprocess(emptyStringAsUndefined, githubWebUrl.optional()),
  GITHUB_API_URL: z.preprocess(emptyStringAsUndefined, httpsUrl.optional()),
  SELFBENCH_ALLOWED_GITHUB_ORGS: z.preprocess(emptyStringAsUndefined, z.string().optional()),
});

export interface AuthConfig {
  readonly signupSlackWebhook?: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** At least 32 characters; derives the cookie-signing and token-sealing keys. */
  readonly sessionSecret: string;
  /** Public origin of the site (no trailing slash); drives the callback URL and Secure cookies. */
  readonly publicUrl: string;
  readonly databaseUrl: string;
  readonly githubUrl: string;
  readonly githubApiUrl: string;
  /** Lowercased GitHub org logins allowed to sign in; empty keeps sign-in open to everyone. */
  readonly allowedOrgs: string[];
}

/**
 * GitHub sign-in is opt-in: without GITHUB_OAUTH_CLIENT_ID the API keeps its bearer-token
 * behavior and serves the Ledger as before. Setting it requires the rest to be complete.
 */
export function loadAuthConfig(
  environment: NodeJS.ProcessEnv = process.env,
): AuthConfig | undefined {
  const value = environmentSchema.parse(environment);
  if (!value.GITHUB_OAUTH_CLIENT_ID) return undefined;
  const sessionSecret = value.SELFBENCH_SESSION_SECRET ?? "";
  if (sessionSecret.length < 32) {
    throw new Error("SELFBENCH_SESSION_SECRET must be at least 32 characters for GitHub sign-in");
  }
  const publicUrl = (
    value.SELFBENCH_PUBLIC_URL ?? fail("SELFBENCH_PUBLIC_URL is required for GitHub sign-in")
  ).replace(/\/+$/, "");
  const webhook = environment.SIGNUP_SLACK_WEBHOOK_URL?.trim();
  return {
    ...(publicUrl === "https://app.selfbench.dev" &&
    webhook &&
    /^https:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(webhook)
      ? { signupSlackWebhook: webhook }
      : {}),
    clientId: value.GITHUB_OAUTH_CLIENT_ID,
    clientSecret:
      value.GITHUB_OAUTH_CLIENT_SECRET ??
      fail("GITHUB_OAUTH_CLIENT_SECRET is required for GitHub sign-in"),
    sessionSecret,
    publicUrl,
    databaseUrl:
      value.SELFBENCH_DATABASE_URL ?? fail("SELFBENCH_DATABASE_URL is required for GitHub sign-in"),
    githubUrl: (value.GITHUB_URL ?? DEFAULT_GITHUB_URL).replace(/\/+$/, ""),
    githubApiUrl: (
      value.GITHUB_API_URL ?? defaultGitHubApiUrl(value.GITHUB_URL ?? DEFAULT_GITHUB_URL)
    ).replace(/\/+$/, ""),
    allowedOrgs: (value.SELFBENCH_ALLOWED_GITHUB_ORGS ?? "")
      .split(",")
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean),
  };
}
