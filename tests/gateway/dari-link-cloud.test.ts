import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { revoke } from "@mupt-ai/dari-gateway/link/client";
import { connectDari } from "../../src/gateway/dari-link/connect.js";
import { readDariLinkSecret } from "../../src/gateway/dari-link/connection.js";
import { dariLinkConnection } from "../../src/gateway/dari-link/link.js";
import { GPT, startDariLink } from "../support/dari-link.js";

describe("Dari Link cloud storage", () => {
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

  const sealed = async () =>
    readDariLinkSecret(
      (await link.vault.credentials.secret(link.orgId, credentialId))?.value ?? "",
    );

  test("Dari keeps the provider sign-in, not SelfBench", async () => {
    const secret = await sealed();
    expect(secret?.grant.plans.map((plan) => plan.kept_by)).toEqual(["dari"]);
    expect(secret?.credentials).toBeUndefined();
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
    expect((await original.grant()).grantId).toBeTruthy();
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
    expect(kept?.credentials).toBeUndefined();
    await expect(original.grant()).rejects.toMatchObject({ code: "not_linked" });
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

test.each(["device", "app", undefined])(
  "a legacy %s connection needs fresh cloud approval",
  async (kept_by) => {
    const link = await startDariLink({ linkPlans: ["openai_codex"] });
    try {
      const { id } = (await (await link.connect()).json()) as { id: string };
      const store = link.vault.credentials;
      const before = readDariLinkSecret((await store.secret(link.orgId, id))?.value ?? "");
      if (!before) throw new Error("Missing grant");
      await store.renew(link.orgId, id, () =>
        JSON.stringify({
          ...before,
          grant: {
            ...before.grant,
            plans: before.grant.plans.map((plan) => ({ ...plan, kept_by })),
          },
        }),
      );
      await expect(link.grants(link.orgId, id)).rejects.toThrow(/Update Plans/);
      const reconnected = await link.connect();
      expect(await reconnected.json()).toMatchObject({ id });
      const now = await (await link.grants(link.orgId, id)).grant();
      expect(now.grantId).not.toBe(before.grant.grantId);
      expect(now.plans.map((plan) => plan.kept_by)).toEqual(["dari"]);
    } finally {
      await link.server.close();
      await link.dari.stop();
    }
  },
  60_000,
);
