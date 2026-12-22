import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { buffer, json } from "node:stream/consumers";
import { Context } from "@temporalio/activity";
import { z } from "zod";
import { signToken } from "../../lib/signed-token.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import type { Phase } from "../regressions/replay.js";
import type { ReviewSourcePort } from "./port.js";
import { DATASET_GRANT, type DatasetKey, type DiscoverySource } from "./types.js";

/** The activity's own deadline: its cancellation, or its start-to-close timeout, whichever is first. */
function activitySignal() {
  const { cancellationSignal, info } = Context.current();
  return AbortSignal.any([cancellationSignal, AbortSignal.timeout(info.startToCloseTimeoutMs)]);
}

const gate = <T extends z.ZodType>(value: T) =>
  z.union([value, z.strictObject({ rejected: z.string().min(1).max(500) })]);
const pulls = z.array(z.int().positive()).max(200);
const candidates = z.array(z.custom<object>((v) => typeof v === "object" && v !== null)).max(50);
const plan = z.custom<object>((v) => typeof v === "object" && v !== null);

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
    async discover(key, source: DiscoverySource, scanLimit) {
      const res = await json(await call(key, "discover", { source, scanLimit }));
      const { numbers } = z.object({ numbers: pulls }).parse(res);
      return numbers.slice(0, scanLimit);
    },
    async reconstruct(key, pull) {
      const res = await json(await call(key, "reconstruct", { pull }));
      const parsed = gate(z.object({ candidates })).parse(res);
      return parsed as Awaited<ReturnType<ReviewSourcePort["reconstruct"]>>;
    },
    async trace(key, pull) {
      const res = await json(await call(key, "trace", { pull }));
      const parsed = gate(z.object({ plan })).parse(res);
      return parsed as Awaited<ReturnType<ReviewSourcePort["trace"]>>;
    },
    async validate(key, pull) {
      return gate(z.object({ ok: z.literal(true) })).parse(
        await json(await call(key, "validate", { pull })),
      );
    },
    async archive(key, pull, phase: Phase) {
      const res = await call(key, "archive", { pull, phase });
      if (res.headers["content-type"] !== "application/gzip") {
        res.destroy();
        throw new Error("Invalid replay archive");
      }
      return buffer(res);
    },
  };
}
