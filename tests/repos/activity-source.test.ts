import { expect, test } from "bun:test";
import type { Client } from "@temporalio/client";
import { activitySource } from "../../src/api/activity.js";

test("activity shares a scan, skips child tasks and idle reviews, and retains jobs on partial failure", async () => {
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
        yield { type: "selfBenchValidationBenchDatasetWorkflow", workflowId: "review", startTime };
        yield { type: "selfBenchValidationBenchDatasetWorkflow", workflowId: "lost", startTime };
      },
      getHandle: (id: string) => ({
        query: async () => {
          if (id === "lost") throw new Error("unavailable");
          return { phase: "awaiting" };
        },
      }),
    },
  } as unknown as Client;
  const source = activitySource(client);
  const [first, second] = await Promise.all([source(), source()]);
  expect(scans).toBe(1);
  expect(first).toEqual(second);
  expect(first.incomplete).toBe(true);
  expect(first.workflows.map((w) => w.id)).toEqual(["batch", "single"]);
});
