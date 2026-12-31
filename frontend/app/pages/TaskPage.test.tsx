import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import type { TaskItem } from "../../shared/api/client";
import { installGlobals } from "../../shared/test-globals";
import { DocsLayout } from "../docs-checks/DocsLayout";
import type { OrgContext } from "../shell/SiteLayout";
import { queueState } from "../task/review-queue";
import { TaskPage } from "./TaskPage";

const activeTask: TaskItem = {
  runId: "run-one",
  candidateId: "candidate-one",
  taskId: "task-one",
  difficulty: "medium",
  state: "in_progress",
  pipelineStatus: "in_progress",
  stage: "authoring",
  syncedAt: "2026-01-01T00:00:00.000Z",
};

test("a transient refresh failure preserves the task and cancellation state", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const uninstall = installGlobals(globals);
  const container = document.createElement("div");
  const root = createRoot(container);
  let taskReads = 0;
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cancel") && init?.method === "POST")
      return Response.json({ state: "requested" });
    if (url.endsWith("/artifacts"))
      return Response.json({
        runId: "run-one",
        taskId: "task-one",
        candidateId: "candidate-one",
        groups: {},
        bundles: [],
        agents: [],
      });
    if (url.includes("/batches/"))
      return Response.json({ error: "batch unavailable" }, { status: 503 });
    if (url.endsWith("/tasks/run-one/task-one")) {
      taskReads += 1;
      return taskReads === 1
        ? Response.json({ task: activeTask })
        : Response.json({ error: "temporarily unavailable" }, { status: 503 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof globalThis.fetch);
  const org = { login: "Mupt-AI", kind: "org", role: "admin" } as const;
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <Outlet context={{ org, orgs: [org] } satisfies OrgContext} />,
        children: [
          {
            path: "repos/:owner/:name/tasks/:runId/:taskId",
            element: <TaskPage />,
          },
        ],
      },
    ],
    { initialEntries: ["/repos/Mupt-AI/self-bench/tasks/run-one/task-one"] },
  );
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const cancel = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel Generation",
    );
    expect(cancel).toBeDefined();

    await act(async () => cancel?.click());

    expect(container.textContent).toContain("In Progress");
    expect(container.textContent).toContain("Cancellation Requested…");
    expect(container.textContent).toContain(
      "Task status could not be refreshed. Showing the last update. temporarily unavailable",
    );
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
  }
});

for (const rootPath of ["repos", "docs-checks"])
  test(`undo stays on the task and approving moves through the ${rootPath} queue`, async () => {
    const docs = rootPath === "docs-checks";
    const base = `/${rootPath}/Mupt-AI/self-bench`;
    const browser = new Window({ url: "https://selfbench.test" });
    const globals = {
      window: browser,
      document: browser.document,
      HTMLElement: browser.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const uninstall = installGlobals(globals);
    const container = document.createElement("div");
    const root = createRoot(container);
    const reviewable = (taskId: string): TaskItem => ({
      ...activeTask,
      taskId,
      state: "needs_review",
      pipelineStatus: "accepted",
    });
    const reviewed: TaskItem = {
      ...reviewable("task-one"),
      state: "accepted",
      review: {
        decision: "approve",
        note: "",
        decidedBy: "reviewer",
        decidedAt: activeTask.syncedAt,
      },
    };
    const reviews: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (docs && url.endsWith("/repos"))
        return Response.json({
          repos: [
            {
              kind: "github",
              fullName: "Mupt-AI/self-bench",
              docsCheck: true,
              docsDataset: "evals/docs-123",
            },
          ],
        });
      if (docs && url.includes("/tasks/")) expect(url).toContain("/repos/evals/docs-123/");
      const taskId = url.match(/\/tasks\/run-one\/(task-[a-z]+)/)?.[1] ?? "";
      if (url.endsWith("/review") && init?.method === "DELETE") {
        reviews.push(`undo ${taskId}`);
        return Response.json({ task: reviewable(taskId) });
      }
      if (url.endsWith("/review") && init?.method === "PUT") {
        reviews.push(`${taskId} ${init.body}`);
        return Response.json({ task: { ...reviewable(taskId), state: "accepted" } });
      }
      if (url.endsWith("/artifacts"))
        return Response.json({ runId: "run-one", taskId, groups: {}, bundles: [], agents: [] });
      if (url.includes("/batches/"))
        return Response.json({ error: "unavailable" }, { status: 503 });
      if (taskId)
        return Response.json({ task: taskId === reviewed.taskId ? reviewed : reviewable(taskId) });
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof globalThis.fetch);
    const org = { login: "Mupt-AI", kind: "org", role: "admin" } as const;
    const queue = queueState(
      ["task-one", "task-two"].map((taskId) => ({ runId: "run-one", taskId })),
      `${base}?state=needs_review`,
      "Dataset",
    );
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: <Outlet context={{ org, orgs: [org] } satisfies OrgContext} />,
          children: [
            {
              path: `${rootPath}/:owner/:name/tasks/:runId/:taskId`,
              element: docs ? <DocsLayout /> : <TaskPage />,
            },
            { path: `${rootPath}/:owner/:name`, element: <p>Dataset</p> },
          ],
        },
      ],
      {
        initialEntries: [{ pathname: `${base}/tasks/run-one/task-one`, state: queue }],
      },
    );
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((found) => found.textContent === label);
    try {
      await act(async () => root.render(<RouterProvider router={router} />));
      expect(container.textContent).toContain("1 of 2");
      if (docs) {
        expect(container.textContent).toContain("Documentation Review");
        expect(container.innerHTML).not.toContain("/custom/docs-123");
      } else {
        const batch = container.querySelector('nav[aria-label="Breadcrumb"] a[href*="/batches/"]');
        expect(batch?.getAttribute("href")).toBe(`${base}/batches/run-one?state=needs_review`);
      }

      await act(async () => button("Undo")?.click());
      expect(reviews).toEqual(["undo task-one"]);
      expect(router.state.location.pathname).toBe(`${base}/tasks/run-one/task-one`);
      expect(button("Undo")).toBeUndefined();
      expect(button("Approve")).toBeDefined();

      await act(async () => button("Approve")?.click());
      expect(reviews).toEqual(["undo task-one", 'task-one {"decision":"approve","note":""}']);
      expect(router.state.location.pathname).toBe(`${base}/tasks/run-one/task-two`);
      expect(container.textContent).toContain("2 of 2");

      await act(async () => button("Approve")?.click());
      expect(router.state.location.pathname).toBe(base);
      expect(router.state.location.search).toBe("?state=needs_review");
    } finally {
      await act(async () => root.unmount());
      fetch.mockRestore();
      uninstall();
    }
  });
