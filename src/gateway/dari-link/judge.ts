import { errorResponse, HttpError } from "@mupt-ai/dari-gateway/http/errors";
import { LinkError } from "@mupt-ai/dari-gateway/link/client";
import type { TrialKey } from "../trial-key.js";
import { DARI_JUDGE_TAG, type DariLinkGrants, dariRefusal } from "./link.js";

// The task chooses its judge model at runtime, so it gets a trial key, never a Link token.
export const DARI_LINK_JUDGE = "dari-link";

export async function forwardDariJudge(
  grants: DariLinkGrants | undefined,
  key: TrialKey & { judge: NonNullable<TrialKey["judge"]> },
  call: Request,
): Promise<Response> {
  if (call.method !== "POST")
    return errorResponse(new HttpError(405, "Judge requests require POST.", "invalid_request"));
  const { trial, ...tags } = key.tags;
  try {
    if (!grants)
      throw new LinkError("not_configured", "Dari Link is not configured on this gateway.", 503);
    const grant = await grants(key.orgId, key.judge.credentialId);
    const { pathname, search } = new URL(call.url);
    return await grant.forward(pathname + search, {
      // LinkConnection.forward copies only accept and the two Anthropic version/beta headers.
      headers: call.headers,
      signal: call.signal,
      body: await call.text(),
      tags: { ...tags, ...(trial ? { [DARI_JUDGE_TAG]: trial } : {}) },
    });
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    if (error.code === "not_configured" || error.code === "not_linked") {
      const message =
        error.code === "not_configured"
          ? error.message
          : "The judge's Dari connection is gone. Connect again under Credentials.";
      return errorResponse(new HttpError(error.status, message, "dari_link_unavailable"));
    }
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
