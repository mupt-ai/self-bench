/** Offline model adapter and paired replay. Fetch public history separately before inference. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { gradeReview } from "../../src/code-review/grading/index.js";
import type { ReviewCase } from "../../src/code-review/history/index.js";
import { runReview } from "../../src/code-review/runner.js";
import { materializeReviewSnapshot } from "../../src/code-review/snapshot/index.js";
import { inspectSnapshot } from "../../src/code-review/tools.js";

const endpoint = "http://127.0.0.1:11579/api";
const digest = "2590105c1e3ff8b0af8a47323af2ad954b1d4d547ff93b56ec765f9967d397cd";
const model = "qwen4:35b-a3b-q4_K_M";
const options = { num_ctx: 32768, num_predict: 1024, temperature: 0, seed: 42 };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const regrade = process.argv[3] === "--regrade";
const input = process.argv[2];
if (!input) throw Error("Provide a generated cohort JSON file");
const seeds: ReviewCase[] = JSON.parse(readFileSync(input, "utf8"));
const { models } = await (await fetch(`${endpoint}/tags`, { redirect: "error" })).json();
if (!models.some((m: { name: string; digest: string }) => m.name === model && m.digest === digest))
  throw Error("Missing pinned local model");

for (const seed of seeds) {
  const snapshot = await materializeReviewSnapshot(seed, {});
  const order = ["agent", "agent-plus"] as const;
  for (const context of parseInt(seed.id.charAt(0), 16) % 2 ? [...order].reverse() : order) {
    const calls: unknown[] = [];
    let pending: string | undefined;
    async function complete(prompt: string, role: "judge" | "reviewer") {
      if (
        role === "reviewer" &&
        (!prompt.includes(snapshot.diff) || (pending && !prompt.includes(pending)))
      )
        throw Error("Missing diff or tool result");
      const start = performance.now();
      const response = await fetch(`${endpoint}/chat`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          think: false,
          stream: false,
          format: "json",
          options,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(240000),
      });
      if (!response.ok) throw Error(`Local chat: ${response.status}`);
      const { message, done_reason, prompt_eval_count, eval_count } = await response.json();
      const text = message.content;
      const result = role === "reviewer" ? inspectSnapshot(snapshot.files, text) : undefined;
      pending = result === undefined ? undefined : JSON.stringify(result.slice(0, 6000));
      calls.push({
        role,
        text,
        ms: Math.round(performance.now() - start),
        promptHash: hash(prompt),
        resultHash: pending ? hash(pending) : null,
        done_reason,
        prompt_eval_count,
        eval_count,
      });
      if (prompt_eval_count >= options.num_ctx - options.num_predict) throw Error("Context limit");
      return text;
    }
    const start = performance.now();
    let score: Awaited<ReturnType<typeof gradeReview>> | undefined;
    let error: string | undefined;
    try {
      if (regrade) {
        const prior = JSON.parse(readFileSync(`${seed.id}-${context}.json`, "utf8"));
        if (
          prior.diffSha256 !== hash(snapshot.diff) ||
          JSON.stringify(prior.seed) !== JSON.stringify(seed)
        )
          throw Error("Review inputs changed");
        const solver = prior.calls.filter((c: { role: string }) => c.role === "reviewer");
        score = await gradeReview({
          bugs: seed.bugs,
          diff: snapshot.diff,
          raw: solver.at(-1).text,
          costUsd: 0,
          latencyMs:
            prior.score?.latencyMs ??
            solver.reduce((sum: number, c: { ms: number }) => sum + c.ms, 0),
          judge: (p) => complete(p, "judge"),
        });
      } else
        score = await runReview({
          seed,
          snapshot,
          context,
          reviewer: async (p) => ({ text: await complete(p, "reviewer"), costUsd: 0 }),
          judge: (p) => complete(p, "judge"),
        });
    } catch (e) {
      error = String(e);
    }
    const wallMs = Math.round(performance.now() - start);
    writeFileSync(
      `${regrade ? "regrade-" : ""}${seed.id}-${context}.json`,
      JSON.stringify(
        {
          seed,
          context,
          digest,
          options,
          diffSha256: hash(snapshot.diff),
          calls,
          wallMs,
          score,
          error,
        },
        null,
        2,
      ),
      { flag: "wx", mode: 0o600 },
    );
    console.log(
      seed.id,
      context,
      calls.length,
      wallMs,
      score?.matched,
      score?.findings.length,
      error,
    );
  }
}
