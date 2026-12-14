import { describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { LinkError } from "@mupt-ai/dari-gateway/link/client";
import { forwardDariJudge } from "../../src/gateway/dari-link/judge.js";
import {
  type DariLinkGrants,
  dariUnavailable,
  recordDariLinkUsage,
} from "../../src/gateway/dari-link/link.js";
import type { GatewayUsage } from "../../src/gateway/platform.js";
import type { TrialKey } from "../../src/gateway/trial-key.js";

// Dari failing mid-call, injected below the grant: the usage read is a GET and is retried a few
// times; a judge's forwarded call is a paid POST and is never sent twice.

const REPORT = {
  requests: 1,
  errors: 0,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  completeThrough: null,
  byModel: [
    {
      model: "openai/gpt-6.1-sol",
      thinking: "low",
      requests: 1,
      errors: 0,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  ],
};

const unavailable = () => new LinkError("error", "Dari Link request failed with status 503.", 503);
const socketClosed = () =>
  Object.assign(new Error("The socket connection was closed unexpectedly."), {
    code: "ECONNRESET",
  });

/** Grants whose connection answers each call with the next outcome. */
function faultyGrants(outcomes: Array<() => unknown>, method: "usage" | "forward") {
  const calls: unknown[][] = [];
  const grants = (async () => ({
    [method]: async (...args: unknown[]) => {
      calls.push(args);
      const outcome = outcomes[calls.length - 1]?.();
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  })) as unknown as DariLinkGrants;
  return { grants, calls };
}

async function record(grants: DariLinkGrants) {
  const rows: GatewayUsage[] = [];
  const error = await recordDariLinkUsage(
    grants,
    { orgId: 1, credentialId: "cred", tags: { trial: "run/0" } },
    { record: async (row) => void rows.push(row) },
  ).catch((caught: unknown) => caught);
  return { rows, error };
}

describe("Dari Link faults", () => {
  test("a usage read that meets a 503 or a dropped connection is read again, and recorded once", async () => {
    const { grants, calls } = faultyGrants([unavailable, socketClosed, () => REPORT], "usage");
    const { rows, error } = await record(grants);
    expect(error).toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestId: "dari-link:run/0:openai/gpt-6.1-sol:low" });
  }, 10_000);

  test("a usage read that keeps failing stops after three tries, records nothing, and throws", async () => {
    const { grants, calls } = faultyGrants(
      [unavailable, unavailable, unavailable, () => REPORT],
      "usage",
    );
    const { rows, error } = await record(grants);
    expect(error).toBeInstanceOf(LinkError);
    expect((error as LinkError).status).toBe(503);
    expect(calls).toHaveLength(3);
    expect(rows).toHaveLength(0);
  }, 10_000);

  test("Dari's refusal of a usage read is not retried", async () => {
    const revoked = () => new LinkError("grant_revoked", "Revoked", 401);
    const { grants, calls } = faultyGrants([revoked, () => REPORT], "usage");
    const { rows, error } = await record(grants);
    expect((error as LinkError).code).toBe("grant_revoked");
    expect(calls).toHaveLength(1);
    expect(rows).toHaveLength(0);
  });

  test("the failures Bun's own fetch reports, refused and reset, count as transient", async () => {
    const refused = await fetch("http://127.0.0.1:1/").catch((error: unknown) => error);
    const reset = createServer((socket) => socket.destroy()).listen(0);
    const port = (reset.address() as AddressInfo).port;
    const dropped = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" }).catch(
      (error: unknown) => error,
    );
    reset.close();
    expect(dariUnavailable(refused)).toBe(true);
    expect(dariUnavailable(dropped)).toBe(true);
  });

  test("only unavailability and dropped connections count as transient", () => {
    expect(dariUnavailable(unavailable())).toBe(true);
    expect(dariUnavailable(socketClosed())).toBe(true);
    expect(dariUnavailable(new LinkError("error", "Bad request", 400))).toBe(false);
    expect(dariUnavailable(new DOMException("Aborted", "AbortError"))).toBe(false);
    expect(dariUnavailable(new TypeError("payload.by_model is undefined"))).toBe(false);
  });

  const key = {
    orgId: 1,
    tags: { run: "run", trial: "run/0", harness: "codex" },
    judge: { credentialId: "cred", provider: "dari-link" },
  } as unknown as TrialKey & { judge: NonNullable<TrialKey["judge"]> };
  const judgeCall = (signal?: AbortSignal) =>
    new Request("http://gateway/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "1+1?" }),
      ...(signal ? { signal } : {}),
    });

  test("a judge call whose connection to Dari drops answers 502 once, is reported, and is never resent", async () => {
    const { grants, calls } = faultyGrants([socketClosed, () => new Response("{}")], "forward");
    const reported: unknown[] = [];
    const answer = await forwardDariJudge(grants, key, judgeCall(), (error) =>
      reported.push(error),
    );
    expect(answer.status).toBe(502);
    expect(await answer.json()).toMatchObject({ error: { code: "dari_link_unreachable" } });
    expect(calls).toHaveLength(1);
    expect(reported).toHaveLength(1);
  });

  test("a judge that hung up is not answered or reported as Dari's failure", async () => {
    const abort = new AbortController();
    abort.abort();
    const { grants } = faultyGrants([socketClosed], "forward");
    const reported: unknown[] = [];
    const outcome = await forwardDariJudge(grants, key, judgeCall(abort.signal), (error) =>
      reported.push(error),
    ).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect(reported).toHaveLength(0);
  });

  test("Dari's own 503 to a judge call passes through as Dari sent it", async () => {
    const { grants, calls } = faultyGrants(
      [() => new Response('{"error":"busy"}', { status: 503 })],
      "forward",
    );
    const answer = await forwardDariJudge(grants, key, judgeCall());
    expect(answer.status).toBe(503);
    expect(calls).toHaveLength(1);
  });
});
