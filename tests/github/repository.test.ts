import { describe, expect, test } from "bun:test";
import {
  assertPullRequestBelongsToRepository,
  defaultGitHubApiUrl,
  githubGraphqlUrl,
  githubRepository,
  githubRepositoryUrl,
} from "../../src/third_party/github/repository.js";

describe("GitHub repository boundaries", () => {
  test("accepts canonical pull request URLs for HTTPS and SSH remotes on GitHub.com and GHES", () => {
    expect(() =>
      assertPullRequestBelongsToRepository(
        "https://github.com/vercel/next.js.git",
        "https://github.com/vercel/next.js/pull/123",
        123,
      ),
    ).not.toThrow();
    expect(() =>
      assertPullRequestBelongsToRepository(
        "git@github.com:vercel/next.js.git",
        "https://github.com/vercel/next.js/pull/123",
        123,
      ),
    ).not.toThrow();
    expect(() =>
      assertPullRequestBelongsToRepository(
        "https://github.enterprise.example/Studio/app.git",
        "https://github.enterprise.example/studio/app/pull/42",
        42,
      ),
    ).not.toThrow();
    expect(() =>
      assertPullRequestBelongsToRepository(
        "git@github.enterprise.example:Studio/app.git",
        "https://github.enterprise.example/studio/app/pull/42",
        42,
      ),
    ).not.toThrow();
    expect(githubRepository("https://github.enterprise.example/Studio/app.git")).toBe("studio/app");
  });

  test("rejects cross-repository, cross-host, non-HTTPS, and mismatched pull requests", () => {
    expect(() =>
      assertPullRequestBelongsToRepository(
        "https://github.com/vercel/next.js.git",
        "https://github.com/mupt-ai/self-bench/pull/20",
        20,
      ),
    ).toThrow("does not match vercel/next.js#20");
    expect(() =>
      assertPullRequestBelongsToRepository(
        "https://github.com/vercel/next.js.git",
        "https://github.com/vercel/next.js/pull/20",
        21,
      ),
    ).toThrow("does not match vercel/next.js#21");
    expect(() =>
      assertPullRequestBelongsToRepository(
        "https://github.enterprise.example/studio/app",
        "https://github.com/studio/app/pull/42",
        42,
      ),
    ).toThrow("does not match studio/app#42");
    expect(() => githubRepository("http://github.enterprise.example/studio/app")).toThrow(
      "unsupported GitHub repository",
    );
    expect(() =>
      githubRepository("https://user:pass@github.enterprise.example/studio/app"),
    ).toThrow("unsupported GitHub repository");
  });

  test("derives GHES REST, GraphQL, and web URLs cleanly", () => {
    expect(defaultGitHubApiUrl("https://github.com")).toBe("https://api.github.com");
    expect(defaultGitHubApiUrl("https://github.enterprise.example/")).toBe(
      "https://github.enterprise.example/api/v3",
    );
    expect(githubGraphqlUrl("https://api.github.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlUrl("https://github.enterprise.example/api/v3")).toBe(
      "https://github.enterprise.example/api/graphql",
    );
    expect(githubGraphqlUrl(undefined, "https://github.enterprise.example/studio/app")).toBe(
      "https://github.enterprise.example/api/graphql",
    );
    expect(githubGraphqlUrl(undefined, "https://github.com/studio/app")).toBe(
      "https://api.github.com/graphql",
    );
    expect(githubRepositoryUrl("studio/app", "https://github.enterprise.example/")).toBe(
      "https://github.enterprise.example/studio/app",
    );
  });
});
