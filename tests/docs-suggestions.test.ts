import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { docsExcerpt } from "../src/api/docs-snapshots.js";
import { docsSuggester } from "../src/api/docs-suggestions.js";
import { docsSuggestionsRoute } from "../src/api/routes/docs-suggestions.js";
import type { PullRequestRoutesOptions } from "../src/api/routes/pull-requests.js";
import { docsSuggestions, EXCERPT_LIMIT } from "../src/contracts/docs-suggestions.js";
import type { GenerationReference } from "../src/contracts/generation.js";
import type { User } from "../src/db/users.js";
import type { SelfBenchGatewayDeps } from "../src/gateway/platform.js";
import type { UsageRow } from "../src/generation/billing/usage.js";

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
test("selected docs share a bounded text budget; binary-only selections and unsafe output fail closed", () => {
  const text = docsExcerpt(
    new Map([
      ["a.md", Buffer.from("a".repeat(EXCERPT_LIMIT))],
      ["logo", Buffer.from([0, 1])],
      ["b.md", Buffer.from("more")],
    ]),
  );
  expect(text.length).toBeLessThanOrEqual(EXCERPT_LIMIT);
  expect(text).toContain("b.md\nmore");
  expect(text).not.toContain("logo");
  expect(() => docsExcerpt(new Map([["logo", Buffer.from([0, 1])]]))).toThrow();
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

test("suggestions go through the pinned gateway, meter only tokens, and reject invalid responses", async () => {
  const calls: Record<string, unknown>[] = [];
  const rows: UsageRow[] = [];
  let content = JSON.stringify({ suggestions: [idea] });
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      calls.push(body);
      const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11, cost: 0.0123 };
      const data = { id: "gen-1", created: 0, model: body.model };
      if (body.stream) {
        const chunks = [
          { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage },
        ];
        return new Response(
          `${chunks
            .map(
              (chunk) =>
                `data: ${JSON.stringify({ ...data, object: "chat.completion.chunk", ...chunk })}\n\n`,
            )
            .join("")}data: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({
        ...data,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage,
      });
    },
  });
  const deps: SelfBenchGatewayDeps = {
    secret: "a".repeat(40),
    credentials: {
      find: async (org, id) =>
        org === 7 && id === "managed-model"
          ? {
              id,
              kind: "custom",
              auth: "api-key",
              endpoint: `http://127.0.0.1:${upstream.port}/v1`,
            }
          : undefined,
      secret: async () => ({ value: "fake-key" }),
    },
    endpoint: (value) => value,
    modelConfig: () => ({
      provider: "openrouter",
      native_model_id: "acme/model-a",
      api: "openai-completions",
      supported_thinking_levels: ["off"],
      default_thinking_level: "off",
      cost: { input: 1, output: 1, cached_input: 0.1, cache_write: 1 },
    }),
    recordUsage: () => {},
    captureError: () => {},
  };
  const ledger = {
    record: async (row: UsageRow) => {
      rows.push(row);
    },
  };
  try {
    const blocked = docsSuggester({ ...deps, checkSpendCap: async () => "Over budget" }, ledger);
    await expect(blocked(generation, "acme/sdk", "docs")).rejects.toThrow("Over budget");
    expect(calls).toHaveLength(0);
    const suggest = docsSuggester(deps, ledger);
    expect(await suggest(generation, "acme/sdk", "Send a message")).toEqual({
      suggestions: [idea],
    });
    expect(JSON.stringify(calls[0])).toContain("Send a message");
    expect(calls[0]?.tools).toBeUndefined();
    expect(rows[0]).toMatchObject({
      orgId: 7,
      managedModel: true,
      managedSandbox: false,
      sandboxSeconds: 0,
      tokens: { output: 3 },
    });
    content = "not json";
    await expect(suggest(generation, "acme/sdk", "docs")).rejects.toThrow();
  } finally {
    upstream.stop(true);
  }
});

test("suggestion route scopes model use to connected Docs Checks, members and eligible billing", async () => {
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
    const options = {
      publicUrl,
      users: { orgsFor: async () => [{ login: "acme", id: 76 }] },
      repos: {
        find: async () => ({
          kind: "github",
          githubId: 23,
          fullName: "acme/sdk",
          id: 12,
          docsCheck,
        }),
      },
      billing: { status: async () => ({ configured: true, eligible }) },
      vault: { credentials: {} },
      suggestDocs: async (ref: GenerationReference, repo: string, excerpt: string) => {
        expect(ref.orgId).toBe(76);
        expect(repo).toBe("acme/sdk");
        expect(excerpt).toBe("example");
        calls++;
        return { suggestions: [idea] };
      },
    } as unknown as PullRequestRoutesOptions;
    const run = async ({
      origin = publicUrl,
      apiKey = false,
      path = url,
      excerpt = "example",
    } = {}) => {
      const body = JSON.stringify({
        excerpt,
        generation: {
          ...generation.settings,
          authorModel: "gpt-6.1-sol",
          verifierModel: "gpt-6.1-sol",
        },
      });
      const request = Object.assign(Readable.from([body]), {
        method: "POST",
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
        end: () => {},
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
    expect(await run({ excerpt: " ".repeat(10) })).toBe(400);
    expect(await run()).toBe(403);
    expect(calls).toBe(0);
    eligible = true;
    expect(await run()).toBe(200);
    expect(await run({ apiKey: true, origin: "" })).toBe(200);
    expect(calls).toBe(2);
  } finally {
    process.env = { ...env };
  }
});
