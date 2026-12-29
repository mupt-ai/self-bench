import { afterEach, beforeEach, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cannedCli } from "./support/cli-replies.js";

beforeEach(() => {
  process.env.GITHUB_API_URL = "https://api.github.com";
});
const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});
const repos = "/api/orgs/team/repos";
const target = `${repos}/evals/docs-123`;
const source = {
  kind: "github",
  fullName: "acme/sdk",
  docsDataset: "evals/docs-123",
  docsGithubId: 42,
  docsGithubApiUrl: "https://api.github.com",
};
const dataset = { kind: "eval", fullName: source.docsDataset };
const task = { runId: "scn", taskId: "use" };
const sha = "a".repeat(40);

const tree = (sha: string) => ({
  truncated: false,
  tree: [{ mode: "100644", path: "README.md", size: 1, sha }],
});
const replies: Record<string, unknown> = {
  [`GET ${repos}`]: { repos: [source, dataset] },
  [`GET ${repos}/acme/sdk/generation-options?availability=true`]: { available: true },
  "GET /repos/acme/sdk": { id: 42, full_name: "acme/sdk", default_branch: "main" },
  "GET /repositories/42/git/trees/main?recursive=1": tree(sha),
  [`GET /repositories/42/git/blobs/${sha}`]: { encoding: "base64", content: "YQ==" },
  [`GET ${target}/tasks`]: {
    tasks: [
      { ...task, state: "accepted" },
      { runId: "other", taskId: "pending", state: "needs_review" },
    ],
  },
  [`GET ${target}/environments`]: { environments: [] },
  [`POST ${target}/environments`]: { environment: { id: 1 } },
  [`GET ${target}/environments/1`]: { tasks: [{ task, state: "accepted" }] },
  [`POST ${target}/evaluations/batches`]: { id: "batch" },
};
const docs = (args: string[], extra: Record<string, unknown> = {}) =>
  cannedCli(["docs", ...args, "--org", "team", "--repo", "acme/sdk"], { ...replies, ...extra });

test("docs suggest works before a dataset exists; JSON can be edited and selected without prompting", async () => {
  const path = `${repos}/acme/sdk/docs-suggestions`;
  const suggestions = ["First", "Second", "Third"].map((title) => ({
    title,
    description: `Try ${title}`,
    difficulty: "easy",
  }));
  const id = crypto.randomUUID();
  const file = join(tmpdir(), id);
  const job = {
    id,
    repo: source.fullName,
    paths: "README.md",
    status: "queued",
    version: 1,
    createdAt: 1,
    model: "test",
    sandbox: "managed",
    fileCount: 1,
    pending: [],
    submitted: [],
    suggestions: [],
  };
  try {
    await Bun.write(file, "README.md\n");
    const queued = await docs(["suggest", "--paths", `@${file}`, "--request-id", id], {
      [`POST ${path}`]: job,
    });
    expect(queued.printed).toEqual(job);
    expect(queued.sent.at(-1)?.body).toMatchObject({ id, paths: "README.md", fileCount: 1 });
    const ready = { ...job, status: "ready", suggestions, version: 3 };
    const url = `${path}/${id}`;
    const get = { [`GET ${url}`]: ready };
    const review = await docs(["suggestions", id], get);
    review.printed.suggestions[0].description = "Edited";
    await Bun.write(file, JSON.stringify(review.printed));
    const result = await docs(["suggestions", id, "--from", file, "--pick", "1,3"], {
      ...get,
      [`POST ${url}`]: ready,
    });
    expect(result.sent.at(-1)?.body).toEqual({
      action: "generate",
      version: 3,
      suggestions: review.printed.suggestions,
      pick: [1, 3],
    });
  } finally {
    await unlink(file);
  }
});
