import { errorResponse, HttpError } from "@mupt-ai/dari-gateway/http/errors";
import { LinkError } from "@mupt-ai/dari-gateway/link/client";

import type { TrialKey } from "../trial-key.js";
import { DARI_JUDGE_TAG, type DariLinkGrants, dariRefusal } from "./link.js";

// A task's LLM judge on a Dari connection. The judge's model is chosen by the task's code as it
// runs, and a child token must name its models up front, so the judge never holds a Dari token:
// it calls SelfBench's gateway on its trial key as any judge does, and the gateway, which holds
// the grant, forwards each call to the user's Dari for the model the call names. Dari refuses a
// model the grant cannot serve, a plan at its limit, or a revoked grant, and the judge gets that
// refusal as the call's error.

/** The credential kind (and a judge key's provider) of a Dari connection. */
export const DARI_LINK_JUDGE = "dari-link";

/**
 * One judge call on a Dari connection, forwarded to the user's Dari on the grant: `path` is the
 * call's path under the gateway (`/v1/chat/completions`, `/v1/messages`, …), which Dari serves at
 * the same path. Resolves to Dari's answer, or to the reason it could not be asked.
 */
export async function forwardDariJudge(
  grants: DariLinkGrants | undefined,
  key: TrialKey & { judge: NonNullable<TrialKey["judge"]> },
  call: {
    path: string;
    method: string;
    headers: [string, string][];
    body: Buffer | undefined;
    signal: AbortSignal;
  },
): Promise<Response> {
  let grant: Awaited<ReturnType<DariLinkGrants>>;
  if (call.method !== "POST")
    return errorResponse(new HttpError(405, "Judge requests require POST.", "invalid_request"));
  try {
    if (!grants) throw new LinkError("not_configured", "Dari Link is not configured", 503);
    grant = await grants(key.orgId, key.judge.credentialId);
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    return errorResponse(
      error.code === "not_configured"
        ? new HttpError(
            503,
            "Dari Link is not configured on this gateway.",
            "dari_link_unavailable",
          )
        : new HttpError(
            401,
            "The judge's Dari connection is gone. Connect again under Credentials.",
            "dari_link_unavailable",
          ),
    );
  }
  const { trial, ...tags } = key.tags;
  try {
    return await grant.forward(call.path, {
      headers: call.headers,
      signal: call.signal,
      body: call.body?.toString() ?? "",
      tags: { ...tags, ...(trial ? { [DARI_JUDGE_TAG]: trial } : {}) },
    });
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    const status = error.status >= 400 ? error.status : 502;
    return errorResponse(
      new HttpError(
        status,
        dariRefusal(error) ?? `Dari did not answer the judge: ${error.message}`,
        error.code,
      ),
    );
  }
}
