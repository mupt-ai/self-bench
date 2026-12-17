import { LinkError, type LinkGrant } from "@mupt-ai/dari-gateway/link/client";
import { DARI_LINK_CALLBACK_PATH } from "./link.js";
export const plans = ["openai_codex", "anthropic_claude_code"] as const;
export type Kind = (typeof plans)[number];
export type PrivateApp = {
  gatewayUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};
export function deny(): never {
  throw new LinkError("private_grant_denied", "Private subscription unavailable", 403);
}
// Separate registration: never repoint the workspace client or send an old grant to a new issuer.
export function privateApp(env: NodeJS.ProcessEnv): PrivateApp | undefined {
  const gatewayUrl = env.SELFBENCH_SUBSCRIPTION_GATEWAY;
  const clientId = env.SELFBENCH_SUBSCRIPTION_CLIENT_ID;
  const clientSecret = env.SELFBENCH_SUBSCRIPTION_CLIENT_SECRET;
  const origin = env.SELFBENCH_PUBLIC_URL;
  if (!gatewayUrl || !clientId || !clientSecret || !origin) return;
  try {
    const issuer = new URL(gatewayUrl),
      site = new URL(origin);
    if (
      issuer.origin !== gatewayUrl ||
      site.origin !== origin ||
      site.protocol !== "https:" ||
      site.hostname.includes("*") ||
      issuer.hostname.includes("*") ||
      issuer.hostname.replace(/\.$/, "") === "link.dari.dev" ||
      (issuer.protocol !== "https:" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(gatewayUrl))
    )
      return;
    return { gatewayUrl, clientId, clientSecret, redirectUri: origin + DARI_LINK_CALLBACK_PATH };
  } catch {
    return;
  }
}
export function binding({ gatewayUrl, clientId, redirectUri }: PrivateApp) {
  return { gatewayUrl, clientId, redirectUri };
}
export function matches(app: PrivateApp, expected: ReturnType<typeof binding>) {
  return (
    app.gatewayUrl === expected.gatewayUrl &&
    app.clientId === expected.clientId &&
    app.redirectUri === expected.redirectUri
  );
}
export function subscriptionPlan(grant: LinkGrant, kind: Kind) {
  const [plan] = grant.plans;
  if (kind !== "anthropic_claude_code" && kind !== "openai_codex") deny();
  const claude = kind === "anthropic_claude_code";
  if (
    grant.scope !== "route" ||
    grant.state !== "ready" ||
    grant.plans.length !== 1 ||
    !plan?.id ||
    plan.kind !== kind ||
    plan.state !== "ready" ||
    plan.device ||
    plan.kept_by !== "dari" ||
    plan.client !== (claude ? "claude_code" : null) ||
    plan.model_prefix ||
    !plan.models.length
  )
    deny();
  const prefix = claude ? "dari/model/anthropic/" : "dari/model/openai/";
  if (
    !plan.models.every((m) => m.id.startsWith(prefix)) ||
    (claude
      ? grant.models.length !== 0
      : !grant.models.length || !grant.models.every((m) => plan.models.some((p) => p.id === m.id)))
  )
    deny();
  return plan;
}

// Only restricted synthetic gateways may be used until live subscription custody is approved.
export async function checkSetup(
  app: PrivateApp,
  issuer: string,
  redirectUri: string,
  send: (input: string, init: RequestInit) => Promise<Response> = fetch,
) {
  if (
    !(issuer.startsWith("https://") || /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(issuer)) ||
    new URL(issuer).origin !== issuer ||
    new URL(issuer).hostname.includes("*") ||
    new URL(issuer).hostname.replace(/\.$/, "") === "link.dari.dev" ||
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
