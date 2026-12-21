import type { IncomingMessage, ServerResponse } from "node:http";
import { createGateway } from "@mupt-ai/dari-gateway";
import {
  providerModelBody,
  serveNode,
  withoutEffort,
  withoutProviderNetworkTools,
} from "@mupt-ai/dari-gateway/node";
import { GATEWAY_PATH } from "./connection.js";
import { DARI_LINK_JUDGE, forwardDariJudge } from "./dari-link/judge.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "./platform.js";
import { readTrialKey, type TrialKey } from "./trial-key.js";

/**
 * The model gateway every trial's agent calls, served by the API under GATEWAY_PATH. Returns a
 * handler that answers the request and resolves true when the path is the gateway's.
 */
export function gatewayRoute(deps: SelfBenchGatewayDeps) {
  const gateway = createGateway(selfBenchOptions(deps));
  return async (request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean> => {
    const key = requestKey(request.headers, deps.secret);
    return serveNode(request, response, {
      url,
      mountPath: GATEWAY_PATH,
      beforeRequest: async () => {
        if (!key)
          return Response.json(
            { error: { message: "Missing, invalid or conflicting gateway key." } },
            { status: 401 },
          );
        const refused = await deps.checkSpendCap?.(key);
        if (refused)
          return Response.json(
            { error: { type: "spend_cap_exceeded", code: "spend_cap_exceeded", message: refused } },
            { status: 402, headers: { "content-type": "application/json; charset=utf-8" } },
          );
      },
      rewriteBody: (payload) => callBody(payload, key),
      handle: async (call) =>
        key?.subscription || key?.judge?.subscription
          ? (deps.subscription?.(key, call) ?? new Response(null, { status: 403 }))
          : key?.judge?.provider === DARI_LINK_JUDGE
            ? forwardDariJudge(deps.dariLink, { ...key, judge: key.judge }, call, deps.captureError)
            : gateway.fetch(call),
    });
  };
}

// Policy and protocol handlers must see the same signed key. Some SDKs repeat it.
function requestKey(headers: IncomingMessage["headers"], secret: string) {
  const { authorization, "x-api-key": apiKey, "x-goog-api-key": googleKey } = headers;
  const bearer =
    authorization === undefined ? undefined : /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  if (authorization !== undefined && !bearer) return;
  const tokens = new Set([bearer, apiKey, googleKey].filter((value) => value !== undefined));
  const [token] = tokens;
  if (tokens.size === 1 && typeof token === "string") return readTrialKey(token, secret);
}

function callBody(payload: Record<string, unknown>, key: TrialKey | undefined) {
  // Judges too: an agent holding a judge's key could otherwise ask for search through it.
  let served = key?.webTools ? payload : withoutProviderNetworkTools(payload);
  if (key?.subscription && key.thinking && key.tags.harness === "codex") {
    const reasoning = typeof served.reasoning === "object" ? served.reasoning : {};
    served = { ...served, reasoning: { ...reasoning, effort: key.thinking } };
  }
  // Link resolves model aliases against the grant, not a single provider.
  if (key?.judge && key.judge.provider !== DARI_LINK_JUDGE)
    served = providerModelBody(served, key.judge.provider);
  else if (
    key?.endpointEffort ||
    (key?.subagent && served.model === `dari/model/${key.subagent.model}`)
  )
    served = withoutEffort(served);
  return served;
}
