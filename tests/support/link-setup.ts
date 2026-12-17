import type { StubLinkApp } from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import { DARI_LINK_CALLBACK_PATH } from "../../src/gateway/dari-link/link.js";

export const plans = ["openai_codex", "anthropic_claude_code"] as const;

export function callback(origin: string) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.hostname.includes("*") ||
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    (origin !== url.origin && origin !== `${url.origin}/`)
  )
    throw Error("Expected a canonical HTTPS origin");
  return new URL(DARI_LINK_CALLBACK_PATH, url).href;
}

// Only the synthetic bootstrap knows the expected loopback issuer. Never discover an
// issuer from a client file, a response, an environment variable or a redirect.
export async function checkSetup(
  app: StubLinkApp,
  issuer: string,
  redirectUri: string,
  send: (input: string, init: RequestInit) => Promise<Response> = fetch,
) {
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(issuer) ||
    app.gatewayUrl !== issuer ||
    app.redirectUri !== redirectUri ||
    !app.clientId ||
    !app.clientSecret
  )
    throw Error("Unexpected fixture issuer, callback or client");
  const basic = Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64");
  const response = await send(`${issuer}/v1/link/check`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
    body: JSON.stringify({ issuer, redirect_uri: redirectUri }),
  });
  if (response.status !== 200) throw Error("Restricted client verification failed");
  const info = (await response.json()) as Record<string, unknown>;
  const pins = info.plan_pins;
  if (
    info.issuer !== issuer ||
    info.client_id !== app.clientId ||
    info.redirect_uri !== redirectUri ||
    info.synthetic !== true ||
    info.registration !== "restricted" ||
    info.inference !== "cloud" ||
    !Array.isArray(info.keep_modes) ||
    info.keep_modes.length !== 1 ||
    info.keep_modes[0] !== "dari" ||
    !Array.isArray(pins) ||
    pins.length !== plans.length ||
    !plans.every((p) => pins.includes(p))
  )
    throw Error("Restricted registration or plan pins not confirmed");
}
