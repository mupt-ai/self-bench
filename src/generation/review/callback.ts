import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { json } from "node:stream/consumers";
import { Context } from "@temporalio/activity";
import { z } from "zod";
import { FIX_SCAN_LIMIT, VALIDATION_BATCH_LIMIT } from "../../code-review/validation/contracts.js";
import { signToken } from "../../lib/signed-token.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import type { ReviewSourcePort } from "./port.js";
import { DATASET_GRANT, type DatasetKey } from "./types.js";

/** The activity's own deadline: its cancellation, or its start-to-close timeout, whichever is first. */
function activitySignal() {
  const { cancellationSignal, info } = Context.current();
  return AbortSignal.any([cancellationSignal, AbortSignal.timeout(info.startToCloseTimeoutMs)]);
}

const pull = z.int().positive();
const scan = z.object({
  fixes: z.array(pull).max(FIX_SCAN_LIMIT),
  limit: z.int().min(1).max(VALIDATION_BATCH_LIMIT),
});
const step = <T extends z.ZodRawShape>(ok: T) =>
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), ...ok }),
    z.object({ status: z.literal("rejected"), reason: z.string().min(1).max(500) }),
    z.object({ status: z.literal("failed") }),
    z.object({ status: z.literal("stopped") }),
  ]);
const traced = step({ original: pull });
const generated = step({});

/**
 * The worker's side of the port: one POST per call to the API, carrying a grant that names the
 * dataset, the operation and the PR. Node's request, not fetch, so a slow GitHub history call can
 * use the activity's whole budget. Redirects are not followed, so the grant never leaves the API.
 */
export function reviewCallback(api: SandboxCallback): ReviewSourcePort {
  async function call(key: DatasetKey, op: string, args: Record<string, unknown>) {
    const grant = signToken(
      { ...key, op, ...args, expires: Date.now() + 60000 },
      api.secret,
      DATASET_GRANT,
    );
    const url = new URL(`${api.url.replace(/\/$/, "")}/api/review-dataset`);
    const request = url.protocol === "https:" ? https : http;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      request(
        url,
        { method: "POST", headers: { authorization: `Bearer ${grant}` }, signal: activitySignal() },
        resolve,
      )
        .on("error", reject)
        .end();
    });
    if (res.statusCode !== 200) {
      res.destroy();
      throw new Error(`Review dataset ${op} failed`);
    }
    return res;
  }
  return {
    discover: async (key) => scan.parse(await json(await call(key, "discover", {}))),
    trace: async (key, fix) => traced.parse(await json(await call(key, "trace", { fix }))),
    generate: async (key, pull, fixes) =>
      generated.parse(await json(await call(key, "generate", { pull, fixes }))),
    async authorizePublish(key) {
      z.object({ ok: z.literal(true) }).parse(await json(await call(key, "authorize-publish", {})));
    },
  };
}
