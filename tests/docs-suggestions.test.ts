import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { docsSuggestionsRoute } from "../src/api/routes/docs-suggestions.js";
import type { PullRequestRoutesOptions } from "../src/api/routes/pull-requests.js";
import { loadConfig } from "../src/contracts/config/index.js";
import { docsSuggestions } from "../src/contracts/docs-suggestions.js";
import type { GenerationReference } from "../src/contracts/generation.js";
import type { User } from "../src/db/users.js";
import { jobPath, readJob } from "../src/generation/suggestions/store.js";
import { memoryVault } from "./support/evaluation-vault.js";
import { artifact } from "./support/workflow-fixture.js";

const idea = {
  title: "Deliver a Message",
  description: "Send a message and verify delivery.",
  difficulty: "easy" as const,
};
const author = { provider: "openrouter", model: "acme/model-a" } as const;
const generation: GenerationReference = {
  ownerId: 7,
  orgId: 7,
  repoId: 3,
  settings: {
    authorModel: "model-a",
    verifierModel: "model-a",
    modelAccess: "managed",
    reasoning: "medium",
    sandbox: "managed",
  },
  routes: { author, verifier: author },
};
test("reject unsafe model output", () => {
  expect(docsSuggestions.parse({ suggestions: [] })).toEqual({ suggestions: [] });
  expect(
    docsSuggestions.parse({
      suggestions: [{ ...idea, description: "Send a message\n and verify delivery." }],
    }).suggestions[0]?.description,
  ).toBe(idea.description);
  for (const invalid of [
    Array(6).fill(idea),
    [{ ...idea, title: "\x1b[31m" }],
    [{ ...idea, paths: "secret" }],
  ])
    expect(docsSuggestions.safeParse({ suggestions: invalid }).success).toBe(false);
});

test("suggestion route scopes model use to connected Documentation Review, members and eligible billing", async () => {
  const env = { ...process.env };
  try {
    process.env.SELFBENCH_MANAGED_OFFERING = "true";
    process.env.SELFBENCH_MANAGED_OPENROUTER_API_KEY = "test";
    process.env.SELFBENCH_MANAGED_E2B_API_KEY = "test";
    const publicUrl = "https://app.example.org";
    const url = new URL("/api/orgs/acme/repos/acme/sdk/docs-suggestions", publicUrl);
    let eligible = false;
    let docsCheck = false;
    let calls = 0;
    const vault = memoryVault();
    const id = crypto.randomUUID();
    const key = { orgId: 76, repoId: 12, id };
    const started: string[] = [];
    let fail = true;
    const rows = new Map();
    const options = {
      publicUrl,
      users: { orgsFor: async () => [{ login: "acme", id: 76 }] },
      repos: {
        // The attached docs dataset already exists.
        createEval: async () => undefined,
        find: async (_org: number, name: string) =>
          name.startsWith("evals/")
            ? { kind: "eval", id: 22, fullName: name }
            : {
                kind: "github",
                githubId: 23,
                orgId: 76,
                fullName: "acme/sdk",
                id: 12,
                docsCheck,
              },
      },
      billing: { status: async () => ({ configured: true, eligible }) },
      vault,
      config: loadConfig({}),
      auth: {},
      artifacts: { put: async () => artifact },
      tasks: {
        find: async (_: number, id: string) => rows.get(id),
        reserveStarted: async (row: { runId: string }) => {
          rows.set(row.runId, { ...row, pipelineStatus: "in_progress" });
          return row;
        },
      },
      suggestions: {
        start: async (attempt: object) => {
          expect(attempt).toEqual({ ...key, runId: expect.any(String) });
          calls++;
        },
        list: async () => [id],
        startTask: async (w: string) => {
          started.push(w);
          if (started.length === 2 && fail) throw Error("lost reply");
        },
      },
    } as unknown as PullRequestRoutesOptions;
    let result: Record<string, unknown> = {};
    const detail = new URL(`${url.href}/${id}`);
    const run = async ({
      origin = publicUrl,
      apiKey = false,
      path = url,
      paths = "docs",
      method = "POST",
      change = undefined as object | undefined,
    } = {}) => {
      const body = JSON.stringify(
        change ?? {
          id,
          paths,
          fileCount: 1,
          archive: "YQ==",
          generation: {
            ...generation.settings,
            authorModel: "gpt-6.1-sol",
            verifierModel: "gpt-6.1-sol",
          },
        },
      );
      const request = Object.assign(Readable.from([body]), {
        method,
        headers: {
          origin,
          "content-type": "application/json",
          "content-length": String(body.length),
        },
      }) as unknown as IncomingMessage;
      let status = 0;
      const response = {
        setHeader: () => {},
        writeHead: (value: number) => {
          status = value;
        },
        end: (body: string) => {
          result = JSON.parse(body);
        },
      } as unknown as ServerResponse;
      await docsSuggestionsRoute(options, request, path, response, {
        id: 8,
        ...(apiKey && { apiKey: {} }),
      } as User);
      return status;
    };
    expect(await run({ origin: "https://other.example" })).toBe(403);
    expect(
      await run({ path: new URL("/api/orgs/other/repos/acme/sdk/docs-suggestions", publicUrl) }),
    ).toBe(404);
    expect(await run()).toBe(409);
    docsCheck = true;

    expect(await run()).toBe(403);
    expect(calls).toBe(0);
    eligible = true;
    expect(await run({ paths: " " })).toBe(400);
    expect(await run()).toBe(202);
    expect(await run({ apiKey: true, origin: "" })).toBe(200);
    expect(calls).toBe(1);
    const reopen = () => run({ path: detail, method: "GET" });
    const edit = (change: object) => run({ path: detail, change });
    expect(await reopen()).toBe(200);
    expect(result.status).toBe("queued");
    expect(result).not.toHaveProperty("source");
    expect(result).not.toHaveProperty("generation");
    const complete = async (status: string) => {
      const { job, version } = await readJob(vault.records, key);
      await vault.records.write(
        jobPath(key),
        {
          ...job,
          status,
          suggestions: [idea, { ...idea, title: "Other" }, { ...idea, title: "Third" }],
        },
        version,
      );
    };
    await complete("failed");
    expect(await edit({ action: "retry", version: 2 })).toBe(202);
    expect(calls).toBe(2);
    await complete("ready");
    const suggestions = [
      { ...idea, title: "Edited" },
      { ...idea, title: "Other" },
      { ...idea, title: "Third" },
    ];
    expect(await edit({ action: "save", version: 4, suggestions })).toBe(200);
    await reopen();
    expect(result.suggestions).toEqual(suggestions);
    expect(started).toHaveLength(0);
    const generate = { action: "generate", version: 5, suggestions, pick: [1, 3] };
    expect(await edit(generate)).toBe(503);
    expect(await edit(generate)).toBe(409);
    await reopen();
    expect(result.submitted).toEqual([1]);
    expect(result.taskRuns).toEqual([...rows.keys()].slice(0, 1));
    expect(result.pending).toEqual([3]);
    fail = false;
    expect(await edit({ ...generate, version: result.version, pick: [3] })).toBe(200);
    expect(started[2]).toBe(started[1]);
    expect(rows.size).toBe(2);
    expect(result.submitted).toEqual([1, 3]);
    expect(result.taskRuns).toEqual([...rows.keys()]);
  } finally {
    process.env = { ...env };
  }
});
