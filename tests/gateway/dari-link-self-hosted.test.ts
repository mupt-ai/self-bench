import { expect, test } from "bun:test";
import { connectDari, dariLinkToken, revokeDari } from "../../src/gateway/dari-link/connect.js";
import { readDariLinkSecret } from "../../src/gateway/dari-link/connection.js";
import {
  dariLinkApp,
  dariLinkConnection,
  dariLinkGrants,
} from "../../src/gateway/dari-link/link.js";
import { GPT, startDariLink } from "../support/dari-link.js";
import { memoryVault } from "../support/evaluation-vault.js";

const env = {
  SELFBENCH_DARI_LINK_MODE: "self-hosted",
  SELFBENCH_DARI_LINK_URL: "https://gateway.test/",
  SELFBENCH_DARI_LINK_CLIENT_ID: "client",
  SELFBENCH_DARI_LINK_CLIENT_SECRET: "secret",
  SELFBENCH_PUBLIC_URL: "https://bench.test",
};

test("self-hosted Link requires an explicit HTTPS origin and does not fall back", () => {
  expect(dariLinkApp(env)).toMatchObject({ gatewayUrl: "https://gateway.test", selfHosted: true });
  const worker = dariLinkApp({ ...env, SELFBENCH_PUBLIC_URL: "" });
  expect(worker?.selfHosted).toBe(true);
  expect(worker?.redirectUri).toBeUndefined();
  expect(() => dariLinkApp({ ...env, SELFBENCH_PUBLIC_URL: "http://bench.test" })).toThrow();
  for (const url of [
    "https://routing.dari.dev",
    "http://gateway.test",
    "https://user@gateway.test",
    "https://gateway.test/v1",
  ])
    expect(() => dariLinkApp({ ...env, SELFBENCH_DARI_LINK_URL: url })).toThrow();
  expect(() => dariLinkApp({ ...env, SELFBENCH_DARI_LINK_MODE: "typo" })).toThrow();
});

test("only gateway-held API keys are requested, approved and used for child tokens", async () => {
  const link = await startDariLink({ selfHosted: true, linkPlans: [] });
  try {
    const { app, orgId, vault } = link;
    let requestBody: unknown;
    await dariLinkToken(vault, orgId, {
      ...app,
      fetch: (async (input, init) => {
        requestBody = await new Request(input, init).json();
        return fetch(input, init);
      }) as typeof fetch,
    });
    expect(requestBody).toMatchObject({
      plans: ["api_key"],
      keep: "dari",
      redirect_uri: app.redirectUri,
    });
    const response = await link.connect();
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const { credentials, dariLink } = await link.list();
    expect(dariLink).toMatchObject({ selfHosted: true });
    expect(dariLink).not.toHaveProperty("clientSecret");
    expect(credentials[0]?.linkModels?.models).toContainEqual(expect.objectContaining({ id: GPT }));
    const child = await dariLinkConnection(link.grants, {
      orgId,
      credentialId: id,
      model: GPT,
      tags: {},
    });
    expect(child.openAiBase).toBe(`${app.gatewayUrl}/v1`);
    expect(child.key).toStartWith("dlk_ct_");
    expect(await (await link.connect()).json()).toMatchObject({ id });
    const value = (await vault.credentials.secret(orgId, id))?.value ?? "";
    const secret = readDariLinkSecret(value);
    expect(secret?.credentials).toBeUndefined();
    expect(secret?.issuer).toMatchObject({
      gatewayUrl: app.gatewayUrl,
      clientId: app.clientId,
      selfHosted: true,
    });
    expect(JSON.stringify(child)).not.toContain(secret?.refreshToken ?? "");
    let sent = 0;
    const blocked = {
      ...app,
      fetch: (async () => {
        sent++;
        throw new Error("unexpected transmission");
      }) as unknown as typeof fetch,
    };
    for (const other of [
      { ...blocked, gatewayUrl: "https://other.test" },
      { ...blocked, clientId: "other" },
      { ...blocked, selfHosted: false },
    ]) {
      await expect(dariLinkGrants(vault.credentials, other)(orgId, id)).rejects.toThrow(
        "original Dari Link",
      );
      await expect(dariLinkToken(vault, orgId, other)).rejects.toThrow("original Dari Link");
      await expect(connectDari(vault, orgId, other, { code: "demo" })).rejects.toThrow(
        "original Dari Link",
      );
      await expect(revokeDari(other, value)).rejects.toThrow("original Dari Link");
    }
    const legacy = JSON.stringify({ ...secret, issuer: undefined });
    await vault.credentials.renew(orgId, id, () => legacy);
    await expect(dariLinkGrants(vault.credentials, blocked)(orgId, id)).rejects.toThrow(
      "original Dari Link",
    );
    await expect(revokeDari(blocked, legacy)).rejects.toThrow("original Dari Link");
    expect(sent).toBe(0);
    expect(
      await dariLinkGrants(vault.credentials, { ...app, selfHosted: false })(orgId, id),
    ).toBeDefined();
  } finally {
    await link.server.close();
    await link.dari.stop();
  }
}, 60000);

test("rejects device inference, device ChatGPT, subscriptions and mixed grants before storage", async () => {
  const vault = memoryVault();
  const config = dariLinkApp(env);
  if (!config) throw new Error("Missing test app");
  const models = [{ id: "dari/model/openai/gpt-5.5" }];
  const key = {
    kind: "api_key",
    provider: "openai",
    kept_by: "dari",
    models,
    client: null,
    title: "OpenAI",
  };
  const device = { id: "gw_mac", name: "Demo Mac", online: true };
  const gpt = { kind: "openai_codex", kept_by: "device", device, models, client: null };
  const local = { ...gpt, kind: "local", models: [{ id: "dari/model/local/inkling-2-mini" }] };
  for (const plans of [
    [local],
    [gpt],
    [{ ...gpt, device: undefined, kept_by: "dari" }],
    [key, gpt],
    [],
    [key],
  ]) {
    const app = {
      ...config,
      fetch: (async () =>
        Response.json({
          grant_id: "demo",
          refresh_token: "dlk_rt_synthetic",
          scope: "route",
          routes: false,
          routers: [],
          models: plans[0]?.models ?? [],
          plans,
        })) as unknown as typeof fetch,
    };
    const result = connectDari(vault, 1, app, { code: "demo" });
    if (plans.length === 1 && plans[0] === key) expect(await result).toHaveProperty("id");
    else {
      await expect(result).rejects.toThrow("gateway-held API keys");
      expect(await vault.credentials.list(1)).toHaveLength(0);
    }
  }
});
