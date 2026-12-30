import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trialEvents } from "../src/evaluation/trials/events.js";
import { collectOutput, wholeTranscripts } from "../src/evaluation/trials/output.js";

test("capture precedes artifact and display clipping, retains no message or command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "events-"));
  try {
    const name = "solver/a/agent/trajectory.json";
    await mkdir(join(dir, "solver/a/agent"), { recursive: true });
    const call = {
      function_name: "Read",
      arguments: { file_path: "src/a.ts", command: "private" },
    };
    const steps = [
      {
        timestamp: "2026-01-01T00:00:00Z",
        tool_calls: Array(31).fill(call),
        message: "private".repeat(160000),
      },
      ...Array(501).fill({ metrics: { prompt_tokens: 12, completion_tokens: 2 } }),
    ];
    await writeFile(join(dir, name), JSON.stringify({ steps }));
    const files = await collectOutput(dir);
    const complete = new Set<string>();
    expect(trialEvents(files, complete).coverage).toBe("partial");
    const result = trialEvents(await wholeTranscripts(dir, files, complete), complete);
    expect(result.coverage).toBe("recorded");
    expect(result.events).toHaveLength(532);
    expect(result.events[30]).toEqual({
      kind: "tool",
      tool: "Read",
      path: "src/a.ts",
      at: "2026-01-01T00:00:00.000Z",
      signature: 0,
    });
    expect(result.events[31]).toEqual({ kind: "usage", promptTokens: 12, outputTokens: 2 });
    expect(JSON.stringify(result)).not.toContain("private");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("Pi preserves missing times, includes cache, and recovers final messages once", () => {
  const name = "agent/pi.txt";
  const messages = [
    {
      role: "assistant",
      timestamp: 1000,
      usage: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
    },
    { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path: "a" } }] },
  ];
  const text = JSON.stringify({ type: "agent_end", messages });
  const capture = (raw: string) => trialEvents(new Map([[name, raw]]), new Set([name]));
  expect(capture(text).events).toEqual([
    { kind: "usage", at: "1970-01-01T00:00:01.000Z", promptTokens: 6, outputTokens: 4 },
    { kind: "tool", tool: "edit", signature: 0, path: "a" },
  ]);
  expect(capture(`truncated\n${text}`).coverage).toBe("partial");
  expect(trialEvents(new Map(), new Set()).coverage).toBe("unknown");
});
