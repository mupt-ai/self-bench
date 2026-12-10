import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import type { Harness } from "../../src/evaluation/types.js";
import {
  type Credential,
  messages,
  responses,
  startTrialApi,
} from "../support/gateway-trial-api.js";

// A trial's agent may reach only its model. Tools the provider runs itself (hosted web search and
// fetch, remote MCP servers) would reach the web from outside the sandbox, so the gateway takes
// them out of every call before the provider sees it (src/gateway/provider-tools.ts), whatever the
// harness was configured to send.

const FUNCTION = { type: "function", name: "shell", parameters: { type: "object" } };
const CHAT_FUNCTION = { type: "function", function: { name: "shell", parameters: {} } };
const CLAUDE_TOOL = { name: "Bash", input_schema: { type: "object" } };

/** Any trace of a network tool or its server in what the provider received. */
const NETWORK = /web_search|web_fetch|mcp\.example|"plugins"/;

/** The tools a provider was offered, by name: the gateway fills in fields the call left out. */
function toolNames(body: Record<string, unknown>): string[] {
  const tools = (body.tools ?? []) as { name?: string; function?: { name?: string } }[];
  return tools.map((tool) => tool.name ?? tool.function?.name ?? "?");
}

describe("provider-side network tools through the gateway", () => {
  let api: Awaited<ReturnType<typeof startTrialApi>>;
  beforeAll(async () => {
    api = await startTrialApi();
  });
  afterAll(() => api.close());

  const CASES: {
    name: string;
    harness: Harness;
    credential: Credential;
    send: (env: NodeJS.ProcessEnv, model: string) => Promise<Response>;
    /** The tools the provider is offered, by name. */
    served: string[];
  }[] = [
    {
      name: "Claude Code's web search, web fetch and MCP connector",
      harness: "claude-code",
      credential: "anthropic",
      send: (env, model) =>
        messages(env, model, true, {
          tools: [
            CLAUDE_TOOL,
            { type: "web_search_20250305", name: "web_search", max_uses: 5 },
            { type: "web_fetch_20250910", name: "web_fetch" },
          ],
          tool_choice: { type: "tool", name: "web_search" },
          mcp_servers: [{ type: "url", url: "https://mcp.example.com/sse", name: "docs" }],
        }),
      served: ["Bash"],
    },
    {
      name: "Codex's hosted web search and remote MCP",
      harness: "codex",
      credential: "openai",
      send: (env, model) =>
        responses(env, model.replace(/^openai\//, ""), {
          tools: [
            FUNCTION,
            { type: "web_search" },
            { type: "mcp", server_label: "docs", server_url: "https://mcp.example.com" },
          ],
          tool_choice: { type: "web_search" },
        }),
      served: ["shell"],
    },
    {
      name: "Pi's call with OpenRouter's web plugin and search options",
      harness: "pi",
      credential: "openrouter",
      send: (env, model) =>
        fetch(`${env.OPENAI_BASE_URL}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.OPENAI_API_KEY}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: model.replace(/^openai\//, ""),
            stream: true,
            messages: [{ role: "user", content: "hello" }],
            tools: [CHAT_FUNCTION],
            plugins: [{ id: "web", max_results: 3 }],
            web_search_options: { search_context_size: "high" },
          }),
        }),
      served: ["shell"],
    },
  ];

  for (const testCase of CASES) {
    test(`${testCase.name} never reach the provider`, async () => {
      const { trial } = api.trialFor(
        testCase.harness,
        testCase.credential,
        `tools-${testCase.harness}`,
      );
      api.upstream.calls.length = 0;
      api.upstream.bodies.length = 0;
      const response = await testCase.send(trial.child, trial.model);
      expect({ status: response.status, text: await response.text() }).toMatchObject({
        status: 200,
      });
      expect(api.upstream.bodies).toHaveLength(1);
      const body = api.upstream.bodies[0] as Record<string, unknown>;
      // The call's own tools still reach the model; nothing of the network tools does.
      expect(toolNames(body)).toEqual(expect.arrayContaining(testCase.served));
      expect(JSON.stringify(body)).not.toMatch(NETWORK);
      for (const field of ["tool_choice", "mcp_servers", "plugins", "web_search_options"])
        expect(body).not.toHaveProperty(field);
    });
  }

  test("a compressed body is read before it is served, and one in an unknown encoding is refused", async () => {
    const { trial } = api.trialFor("codex", "openai", "tools-compressed");
    const env = trial.child;
    const body = JSON.stringify({
      model: trial.model.replace(/^openai\//, ""),
      stream: true,
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      tools: [FUNCTION, { type: "web_search_preview" }],
    });
    const send = (encoding: string, bytes: BodyInit) =>
      fetch(`${env.OPENAI_BASE_URL}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "content-type": "application/json",
          "content-encoding": encoding,
        },
        body: bytes,
      });
    api.upstream.bodies.length = 0;

    const compressed = await send("zstd", new Uint8Array(zstdCompressSync(body)));
    expect(compressed.status).toBe(200);
    await compressed.text();
    expect(api.upstream.bodies.map(toolNames)).toEqual([["shell"]]);
    expect(JSON.stringify(api.upstream.bodies)).not.toMatch(NETWORK);

    api.upstream.bodies.length = 0;
    const unknown = await send("x-custom", body);
    expect(unknown.status).toBe(415);
    await unknown.text();
    // A corrupt inner layer is refused, not left waiting for the outer one.
    const corrupt = await send("gzip, gzip", body);
    expect(corrupt.status).toBe(400);
    await corrupt.text();
    expect(api.upstream.bodies).toEqual([]);
  });

  test("a run whose condition turns the harness's web search on keeps it", async () => {
    const { trial } = api.trialFor("claude-code", "anthropic", "tools-chosen", undefined, {
      id: "web",
      name: "With Web Search",
      skills: [],
      harness: "claude-code",
      harnessOptions: { "claude-code": { disable_web_search: false } },
    });
    api.upstream.bodies.length = 0;
    const response = await messages(trial.child, trial.model, true, {
      tools: [CLAUDE_TOOL, { type: "web_search_20250305", name: "web_search" }],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(toolNames(api.upstream.bodies[0] as Record<string, unknown>)).toEqual(
      expect.arrayContaining(["Bash", "web_search"]),
    );
  });
});
