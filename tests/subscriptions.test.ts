import { expect, test } from "bun:test";
import * as sdk from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import { plans, privateApp } from "../src/gateway/dari-link/private-app.js";
import { CLAUDE, GPT } from "./support/dari-link.js";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { callback } from "./support/link-setup.js";

const path = "/api/orgs/avyay/subscriptions";
const base = {
  SELFBENCH_PUBLIC_URL: "https://bench.test",
  SELFBENCH_SUBSCRIPTION_CLIENT_ID: "test",
  SELFBENCH_SUBSCRIPTION_CLIENT_SECRET: "test",
};
test("private connections require a dedicated canonical issuer and same-origin session", async () => {
  for (const issuer of [
    "https://link.dari.dev",
    "https://link.dari.dev.",
    "https://user@test",
    "https://test/path",
    "http://test",
    "https://test?other",
  ])
    expect(privateApp({ ...base, SELFBENCH_SUBSCRIPTION_GATEWAY: issuer })).toBeUndefined();
  const env = { ...base, SELFBENCH_SUBSCRIPTION_GATEWAY: "" };
  const site = await evaluationServer(undefined, {}, env);
  try {
    expect((await site.request(path)).status).toBe(404);
    expect(await (await site.request("/api/orgs/avyay/credentials")).json()).not.toHaveProperty(
      "subscriptions",
    );
    env.SELFBENCH_SUBSCRIPTION_GATEWAY = "https://bench.test";
    expect((await site.request(path, {}, null)).status).toBe(401);
    expect(
      (
        await site.request(path, {
          method: "POST",
          headers: { origin: "https://wrong.test" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await site.request(path, {
          method: "POST",
          body: JSON.stringify({ kind: plans[0], name: "Work", token: "test" }),
        })
      ).status,
    ).toBe(400);
  } finally {
    await site.close();
  }
});
test.skipIf(!("restrictedLinkVersion" in sdk))(
  "one owner chooses four private accounts and revokes only one",
  async () => {
    const g = await sdk.startStubGateway({
      ...{ restrictedLink: true, extraAccounts: true, keepModes: ["dari"], inference: "cloud" },
      redirectUri: callback(base.SELFBENCH_PUBLIC_URL),
      linkPlans: [...plans],
      keys: [],
      models: [CLAUDE, GPT],
    });
    const env = {
      ...base,
      SELFBENCH_SUBSCRIPTION_CLIENT_ID: g.app.clientId,
      SELFBENCH_SUBSCRIPTION_CLIENT_SECRET: g.app.clientSecret,
      SELFBENCH_SUBSCRIPTION_GATEWAY: g.app.gatewayUrl,
    };
    const site = await evaluationServer(undefined, {}, env);
    const post = (data: unknown) =>
      site.request(path, { method: "POST", body: JSON.stringify(data) });
    try {
      for (const [i, id] of g.linkPlanIds.entries()) {
        const config = await (
          await post({ kind: plans[i % 2], name: i < 2 ? "Personal" : "Work" })
        ).json();
        const url = new URL("/v1/link/authorize", config.gatewayUrl);
        url.search = new URLSearchParams({
          response_type: "code",
          scope: "route",
          client_id: config.clientId,
          redirect_uri: config.redirectUri,
          plans: config.plans.join(" "),
          keep: config.keep,
          code_challenge_method: "S256",
          code_challenge: config.codeChallenge,
          state: config.state,
          response_mode: "web_message",
        }).toString();
        const opts = { credentialIds: [id], deny: false };
        const {
          message: { state, code },
        } = await g.approve(url.href, opts);
        env.SELFBENCH_SUBSCRIPTION_CLIENT_ID = "different";
        expect((await post({ state, code })).status).toBe(403);
        env.SELFBENCH_SUBSCRIPTION_CLIENT_ID = g.app.clientId;
        expect((await post({ state, code })).status).toBe(200);
      }
      const rows = await (await site.request(path)).json();
      expect(rows).toHaveLength(4);
      const remove = rows[1].id;
      env.SELFBENCH_SUBSCRIPTION_GATEWAY = "https://wrong.invalid";
      expect(await (await site.request(path)).json()).toEqual([]);
      expect((await post({ remove })).status).toBe(403);
      env.SELFBENCH_SUBSCRIPTION_GATEWAY = g.app.gatewayUrl;
      expect(await (await post({ remove })).json()).toEqual([rows[0], rows[2], rows[3]]);
      expect(g.calls).toHaveLength(0);
    } finally {
      await site.close();
      await g.stop();
    }
  },
  30000,
);
