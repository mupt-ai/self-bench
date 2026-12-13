import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { resolveLinkModel } from "@mupt-ai/dari-gateway/link/models";
import { judgeEnvironment } from "../../src/evaluation/trials/judge.js";
import { gatewayConnection } from "../../src/gateway/connection.js";
import { recordDariLinkUsage } from "../../src/gateway/dari-link/link.js";
import { servedModelCost } from "../../src/gateway/live-catalog.js";
import { gatewayRoute } from "../../src/gateway/mount.js";
import type { GatewayUsage } from "../../src/gateway/platform.js";
import { GPT, startDariLink } from "../support/dari-link.js";
import { responses } from "../support/gateway-trial-api.js";

const SECRET = "s".repeat(40);

// A benchmark's LLM judge on a Dari connection: it calls SelfBench's gateway with its trial key, and
// the gateway, holding the grant, asks Dari for whatever model the judge names.

describe("Dari Link judge", () => {
  let link: Awaited<ReturnType<typeof startDariLink>>;
  let credentialId = "";
  beforeAll(async () => {
    link = await startDariLink({ linkPlans: ["openai_codex"] });
    const connected = await link.connect();
    expect(connected.status).toBe(201);
    credentialId = ((await connected.json()) as { id: string }).id;
  }, 60_000);
  afterAll(async () => {
    await link?.server.close();
    await link?.dari.stop();
  });

  test("a judge on the connection reaches Dari for the model it names, through SelfBench's gateway", async () => {
    const forwarded: Headers[] = [];
    const gateway = await judgeGateway(
      link.observeRequests((request) => {
        if (new URL(request.url).pathname === "/v1/chat/completions")
          forwarded.push(request.headers);
      }),
    );
    try {
      const tag = `run-judge/${crypto.randomUUID()}`;
      const judge = judgeEnvironment(
        gatewayConnection(gateway.url, SECRET, {
          orgId: link.orgId,
          judge: { credentialId, provider: "dari-link" },
          tags: { run: "run-judge", trial: tag, harness: "codex" },
        }),
      );
      // The judge holds only its SelfBench key; the grant stays with the gateway.
      if (!judge.OPENAI_API_KEY) throw new Error("Missing judge key");
      expect(judge.OPENAI_API_KEY).toStartWith("sbk_");
      // A judge names its model as OpenAI's API would, or with its vendor, in either protocol.
      for (const model of ["gpt-6.1-sol", GPT, GPT.toUpperCase()]) {
        const answer = await responses(judge, model);
        await answer.text();
        expect(answer.status).toBe(200);
        expect(link.dari.calls.at(-1)).toMatchObject({ model: "gpt-6.1-sol" });
      }
      const chat = await fetch(`${judge.OPENAI_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${judge.OPENAI_API_KEY}`,
          "x-api-key": judge.OPENAI_API_KEY,
          cookie: "session=private",
          "x-dari-tags": "trial=forged",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-6.1-sol",
          messages: [{ role: "user", content: "1+1?" }],
        }),
      });
      await chat.text();
      expect(chat.status).toBe(200);
      expect(forwarded).toHaveLength(1);
      const headers = new Headers(forwarded[0]);
      expect(headers.get("authorization")).not.toContain(judge.OPENAI_API_KEY);
      for (const name of ["cookie", "x-api-key", "host"]) expect(headers.has(name)).toBe(false);
      expect(headers.get("x-dari-tags")).not.toContain("forged");
      // Dari's usage of the judge's calls is recorded as a judge's, apart from the trial's own.
      const rows: GatewayUsage[] = [];
      for (let attempt = 0; attempt < 50 && rows.length === 0; attempt += 1) {
        await recordDariLinkUsage(
          link.grants,
          { orgId: link.orgId, credentialId, tags: { trial: tag }, judge: true },
          { record: async (row) => void rows.push(row), listCost: servedModelCost },
        );
        if (rows.length === 0) await Bun.sleep(20);
      }
      expect(rows[0]).toMatchObject({ credentialId, model: GPT, tags: { judge: "true" } });
      const solver: GatewayUsage[] = [];
      await recordDariLinkUsage(
        link.grants,
        { orgId: link.orgId, credentialId, tags: { trial: tag } },
        { record: async (row) => void solver.push(row) },
      );
      expect(solver).toEqual([]);
    } finally {
      await gateway.close();
    }
  });

  test("a Link judge decodes and filters tools before handing the model to the SDK", async () => {
    const bodies: string[] = [];
    const gateway = await judgeGateway(async (org, id) => ({
      ...(await link.grants(org, id)),
      async forward(_path, call) {
        bodies.push(call.body);
        return Response.json({});
      },
    }));
    try {
      const judge = gatewayConnection(gateway.url, SECRET, {
        orgId: link.orgId,
        judge: { credentialId, provider: "dari-link" },
        tags: { trial: "filter" },
      });
      const payload = {
        model: "gpt-6.1-sol",
        tools: [{ type: "web_search_preview" }, { type: "function", name: "local" }],
      };
      const send = (encoding: string) =>
        fetch(`${judge.openAiBase}/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${judge.key}`, "content-encoding": encoding },
          body: new Uint8Array(gzipSync(JSON.stringify(payload))),
        });
      expect((await send("gzip")).status).toBe(200);
      expect((await send("unknown")).status).toBe(415);
      expect(bodies.map((body) => JSON.parse(body))).toEqual([
        { model: payload.model, tools: [payload.tools[1]] },
      ]);
    } finally {
      await gateway.close();
    }
  });

  test("a judge's model the connection does not serve is refused with Dari's reason", async () => {
    const gateway = await judgeGateway();
    try {
      const judge = judgeEnvironment(
        gatewayConnection(gateway.url, SECRET, {
          orgId: link.orgId,
          judge: { credentialId, provider: "dari-link" },
          tags: { run: "run-judge", trial: "run-judge/refused" },
        }),
      );
      const calls = link.dari.calls.length;
      const refused = await responses(judge, "gpt-nope-9");
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      const body = (await refused.json()) as { error: { message: string } };
      expect(body.error.message).toContain("gpt-nope-9");
      expect(link.dari.calls.length).toBe(calls);
    } finally {
      await gateway.close();
    }
  });

  /** SelfBench's gateway, as the API mounts it, with the stub's app as its Dari Link. */
  async function judgeGateway(dariLink = link.grants) {
    const route = gatewayRoute({
      secret: SECRET,
      credentials: link.vault.credentials,
      endpoint: (endpoint) => endpoint,
      dariLink,
      recordUsage: () => undefined,
      captureError: (error) => {
        throw error;
      },
    });
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://api.test");
      if (!(await route(request, url, response))) response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }
});

test("a judge's model name is Dari's id for a model the connection serves", () => {
  const served = {
    models: [
      { id: "anthropic/claude-sonnet-5-5", client: "claude_code" },
      { id: "openai/gpt-6.1-sol", client: null },
      { id: "opencode-go/claude-sonnet-5-5", client: null },
    ],
    prefixes: ["openrouter/"],
  };
  const dariJudgeModel = (name: string) => resolveLinkModel(served, name);
  expect(dariJudgeModel("gpt-6.1-sol")).toBe("openai/gpt-6.1-sol");
  expect(dariJudgeModel("openai/gpt-6.1-sol")).toBe("openai/gpt-6.1-sol");
  expect(dariJudgeModel("dari/model/openai/gpt-6.1-sol")).toBe("openai/gpt-6.1-sol");
  // A model any app may call before one only Claude Code may.
  expect(dariJudgeModel("claude-sonnet-5-5")).toBe("opencode-go/claude-sonnet-5-5");
  // A vendor's model the connection does not list, on its gateway key.
  expect(dariJudgeModel("anthropic/claude-opus-4-5")).toBe("openrouter/anthropic/claude-opus-4-5");
  // Nothing matches: Dari is asked as it is, and refuses it with its reason.
  expect(dariJudgeModel("gpt-nope-9")).toBe("gpt-nope-9");
});
