import type { IncomingMessage, ServerResponse } from "node:http";
import { createEmbeddedGateway } from "@mupt-ai/dari-gateway";
import {
  providerModelBody,
  serveEmbeddedNode,
  withoutEffort,
  withoutProviderNetworkTools,
} from "@mupt-ai/dari-gateway/http/embedded_node";
import { GATEWAY_PATH } from "./connection.js";
import { DARI_LINK_JUDGE, forwardDariJudge } from "./dari-link/judge.js";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "./platform.js";
import { readTrialKey, type TrialKey } from "./trial-key.js";

/**
 * The model gateway every trial's agent calls, served by the API under GATEWAY_PATH. Returns a
 * handler that answers the request and resolves true when the path is the gateway's.
 */
export function gatewayRoute(deps: SelfBenchGatewayDeps) {
  const handle = createEmbeddedGateway(selfBenchOptions(deps));
  return async (request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean> => {
    const { authorization, "x-api-key": apiKey, "x-goog-api-key": googleKey } = request.headers;
    const token = authorization ? /^Bearer\s+(\S+)/i.exec(authorization)?.[1] : apiKey || googleKey;
    const key = readTrialKey(String(token), deps.secret);
    return serveEmbeddedNode(request, response, {
      url,
      mountPath: GATEWAY_PATH,
      beforeRequest: async () => {
        if (!authorization && apiKey && googleKey && apiKey !== googleKey)
          return Response.json(
            { error: { message: "Conflicting gateway keys." } },
            { status: 401 },
          );
        const refused = key && (await deps.checkSpendCap?.(key));
        if (refused)
          return Response.json(
            { error: { type: "spend_cap_exceeded", code: "spend_cap_exceeded", message: refused } },
            { status: 402, headers: { "content-type": "application/json; charset=utf-8" } },
          );
      },
      rewriteBody: (payload) => callBody(payload, key),
      handle: (call) =>
        key?.judge?.provider === DARI_LINK_JUDGE
          ? forwardDariJudge(deps.dariLink, { ...key, judge: key.judge }, call)
          : handle(call),
    });
  };
}

function callBody(payload: Record<string, unknown>, key: TrialKey | undefined) {
  // Judges too: an agent holding a judge's key could otherwise ask for search through it.
  let served = key?.webTools ? payload : withoutProviderNetworkTools(payload);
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
