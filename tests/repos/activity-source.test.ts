import { expect, test } from "bun:test";
import type { Client } from "@temporalio/client";
import { activitySource } from "../../src/api/activity.js";

test("activity shares a scan and skips child tasks", async () => {
  let scans = 0;
  const startTime = new Date();
  const client = {
    connection: { withDeadline: (_: number, action: () => Promise<void>) => action() },
    workflow: {
      async *list() {
        scans++;
        yield {
          type: "selfBenchAuthorWorkflow",
          workflowId: "child",
          parentExecution: {},
          startTime,
        };
        yield { type: "selfBenchBatchWorkflow", workflowId: "batch", startTime };
        yield { type: "selfBenchAuthorWorkflow", workflowId: "single", startTime };
        yield {
          type: "selfBenchReviewBatchWorkflow",
          workflowId: "review",
          memo: { batch: "b1" },
          startTime,
        };
      },
    },
  } as unknown as Client;
  const source = activitySource(client);
  const [first, second] = await Promise.all([source(), source()]);
  expect(scans).toBe(1);
  expect(first).toEqual(second);
  expect(first.incomplete).toBe(false);
  expect(first.workflows.map((w) => w.id)).toEqual(["batch", "single", "review"]);
  expect(first.workflows.at(-1)?.jobId).toBe("b1");
});
