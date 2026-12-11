import { expect, test } from "bun:test";
import { trialLog } from "../src/evaluation/trials/output.js";

test("trial log orders sections for a reader and leaves out transcripts and duplicate job logs", () => {
  const trialText = "Selected strategy: _ModalDirect\nRunning command: codex exec\n";
  const log = trialLog(
    "Job Info\nTotal runtime: 11m 5s\n",
    new Map([
      ["solver/job.log", trialText],
      ["solver/task__1/trial.log", trialText],
      ["solver/task__1/agent/codex.txt", '{"type":"item.completed"}\n'],
      ["solver/task__1/agent/trajectory.json", "{}"],
      ["solver/task__1/verifier/test-stderr.txt", "warning\n"],
      ["solver/task__1/verifier/test-stdout.txt", "3 passed\n"],
    ]),
  );
  expect(log).toBe(
    [
      "--- Harbor output ---\nJob Info\nTotal runtime: 11m 5s",
      "--- solver/task__1/verifier/test-stdout.txt ---\n3 passed",
      "--- solver/task__1/verifier/test-stderr.txt ---\nwarning",
      "--- solver/task__1/trial.log ---\nSelected strategy: _ModalDirect\nRunning command: codex exec",
    ].join("\n\n"),
  );
  // Without a trial log (Harbor failed early), job.log is the only record and is kept.
  expect(trialLog("", new Map([["solver/job.log", "boom\n"]]))).toBe(
    "--- solver/job.log ---\nboom",
  );
});

test("one long section cannot evict the rest, and cuts start on a whole line", () => {
  const long = Array.from({ length: 20_000 }, (_, line) => `verifier line ${line}`).join("\n");
  const log = trialLog(
    "Harbor summary\n",
    new Map([
      ["solver/t/verifier/test-stdout.txt", long],
      ["solver/t/trial.log", "trial done\n"],
    ]),
  );
  expect(log.length).toBeLessThan(101_000);
  expect(log).toStartWith("--- Harbor output ---\nHarbor summary\n\n");
  expect(log).toEndWith("--- solver/t/trial.log ---\ntrial done");
  expect(log).toContain("verifier line 19999\n\n");
  expect(log).toMatch(/earlier characters omitted\]\nverifier line \d+\n/);
});
