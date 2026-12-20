import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { buffer, json } from "node:stream/consumers";
import { Context } from "@temporalio/activity";
import { Reject } from "../../code-review/history/github.js";
import { addCandidate, type ReviewCase } from "../../code-review/history/index.js";
import { reviewStore } from "../../code-review/store.js";
import { signToken } from "../../lib/signed-token.js";
import type { WorkerContext } from "../../temporal/worker-context.js";
import { type Key, regressionJob } from "./job.js";
import { type Phase, phases, type Report, regressionImage, replay, verified } from "./replay.js";

// One deadline for all four downloads and containers, not a per-phase cutoff.
function activitySignal() {
  const { cancellationSignal, info } = Context.current();
  return AbortSignal.any([cancellationSignal, AbortSignal.timeout(info.startToCloseTimeoutMs)]);
}

export function regressionActivities({ vault, artifacts, sandboxApi }: WorkerContext) {
  function store(key: Key) {
    if (!vault) throw new Error("No vault");
    return regressionJob(vault, key);
  }
  async function source(key: Key, pull?: number, phase?: Phase, signal = activitySignal()) {
    if (!sandboxApi) throw new Error("No callback URL");
    const grant = signToken(
      { ...key, pull, phase, expires: Date.now() + 60000 },
      sandboxApi.secret,
      "review-source",
    );
    // Snapshot preparation can exceed fetch's default headers timeout. Use the
    // activity budget instead. Node's request never follows token-bearing redirects.
    const url = new URL(`${sandboxApi.url.replace(/\/$/, "")}/api/review-source`);
    const request = url.protocol === "https:" ? https : http;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      request(
        url,
        { method: "POST", headers: { authorization: `Bearer ${grant}` }, signal },
        resolve,
      )
        .on("error", reject)
        .end();
    });
    if (res.statusCode !== 200 || (phase && res.headers["content-type"] !== "application/gzip")) {
      res.destroy();
      throw new Error("Could not load regression source");
    }
    return res;
  }
  return {
    async discoverReviewFixes(key: Key): Promise<number[]> {
      const data = (await json(await source(key))) as { numbers: number[] };
      if (!Array.isArray(data.numbers)) throw new Error("Discovery failed");
      return data.numbers;
    },
    async traceReviewFix(key: Key, pull: number): Promise<string | null> {
      const data = (await json(await source(key, pull))) as { ok?: boolean; rejected?: string };
      return data.ok ? null : (data.rejected ?? "Trace failed");
    },
    async verifyReviewFix(key: Key, pull: number): Promise<string | null> {
      const context = Context.current();
      const image = regressionImage();
      const signal = activitySignal();
      const beat = setInterval(() => context.heartbeat(), 10000);
      try {
        const records = store(key);
        const { value: job, version } = await records.read();
        const plan = job.plan;
        if (!plan || plan.candidate.proof.fixPullNumber !== pull)
          throw new Error("Missing regression plan");
        if (job.verified.some((c) => c.proof.fixPullNumber === pull)) return null;
        const reports = {} as Record<Phase, Report>;
        for (const phase of phases) {
          context.heartbeat();
          const bytes = await buffer(await source(key, pull, phase, signal));
          reports[phase] = await replay(bytes, plan, image, signal);
        }
        job.verified.push(verified(plan, reports, image));
        await records.write(job, version);
        return null;
      } catch (error) {
        if (error instanceof Reject) return error.message;
        throw error;
      } finally {
        clearInterval(beat);
      }
    },
    async publishReviewFixes(key: Key) {
      const { value: job } = await store(key).read();
      const cases = new Map<string, ReviewCase>();
      for (const candidate of job.verified) addCandidate(cases, job.repository, candidate);
      const save = reviewStore(artifacts, key.orgId, key.repoId);
      return Promise.all([...cases.values()].map(async (seed) => (await save.saveCase(seed)).id));
    },
    async clearReviewFixes(key: Key) {
      await store(key).destroy();
    },
  };
}
