import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createPrioritySelectorBackend, createRequestHandler } from "@mupt-ai/dari-gateway";
import { errorResponse, HttpError } from "@mupt-ai/dari-gateway/http/errors";
import { isRecord } from "../lib/util.js";
import { GATEWAY_PATH } from "./connection.js";
import { DARI_LINK_JUDGE, forwardDariJudge } from "./dari-link/judge.js";
import { type SelfBenchGatewayDeps, selfBenchPlatform } from "./platform.js";
import { withoutProviderTools } from "./provider-tools.js";
import { decodedBody } from "./request-body.js";
import { withServedModel } from "./served-model.js";
import { readTrialKey, type TrialKey } from "./trial-key.js";

/**
 * The model gateway every trial's agent calls, served by the API under GATEWAY_PATH. Returns a
 * handler that answers the request and resolves true when the path is the gateway's.
 */
export function gatewayRoute(deps: SelfBenchGatewayDeps) {
  // A strict router never runs a selector; the priority backend is the inert one.
  const handle = createRequestHandler({
    platform: selfBenchPlatform(deps),
    selectorBackend: createPrioritySelectorBackend(),
  });
  return async (request: IncomingMessage, url: URL, response: ServerResponse): Promise<boolean> => {
    if (url.pathname !== GATEWAY_PATH && !url.pathname.startsWith(`${GATEWAY_PATH}/`)) return false;
    const token = request.headers["x-api-key"] ?? request.headers.authorization?.slice(7) ?? "";
    const key = readTrialKey(String(token), deps.secret);
    // The whole exchange, through the stream's end when the call is recorded, reads the model the
    // provider's response names; a custom Messages endpoint gets adaptive thinking (served-model.ts).
    await withServedModel(() => serve(request, url, response, key), {
      adaptiveThinking: key?.api === "anthropic-messages",
    });
    return true;
  };

  async function serve(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    key: TrialKey | undefined,
  ) {
    if (key && deps.checkSpendCap) {
      const refused = await deps.checkSpendCap(key);
      if (refused) {
        request.resume();
        const body = JSON.stringify({
          error: { type: "spend_cap_exceeded", code: "spend_cap_exceeded", message: refused },
        });
        response.writeHead(402, { "content-type": "application/json; charset=utf-8" });
        response.end(body);
        return;
      }
    }
    const target = new URL(url.pathname.slice(GATEWAY_PATH.length) || "/", url);
    target.search = url.search;
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    const answer = await answerCall(request, target, key, abort.signal);
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (!answer.body) response.end();
    else await pipeline(Readable.fromWeb(answer.body as unknown as NodeReadableStream), response);
  }

  async function answerCall(
    request: IncomingMessage,
    target: URL,
    key: TrialKey | undefined,
    signal: AbortSignal,
  ) {
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const headers = Object.entries(request.headers).flatMap(([name, value]) =>
      value === undefined ? [] : (Array.isArray(value) ? value : [value]).map((v) => [name, v]),
    ) as [string, string][];
    let body: Buffer | string | undefined;
    if (hasBody) {
      try {
        body = callBody(await decodedBody(request), key);
      } catch (error) {
        return errorResponse(
          error instanceof HttpError
            ? error
            : new HttpError(400, "Request body could not be decoded.", "invalid_request_error"),
        );
      }
    }
    const call = new Request(target, {
      method: request.method,
      // The body goes on decoded (request-body.ts): its old encoding and length no longer hold.
      headers: hasBody ? headers.filter(([name]) => !REWRITTEN.has(name.toLowerCase())) : headers,
      ...(hasBody ? { body, duplex: "half" } : {}),
      signal,
    } as RequestInit);
    return key?.judge?.provider === DARI_LINK_JUDGE
      ? forwardDariJudge(deps.dariLink, { ...key, judge: key.judge }, call)
      : handle(call);
  }
}

const REWRITTEN = new Set(["content-encoding", "content-length"]);

/**
 * The body the gateway serves for a call: without provider-side network tools (provider-tools.ts)
 * unless the trial's agent may use web tools; a judge's with its model named as the gateway names
 * it; and a solver's without a reasoning effort where the endpoint picks it. A body that is not a
 * JSON object goes on as it came, for the gateway to refuse.
 */
function callBody(raw: Buffer, key: TrialKey | undefined): Buffer | string {
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString());
  } catch {
    return raw;
  }
  if (!isRecord(payload)) return raw;
  // Judges too: an agent holding a judge's key could otherwise ask for search through it.
  let served = key?.webTools ? payload : withoutProviderTools(payload);
  // Link resolves model aliases against the grant, not a single provider.
  if (key?.judge && key.judge.provider !== DARI_LINK_JUDGE)
    served = judgeBody(served, key.judge.provider);
  else if (
    key?.endpointEffort ||
    (key?.subagent && served.model === `dari/model/${key.subagent.model}`)
  )
    served = withoutEffort(served);
  return served === payload ? raw : JSON.stringify(served);
}

/**
 * A harness's call without the reasoning effort it asks for, for an endpoint that picks its own:
 * Chat Completions' `reasoning_effort` and `reasoning`, Responses' `reasoning`, and Messages'
 * `thinking` and `output_config.effort`. A call for a trial's subagent model goes without it too:
 * the harness asks its subagents' model for the level it runs its own model at, which the subagent
 * model may not have, and a strict router refuses a call for a level its model lacks. Without one,
 * the gateway serves the subagent model at the level its key pins it to (platform.ts).
 */
function withoutEffort(payload: Record<string, unknown>): Record<string, unknown> {
  const {
    reasoning: _reasoning,
    reasoning_effort: _effort,
    thinking: _thinking,
    ...rest
  } = payload;
  if (isRecord(rest.output_config) && "effort" in rest.output_config) {
    const { effort: _outputEffort, ...kept } = rest.output_config;
    rest.output_config = kept;
  }
  return rest;
}

/**
 * A judge names its model as its provider's API would (`gpt-5-mini`, or `openai/gpt-5-mini`
 * through a library): the gateway serves the provider's models as `dari/model/<provider>/<id>`.
 */
function judgeBody(payload: Record<string, unknown>, provider: string): Record<string, unknown> {
  const model = payload.model;
  if (typeof model !== "string" || model.startsWith("dari/model/")) return payload;
  const id = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  return { ...payload, model: `dari/model/${provider}/${id}` };
}
