import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { revoke } from "@mupt-ai/dari-gateway/link/client";
import { decodeCredentials, encodeCredentials } from "@mupt-ai/dari-gateway/link/credentials";
import { gatewayTrial } from "../../src/evaluation/trials/gateway.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { connectDari } from "../../src/gateway/dari-link/connect.js";
import { readDariLinkSecret } from "../../src/gateway/dari-link/connection.js";
import { dariLinkApp, dariLinkConnection, mergeKept } from "../../src/gateway/dari-link/link.js";
import { GPT, startDariLink } from "../support/dari-link.js";
import { responses } from "../support/gateway-trial-api.js";

// SelfBench keeps the plans' sign-ins (`keep: "app"`, its default): the user signs in to the plan in
// Dari's popup, Dari hands SelfBench the provider tokens once at code exchange, SelfBench seals
// them in the credential, and every later call sends them back; Dari refreshes an expired one and
// SelfBench saves what it returns.

describe("Dari Link with SelfBench keeping sign-ins", () => {
  let link: Awaited<ReturnType<typeof startDariLink>>;
  let credentialId = "";
  // Provider tokens this short count as expired, so the first call refreshes them.
  beforeAll(async () => {
    link = await startDariLink({ linkPlans: ["openai_codex"], oauthTokenTtlSeconds: 30 });
    const connected = await link.connect();
    expect(connected.status).toBe(201);
    credentialId = ((await connected.json()) as { id: string }).id;
  }, 60_000);
  afterAll(async () => {
    await link?.server.close();
    await link?.dari.stop();
  });

  const sealed = async () =>
    readDariLinkSecret(
      (await link.vault.credentials.secret(link.orgId, credentialId))?.value ?? "",
    );

  test("the plan's sign-in is sealed in the credential, and Dari says SelfBench keeps it", async () => {
    const kept = await sealed();
    expect(kept?.credentials).toStartWith("dcr_");
    // The bundle names the grant's plans by their ids.
    expect(Object.keys(decodeCredentials(kept?.credentials ?? ""))).toEqual(
      kept?.grant.plans.map((plan) => plan.id) ?? [],
    );
    const status = (await (
      await link.server.request(`/api/orgs/avyay/credentials/${credentialId}/dari-status`)
    ).json()) as { plans: { title: string; kept_by?: string }[] };
    expect(status.plans).toEqual([expect.objectContaining({ title: "ChatGPT", kept_by: "app" })]);
  });

  test("an expired sign-in is refreshed through Dari and saved, and the trial runs on it", async () => {
    const before = (await sealed())?.credentials;
    link.dari.setState({ oauthTokenTtlSeconds: 3600 });
    const connection = await dariLinkConnection(link.grants, {
      orgId: link.orgId,
      credentialId,
      model: GPT,
      thinking: "low",
      tags: { run: "run-kept", trial: "run-kept/1", harness: "codex" },
    });
    const after = (await sealed())?.credentials;
    expect(after).toStartWith("dcr_");
    expect(after).not.toBe(before);
    const input = {
      modelName: `dari-link/${GPT}`,
      credentials: { provider: "dari-link", auth: "dari-link", modelCredentialId: credentialId },
    } as EvaluationInput;
    const env = gatewayTrial(input, "codex", GPT, {}, connection).child;
    // The trial holds a child token only: no provider token, no refresh token.
    expect(JSON.stringify(env)).not.toContain(after ?? "dcr_");
    expect(env.OPENAI_API_KEY).toStartWith("dlk_ct_");
    const response = await responses(env, GPT.replace(/^openai\//, ""));
    await response.text();
    expect(response.status).toBe(200);
    expect(link.dari.calls.at(-1)).toMatchObject({ kind: "openai_codex", model: "gpt-6.1-sol" });
  });

  test("connecting again keeps the sign-ins SelfBench already holds", async () => {
    const before = await sealed();
    expect((await link.connect()).status).toBe(201);
    const after = await sealed();
    expect(after?.grant.grantId).toBe(before?.grant.grantId);
    expect(after?.grant.plans.map((plan) => plan.kind)).toEqual(["openai_codex"]);
    expect(Object.keys(decodeCredentials(after?.credentials ?? ""))).toEqual(
      Object.keys(decodeCredentials(before?.credentials ?? "")),
    );
    const connection = await dariLinkConnection(link.grants, {
      orgId: link.orgId,
      credentialId,
      model: GPT,
      tags: {},
    });
    expect(connection.key).toStartWith("dlk_ct_");
  });

  test("a change Dari saved but SelfBench could not says so, and keeps the grant", async () => {
    const before = await sealed();
    const token = (await (
      await link.server.request("/api/orgs/avyay/credentials/dari-link/token", {
        method: "POST",
        body: "{}",
      })
    ).json()) as { gatewayUrl: string; linkToken: string };
    const { message } = await link.dari.approve(
      `${token.gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(token.linkToken)}&response_mode=web_message`,
    );
    const failing = {
      ...link.vault,
      credentials: {
        ...link.vault.credentials,
        renew: () => Promise.reject(new Error("database unavailable")),
      },
    };
    await expect(
      connectDari(failing, link.orgId, link.app, { code: message.code ?? "" }),
    ).rejects.toThrow("Dari saved your changes, but SelfBench could not");
    // Not revoked: the connection SelfBench holds still serves.
    expect((await sealed())?.refreshToken).toBe(before?.refreshToken);
    const connection = await dariLinkConnection(link.grants, {
      orgId: link.orgId,
      credentialId,
      model: GPT,
      tags: {},
    });
    expect(connection.key).toStartWith("dlk_ct_");
  });
});

test("a connect another one finished before leaves that one's grant in place", async () => {
  const link = await startDariLink({ linkPlans: ["openai_codex"] });
  try {
    const connected = await link.connect();
    const { id } = (await connected.json()) as { id: string };
    const token = (await (
      await link.server.request("/api/orgs/avyay/credentials/dari-link/token", {
        method: "POST",
        body: "{}",
      })
    ).json()) as { gatewayUrl: string; linkToken: string };
    const { message } = await link.dari.approve(
      `${token.gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(token.linkToken)}&response_mode=web_message`,
    );
    const store = link.vault.credentials;
    const original = await link.grants(link.orgId, id);
    expect(await original.credentials.load()).toStartWith("dcr_");
    // Another Connect with Dari saves its grant just before this one does.
    const other = (value?: string) =>
      JSON.stringify({
        ...JSON.parse(value ?? "{}"),
        grant: { grantId: "grant-other", plans: [], models: [] },
      });
    const racing = {
      ...link.vault,
      credentials: {
        ...store,
        renew: async (...args: Parameters<typeof store.renew>) => {
          await store.renew(args[0], args[1], other);
          await store.rename(args[0], args[1], "Dari · winner");
          return store.renew(...args);
        },
      },
    };
    await expect(
      connectDari(racing, link.orgId, link.app, { code: message.code ?? "" }),
    ).rejects.toThrow("Another Connect with Dari finished first");
    const kept = readDariLinkSecret((await store.secret(link.orgId, id))?.value ?? "");
    expect(kept?.grant.grantId).toBe("grant-other");
    // An in-flight call on the old grant cannot load the replacement grant’s sign-ins.
    expect(kept?.credentials).toStartWith("dcr_");
    expect(await original.credentials.load()).toBeUndefined();
    // Nor does it rename the winner's connection.
    expect((await store.find(link.orgId, id))?.name).toBe("Dari · winner");
  } finally {
    await link.server.close();
    await link.dari.stop();
  }
}, 60_000);

test("a connection deleted while the user was in the popup ends the new grant", async () => {
  const link = await startDariLink({ linkPlans: ["openai_codex"] });
  try {
    const { id } = (await (await link.connect()).json()) as { id: string };
    const store = link.vault.credentials;
    // The user disconnected SelfBench on Dari, so Connect with Dari makes a new grant.
    const first = readDariLinkSecret((await store.secret(link.orgId, id))?.value ?? "");
    await revoke({ ...link.dari.app, token: first?.refreshToken ?? "" });
    const token = (await (
      await link.server.request("/api/orgs/avyay/credentials/dari-link/token", {
        method: "POST",
        body: "{}",
      })
    ).json()) as { gatewayUrl: string; linkToken: string };
    const { message } = await link.dari.approve(
      `${token.gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(token.linkToken)}&response_mode=web_message`,
    );
    const live = async () =>
      (
        (await (
          await fetch(`${link.dari.baseUrl}/v1/link/grants`, {
            headers: { authorization: `Bearer ${link.dari.gatewayKey}` },
          })
        ).json()) as { grants: { revoked_at?: string | null }[] }
      ).grants.filter((grant) => !grant.revoked_at).length;
    const before = await live();
    const deleting = {
      ...link.vault,
      credentials: {
        ...store,
        renew: async (...args: Parameters<typeof store.renew>) => {
          await store.remove(args[0], args[1]);
          return store.renew(...args);
        },
      },
    };
    await expect(
      connectDari(deleting, link.orgId, link.app, { code: message.code ?? "" }),
    ).rejects.toThrow("The Dari connection was deleted");
    expect(await live()).toBe(before - 1);
  } finally {
    await link.server.close();
    await link.dari.stop();
  }
}, 60_000);

describe("kept sign-ins", () => {
  const plan = (token: string, expires: string) => ({
    kind: "openai_codex" as const,
    access_token: token,
    refresh_token: `r-${token}`,
    expires_at: expires,
  });
  const early = "2026-12-10T10:00:00.000Z";
  const late = "2026-12-10T20:00:00.000Z";

  test("a save keeps whichever sign-in expires later, and drops plans Dari dropped", () => {
    const stored = encodeCredentials({ a: plan("newer", late), gone: plan("x", late) });
    const next = encodeCredentials({ a: plan("older", early), b: plan("b", early) });
    expect(decodeCredentials(mergeKept(stored, next) ?? "")).toEqual({
      a: plan("newer", late),
      b: plan("b", early),
    });
  });

  test("a code exchange adds the new plans' sign-ins to those held for plans still on the grant", () => {
    const stored = encodeCredentials({ a: plan("a", late), removed: plan("r", late) });
    const added = encodeCredentials({ b: plan("b", early) });
    const onGrant = new Set(["a", "b"]);
    expect(Object.keys(decodeCredentials(mergeKept(stored, added, onGrant) ?? ""))).toEqual([
      "a",
      "b",
    ]);
    expect(Object.keys(decodeCredentials(mergeKept(stored, undefined, onGrant) ?? ""))).toEqual([
      "a",
    ]);
    expect(mergeKept(stored, undefined, new Set())).toBeUndefined();
  });

  test("SELFBENCH_DARI_LINK_KEEP reads modes in any case and leaves out unknown ones", () => {
    const env = {
      SELFBENCH_DARI_LINK_URL: "https://routing.dari.test",
      SELFBENCH_DARI_LINK_CLIENT_ID: "lnk_1",
      SELFBENCH_DARI_LINK_CLIENT_SECRET: "secret",
    };
    expect(dariLinkApp({ ...env, SELFBENCH_DARI_LINK_KEEP: "App, dari,devce" })?.keep).toEqual([
      "app",
      "dari",
    ]);
    expect(dariLinkApp({ ...env, SELFBENCH_DARI_LINK_KEEP: "nope" })?.keep).toBeUndefined();
  });
});
