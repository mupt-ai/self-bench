import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { revoke } from "@mupt-ai/dari-gateway/link/client";
import { gatewayTrial } from "../../src/evaluation/trials/gateway.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { connectDari } from "../../src/gateway/dari-link/connect.js";
import {
  dariLinkConnection,
  dariRefusal,
  recordDariLinkUsage,
} from "../../src/gateway/dari-link/link.js";
import { servedModelCost } from "../../src/gateway/live-catalog.js";
import type { GatewayUsage } from "../../src/gateway/platform.js";
import { generationDariLink } from "../../src/generation/settings/dari-link.js";
import { CLAUDE, GPT, startDariLink } from "../support/dari-link.js";
import { responses } from "../support/gateway-trial-api.js";

// Connect with Dari against Dari's stub gateway: the API saves the grant's refresh token as a
// credential, each trial and generation stage calls Dari on a child token for its model alone, and
// deleting the credential ends the grant.

describe("Dari Link", () => {
  let link: Awaited<ReturnType<typeof startDariLink>>;
  let credentialId = "";
  beforeAll(async () => {
    link = await startDariLink({ keep: ["dari"] });
    const connected = await link.connect();
    expect(connected.status).toBe(201);
    credentialId = ((await connected.json()) as { id: string }).id;
  }, 60_000);
  afterAll(async () => {
    await link?.server.close();
    await link?.dari.stop();
  });

  /** A Codex trial's environment on the connection, as trial-setup.ts makes it. */
  async function trial(model: string) {
    const tag = `run-link/${crypto.randomUUID()}`;
    const connection = await dariLinkConnection(link.grants, {
      orgId: link.orgId,
      credentialId,
      model,
      thinking: "low",
      tags: { run: "run-link", trial: tag, harness: "codex" },
    });
    const input = {
      modelName: `dari-link/${model}`,
      credentials: { provider: "dari-link", auth: "dari-link", modelCredentialId: credentialId },
    } as EvaluationInput;
    return { tag, env: gatewayTrial(input, "codex", model, {}, connection).child };
  }

  test("an approval becomes one credential offering what the grant serves", async () => {
    const { credentials, dariLink } = await link.list();
    expect(dariLink).toEqual({
      gatewayUrl: link.dari.app.gatewayUrl,
      clientId: link.dari.app.clientId,
      redirectUri: link.dari.app.redirectUri,
    });
    const [credential] = credentials;
    expect(credentials).toHaveLength(1);
    expect(credential).toMatchObject({ id: credentialId, kind: "dari-link", auth: "dari-link" });
    // A Claude plan's model runs only on Claude Code; the ChatGPT plan's on any harness.
    expect(credential?.linkModels?.models).toContainEqual(
      expect.objectContaining({ id: CLAUDE, only: "claude-code" }),
    );
    expect(credential?.linkModels?.models).toContainEqual(expect.objectContaining({ id: GPT }));
    // Connect with Dari asks only for subscriptions: the user's OpenRouter key on Dari is not
    // shared, since API keys are saved in SelfBench itself.
    expect(credential?.linkModels?.prefixes).toEqual([]);
    // The Credentials page names what was shared, not just "Dari".
    expect(credential?.linkModels?.plans).toEqual(["Claude", "ChatGPT"]);
    // A verifier the page did not make is refused.
    const forged = await link.server.request("/api/orgs/avyay/credentials/dari-link", {
      method: "POST",
      body: JSON.stringify({ code: "dlk_code_x", codeVerifier: "v".repeat(43) }),
    });
    expect(forged.status).toBe(400);
  });

  test("the Credentials page reads each plan's state and usage from Dari", async () => {
    const response = await link.server.request(
      `/api/orgs/avyay/credentials/${credentialId}/dari-status`,
    );
    expect(response.status).toBe(200);
    const status = (await response.json()) as {
      manageUrl: string;
      plans: { title: string; state: string; usage: unknown[] }[];
    };
    expect(status.manageUrl).toStartWith("http");
    expect(status.plans.map((plan) => [plan.title, plan.state])).toEqual([
      ["Claude", "ready"],
      ["ChatGPT", "ready"],
    ]);
  });

  test("a trial calls Dari on a child token for its model, and its usage is read back", async () => {
    const run = await trial(GPT);
    const secret = (await link.vault.credentials.secret(link.orgId, credentialId))?.value ?? "";
    const { refreshToken } = JSON.parse(secret) as { refreshToken: string };
    expect(JSON.stringify(run.env)).not.toContain(refreshToken);
    expect(run.env.OPENAI_API_KEY).toStartWith("dlk_ct_");
    const response = await responses(run.env, GPT.replace(/^openai\//, ""));
    await response.text();
    expect(response.status).toBe(200);
    expect(link.dari.calls.at(-1)).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
    const rows: GatewayUsage[] = [];
    for (let attempt = 0; attempt < 50 && rows.length === 0; attempt += 1) {
      await recordDariLinkUsage(
        link.grants,
        { orgId: link.orgId, credentialId, tags: { trial: run.tag } },
        { record: async (row) => void rows.push(row), listCost: servedModelCost },
      );
      if (rows.length === 0) await Bun.sleep(20);
    }
    expect(rows[0]).toMatchObject({ credentialId, model: GPT, costSource: "pricing" });
  });

  test("a model the grant does not serve is refused with Dari's reason", async () => {
    const refused = await trial("openai/gpt-nope-9").catch((error: unknown) => error);
    expect(dariRefusal(refused)).toStartWith("Dari refused this model:");
  });

  test("connecting again opens Dari on the same grant, and on a new one once that grant is gone", async () => {
    const sealed = async () =>
      JSON.parse(
        (await link.vault.credentials.secret(link.orgId, credentialId))?.value ?? "{}",
      ) as { refreshToken: string; grant: { grantId: string } };
    const before = await sealed();
    expect((await link.connect()).status).toBe(201);
    const { credentials } = await link.list();
    expect(credentials.map((credential) => credential.id)).toEqual([credentialId]);
    // Update mode: the grant keeps its id, so nothing is ended on Dari.
    expect((await sealed()).grant.grantId).toBe(before.grant.grantId);
    expect((await trial(GPT)).env.OPENAI_API_KEY).toStartWith("dlk_ct_");

    // The user disconnected SelfBench on Dari: Connect with Dari starts a new grant.
    await revoke({ ...link.dari.app, token: (await sealed()).refreshToken });
    expect(dariRefusal(await trial(GPT).catch((error: unknown) => error))).toContain(
      "Connect again",
    );
    expect((await link.connect()).status).toBe(201);
    expect((await sealed()).grant.grantId).not.toBe(before.grant.grantId);
    expect((await link.list()).credentials.map((credential) => credential.id)).toEqual([
      credentialId,
    ]);
    expect((await trial(GPT)).env.OPENAI_API_KEY).toStartWith("dlk_ct_");
  });

  test("an approval SelfBench cannot save is ended on Dari", async () => {
    const grants = async () =>
      (
        (await (
          await fetch(`${link.dari.baseUrl}/v1/link/grants`, {
            headers: { authorization: `Bearer ${link.dari.gatewayKey}` },
          })
        ).json()) as { grants: unknown[] }
      ).grants.length;
    const before = await grants();
    const full = {
      ...link.vault,
      credentials: {
        ...link.vault.credentials,
        create: () => Promise.reject(new Error("Credential limit reached")),
        renew: () => Promise.reject(new Error("Credential limit reached")),
      },
    };
    const approved = await link.dari.connect();
    await expect(connectDari(full, link.orgId, link.dari.app, approved)).rejects.toThrow(
      "Credential limit reached",
    );
    expect(await grants()).toBe(before);
  });

  test("a generation stage gets a child token and Pi's models.json naming Dari", async () => {
    const model = `dari/model/${GPT}`;
    const granted: string[] = [];
    const grants = link.observeRequests(async (request) => {
      const params = new URLSearchParams(await request.text());
      granted.push(...params.getAll("model"));
    });
    const stage = await generationDariLink(grants, {
      orgId: link.orgId,
      credentialId,
      runId: "run-dari",
      role: "author",
      model,
      reasoning: "low",
    });
    expect(granted).toEqual([model]);
    const pi = JSON.parse(stage.piModels.models) as {
      providers: Record<string, { baseUrl: string; models: { id: string }[] }>;
    };
    const provider = pi.providers["dari-link"];
    expect(provider).toMatchObject({
      baseUrl: `${link.dari.app.gatewayUrl}/v1`,
      models: [{ id: model }],
    });
    const response = await responses(
      { OPENAI_BASE_URL: provider?.baseUrl, OPENAI_API_KEY: stage.key },
      model,
    );
    await response.text();
    expect(response.status).toBe(200);
  });

  test("deleting the credential ends the grant on Dari: running trials stop", async () => {
    const running = await trial(GPT);
    expect((await link.remove(credentialId)).status).toBe(200);
    const response = await responses(running.env, "gpt-6.1-sol");
    expect(response.status).toBe(401);
    const refused = await trial(GPT).catch((error: unknown) => error);
    expect(dariRefusal(refused)).toContain("Connect again");
    const status = await link.server.request(
      `/api/orgs/avyay/credentials/${credentialId}/dari-status`,
    );
    expect(await status.json()).toMatchObject({ unlinked: true });
  });
});
