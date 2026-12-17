import { expect, test } from "bun:test";
import { callback, checkSetup, plans } from "../support/link-setup.js";

const issuer = "http://127.0.0.1:12345";
const redirectUri = "https://bench.test/api/dari-link/callback";
const app = { clientId: "test", clientSecret: "synthetic", gatewayUrl: issuer, redirectUri };

test("only a public origin is needed, never a hand-edited callback", () => {
  expect(callback("https://bench.test/")).toBe(redirectUri);
  for (const bad of [
    "http://bench.test",
    "https://user:password@bench.test",
    "https://bench.test/?access",
    "https://bench.test/path",
    "https://bench.test/#other",
  ])
    expect(() => callback(bad)).toThrow();
});

test("a changed issuer or callback stops setup before Basic authentication", async () => {
  let requests = 0;
  const send = async () => {
    requests++;
    return new Response();
  };
  for (const changed of [
    { gatewayUrl: "http://127.0.0.1:54321" },
    { redirectUri: `${redirectUri}/` },
    { clientSecret: "" },
  ]) {
    await expect(checkSetup({ ...app, ...changed }, issuer, redirectUri, send)).rejects.toThrow();
  }
  const remote = "https://link.dari.dev";
  await expect(
    checkSetup({ ...app, gatewayUrl: remote }, remote, redirectUri, send),
  ).rejects.toThrow();
  expect(requests).toBe(0);
});

test("check requires exact restricted synthetic registration and both pins", async () => {
  const ok = {
    issuer,
    client_id: app.clientId,
    redirect_uri: redirectUri,
    registration: "restricted",
    keep_modes: ["dari"],
    inference: "cloud",
    plan_pins: plans,
    synthetic: true,
  };
  function check(change: Record<string, unknown>, status = 200) {
    return checkSetup(app, issuer, redirectUri, async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe(`${issuer}/v1/link/check`);
      expect(request.redirect).toBe("error");
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe(`Basic ${btoa("test:synthetic")}`);
      expect(await request.json()).toEqual({ issuer, redirect_uri: redirectUri });
      return Response.json({ ...ok, ...change }, { status });
    });
  }
  await check({});
  for (const change of [
    { issuer: "https://other.test" },
    { client_id: "other" },
    { redirect_uri: `${redirectUri}/` },
    { registration: "open" },
    { keep_modes: ["dari", "app"] },
    { inference: "both" },
    { plan_pins: [] },
    { plan_pins: [...plans, "api_key"] },
    { plan_pins: [plans[0], plans[0]] },
    { synthetic: false },
  ]) {
    await expect(check(change)).rejects.toThrow("not confirmed");
  }
  for (const status of [302, 401, 404, 500])
    await expect(check({ error: app.clientSecret }, status)).rejects.toThrow(
      "Restricted client verification failed",
    );
});
