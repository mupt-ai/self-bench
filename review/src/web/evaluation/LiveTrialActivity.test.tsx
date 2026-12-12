import { expect, test } from "bun:test";
import { act } from "react";
import { BASE, dialog, failedRun, open, setupTrialDialogTests } from "./trial-dialog-fixture";

setupTrialDialogTests();

test("an open trial updates its phase and actions without loading the archived transcript", async () => {
  const run = failedRun(true);
  run.status = "running";
  if (run.trials[0]) run.trials[0].status = "running";
  let phase = "preparing";
  let actions: string[] = [];
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!url.includes("?activity=1")) return answer(url, init);
    dialog.requests.push({ url });
    return Response.json({ phase, actions });
  }) as typeof fetch;
  await open(run, false, true, { baseUrl: BASE, pages: "/repos/avyay/repo", loaded: false });
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Preparing Trial");
  phase = "solving";
  actions = ["command"];
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 3_050));
  });
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Solver Running");
  expect(document.body.textContent).toContain("Started a Command");
  expect(
    dialog.requests.map(({ url }) =>
      new URL(url, "https://selfbench.test").searchParams.get("taskId"),
    ),
  ).toEqual(["task-one", "task-one"]);
  expect(document.body.textContent).not.toContain("Solver Transcript");
}, 6_000);
