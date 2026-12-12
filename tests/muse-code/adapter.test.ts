import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureMuseCodeCost } from "../../src/evaluation/cost/muse-code.js";
import { transcriptSteps } from "../../src/evaluation/trials/transcript.js";
import { finalizeAgentLogs } from "../../src/harnesses/native/trajectories.js";

/** A Muse session log as Muse Code writes it, records wrapped in a transaction included. */
function sessionLog(): string {
  const run = (event: object) => ({
    record_type: "event",
    payload_type: "runtime.session",
    payload: { kind: "run", run_id: "run-1", event },
  });
  const usage = (input: number, output: number, cached: number) => ({
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    cache_write_tokens: 0,
    cache_read_tokens: cached,
    reasoning_tokens: 10,
  });
  const records = [
    {
      record_type: "event",
      payload_type: "runtime.user_intent.accepted",
      payload: { refill_blocks: [{ kind: "text", text: "Count the lines in a.txt." }] },
    },
    run({ kind: "model_response_created", response_id: "resp-1" }),
    run({ kind: "reasoning_committed", response_id: "resp-1", text: "" }),
    run({ kind: "assistant_message_committed", response_id: "resp-1", text: "Counting." }),
    run({ kind: "model_completed", usage: usage(29_701, 187, 0), model: "muse-spark-1.3" }),
    run({
      kind: "assistant_tool_calls_committed",
      response_id: "resp-1",
      tool_calls: [{ call_id: "call-1", name: "bash", args: '{"command":"wc -l a.txt"}' }],
    }),
    run({ kind: "tool_result_batch_committed", results: [{ tool_call_id: "call-1", text: "1" }] }),
    run({ kind: "model_response_created", response_id: "resp-2" }),
    run({ kind: "assistant_message_committed", response_id: "resp-2", text: "1" }),
    run({ kind: "model_completed", usage: usage(30_038, 94, 29_425), model: "muse-spark-1.3" }),
  ];
  const [first, ...rest] = records;
  return [
    JSON.stringify({ retained_frame: "tx", children: [{ record_json: JSON.stringify(first) }] }),
    ...rest.map((record) => JSON.stringify(record)),
    "not json",
  ].join("\n");
}

test("a Muse session becomes ATIF trajectory, priced at Meta's list rates and shown as steps", async () => {
  const logs = await mkdtemp(join(tmpdir(), "muse-logs-"));
  try {
    const session = join(logs, "sessions/2026/10/12/session-1");
    await mkdir(join(session, "subagent/verify"), { recursive: true });
    await writeFile(join(session, "session.jsonl"), sessionLog());
    await writeFile(
      join(session, "subagent/verify/session.jsonl"),
      JSON.stringify({
        payload_type: "runtime.session",
        payload: {
          kind: "run",
          event: {
            kind: "model_completed",
            model: "muse-spark-1.3",
            usage: { input_tokens: 3_720, output_tokens: 970, cache_read_tokens: 0 },
          },
        },
      }),
    );
    const totals = await finalizeAgentLogs("muse-code", logs, "meta/muse-spark-1.3");
    expect(totals).toEqual({
      n_input_tokens: 29_701 + 30_038 + 3_720,
      n_cache_tokens: 29_425,
      n_output_tokens: 187 + 94 + 970,
    });
    const trajectory = await readFile(join(logs, "trajectory.json"), "utf8");
    const files = new Map([["solver/t/agent/trajectory.json", trajectory]]);
    expect(transcriptSteps(files)).toEqual([
      { id: "1", role: "user", text: "Count the lines in a.txt.", tools: [] },
      {
        id: "2",
        role: "agent",
        text: "Counting.",
        tools: [
          { id: "call-1", name: "bash", input: '{\n  "command": "wc -l a.txt"\n}', output: "1" },
        ],
      },
      { id: "3", role: "agent", text: "1", tools: [] },
    ]);
    const cost = measureMuseCodeCost(files, { agent_result: totals });
    expect(cost).toMatchObject({
      modelVerified: true,
      tokenUsage: { input: 29_701 + 613 + 3_720, output: 1_251, cacheRead: 29_425, cacheWrite: 0 },
    });
    expect(cost?.apiCostUsd).toBeCloseTo(
      ((29_701 + 613 + 3_720) * 1.25 + 1_251 * 4.25 + 29_425 * 0.15) / 1e6,
      10,
    );
  } finally {
    await rm(logs, { recursive: true, force: true });
  }
});
