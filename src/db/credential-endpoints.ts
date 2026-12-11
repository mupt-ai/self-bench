import { BadRequestError } from "../lib/http-error.js";
import type { CredentialDraft } from "./credentials.js";

/** Dari's routing host; a credential may name one of its routers instead of the default. */
const DARI_HOST = "https://routing.dari.dev";

function parseEndpointUrl(endpoint: string): URL {
  try {
    return new URL(endpoint);
  } catch {
    throw new BadRequestError("Invalid endpoint URL");
  }
}

/**
 * The Dari base URL a credential runs against: its default router (`/v1`) when the credential
 * names none, else the router it names, as `/rtr_…`. A URL copied from a request address keeps
 * only its router, since the harness appends the API method itself.
 */
export function dariEndpoint(endpoint?: string): string {
  const base = `${DARI_HOST}/v1`;
  if (!endpoint) return base;
  const url = parseEndpointUrl(endpoint);
  const path = url.pathname
    .replace(/\/(chat\/completions|completions|responses)$/, "")
    .replace(/\/+$/, "");
  if (
    `${url.protocol}//${url.host}` !== DARI_HOST ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new BadRequestError("A Dari router URL must be on routing.dari.dev");
  if (path === "" || path === "/v1") return base;
  const router = path.slice(1);
  if (router.includes("/") || !/^[A-Za-z0-9_-]+$/.test(router))
    throw new BadRequestError("Use routing.dari.dev/<router_id>, without an API method");
  return `${DARI_HOST}/${router}`;
}

/** The router a Dari credential names (`rtr_…`), or undefined for the default router. */
export function dariRouterId(endpoint?: string | null): string | undefined {
  const path = new URL(dariEndpoint(endpoint ?? undefined)).pathname.slice(1);
  return path === "v1" ? undefined : path;
}

/**
 * The hosts custom endpoints may use, from `SELFBENCH_CUSTOM_MODEL_HOSTS`: a bare hostname allows
 * HTTPS on 443, and `host:port` that port alone (a LiteLLM proxy on `litellm.corp:4000`).
 */
function customModelHosts(env: NodeJS.ProcessEnv): string[] {
  return (env.SELFBENCH_CUSTOM_MODEL_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase().replace(/:443$/, ""))
    .filter(Boolean);
}

export function validateEndpoint(endpoint: string, env: NodeJS.ProcessEnv): string {
  const url = parseEndpointUrl(endpoint);
  // `host` carries the port unless it is HTTPS's own, so each allowed entry admits one port.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !customModelHosts(env).includes(url.host)
  )
    throw new BadRequestError("Custom endpoint must use HTTPS on an operator-approved hostname");
  return url.toString().replace(/\/$/, "");
}

/**
 * The endpoint a credential is saved with, as its kind reads it: a Dari credential's router, or a
 * custom endpoint on an operator-approved host. Other kinds keep none.
 */
export function credentialEndpoint(
  parsed: Pick<CredentialDraft, "kind" | "endpoint">,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (parsed.kind === "dari") return parsed.endpoint ? dariEndpoint(parsed.endpoint) : undefined;
  return parsed.endpoint ? validateEndpoint(parsed.endpoint, env) : undefined;
}
