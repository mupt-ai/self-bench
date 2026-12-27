import { z } from "zod";
import { signToken } from "../../lib/signed-token.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import { REVIEW_RUN_ACCESS_GRANT, type RunKey } from "./contracts.js";

export function reviewRunAccessClient(api: SandboxCallback) {
  const url = new URL("/api/review-run-access", api.url);
  return async (key: RunKey, snapshot: boolean, signal: AbortSignal) => {
    const result = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${signToken({ ...key, snapshot, expires: Date.now() + 60_000 }, api.secret, REVIEW_RUN_ACCESS_GRANT)}`,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!result.ok) throw new Error("Review access was lost.");
    return z
      .object({ ok: z.literal(true), token: z.string().min(1).optional() })
      .parse(await result.json());
  };
}
