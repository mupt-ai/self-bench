import { expect, test } from "bun:test";
import { fetchBatchPullRequests } from "../../src/third_party/github/batch-pull-requests.js";

const pr = (number: number, bot = false) => ({
  number,
  title: "Implement feature",
  body: "Request",
  url: `https://github.com/o/r/pull/${number}`,
  isDraft: false,
  additions: 30,
  deletions: 0,
  changedFiles: 1,
  author: { login: "someone", __typename: bot ? "Bot" : "User" },
});
const page = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) =>
  Response.json({
    data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage, endCursor } } } },
  });
test("uses direct GraphQL with bounded cursor pages, preserving filtering", async () => {
  const calls: unknown[] = [];
  const fetchImpl = (async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.variables);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test");
    expect(body.query).toContain("states: [MERGED]");
    return calls.length === 1 ? page([pr(3), pr(2, true)], true, "next") : page([pr(1)]);
  }) as typeof fetch;
  const result = await fetchBatchPullRequests({
    repositoryUrl: "https://github.com/o/r",
    token: "test",
    limit: 3,
    fetchImpl,
  });
  expect(calls).toEqual([
    { owner: "o", name: "r", first: 3, after: null },
    { owner: "o", name: "r", first: 1, after: "next" },
  ]);
  expect(result.map((row) => row.sourcePr)).toEqual([3, 1]);
});
test("fails closed on auth, GraphQL partial data and repeated cursors", async () => {
  for (const response of [
    new Response("", { status: 401 }),
    Response.json({ errors: [{ message: "hidden" }], data: {} }),
  ]) {
    await expect(
      fetchBatchPullRequests({
        repositoryUrl: "https://github.com/o/r",
        token: "test",
        fetchImpl: async () => response,
      }),
    ).rejects.toThrow();
  }
  await expect(
    fetchBatchPullRequests({
      repositoryUrl: "https://github.com/o/r",
      token: "test",
      fetchImpl: async () => page([pr(1)], true, "same"),
    }),
  ).rejects.toThrow("did not advance");
});
test("a transient GitHub error retries its page, and a persistent one fails the fetch", async () => {
  let calls = 0;
  const flaky = async () => (++calls === 1 ? new Response("", { status: 502 }) : page([pr(1)]));
  const result = await fetchBatchPullRequests({
    repositoryUrl: "https://github.com/o/r",
    token: "test",
    fetchImpl: flaky,
  });
  expect(result.map((row) => row.sourcePr)).toEqual([1]);
  calls = 0;
  await expect(
    fetchBatchPullRequests({
      repositoryUrl: "https://github.com/o/r",
      token: "test",
      fetchImpl: async () => {
        calls += 1;
        return new Response("", { status: 502 });
      },
    }),
  ).rejects.toThrow("GitHub PR fetch failed (502)");
  expect(calls).toBe(3);
});
test("null descriptions and unavailable diff stats do not discard unrelated PRs", async () => {
  const result = await fetchBatchPullRequests({
    repositoryUrl: "https://github.com/o/r",
    token: "test",
    fetchImpl: async () =>
      page([
        { ...pr(1), body: null },
        { ...pr(2), additions: null, deletions: null, changedFiles: null },
        pr(3),
      ]),
  });
  expect(result.map((row) => row.sourcePr)).toEqual([1, 3]);
});
test("queries GHES GraphQL endpoint derived from githubApiUrl or repositoryUrl", async () => {
  const urls: string[] = [];
  const ghesPr = {
    ...pr(7),
    url: "https://github.enterprise.example/studio/app/pull/7",
  };
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return page([ghesPr]);
  }) as typeof fetch;

  const viaApi = await fetchBatchPullRequests({
    repositoryUrl: "https://github.enterprise.example/studio/app",
    githubApiUrl: "https://github.enterprise.example/api/v3",
    token: "ghes-token",
    fetchImpl,
  });
  const viaRepo = await fetchBatchPullRequests({
    repositoryUrl: "https://github.enterprise.example/studio/app",
    token: "ghes-token",
    fetchImpl,
  });
  expect(urls).toEqual([
    "https://github.enterprise.example/api/graphql",
    "https://github.enterprise.example/api/graphql",
  ]);
  expect(viaApi[0]?.sourceUrl).toBe("https://github.enterprise.example/studio/app/pull/7");
  expect(viaRepo[0]?.sourcePr).toBe(7);
});
