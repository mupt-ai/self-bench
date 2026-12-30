import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import type { TaskSource } from "../sources/types";
import { TaskView } from "./TaskView";

const source: TaskSource = {
  kind: "local",
  label: "test",
  rows: [],
  loadFiles: async (id) => ({ taskId: id, files: [] }),
};

test("the feedback tab is available on task pages without changing other task viewers", () => {
  const row = { id: "task", name: "task" };
  const withFeedback = renderToStaticMarkup(
    <MemoryRouter>
      <TaskView source={source} row={row} feedback={<p>Feedback Form</p>} />
    </MemoryRouter>,
  );
  expect(withFeedback).toContain('aria-selected="false">Feedback</button>');

  const withoutFeedback = renderToStaticMarkup(
    <MemoryRouter>
      <TaskView source={source} row={row} />
    </MemoryRouter>,
  );
  expect(withoutFeedback).not.toContain('role="tab">Feedback</button>');
});

test("a link asking for feedback opens the Feedback tab", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter
      initialEntries={["/repos/o/n/tasks/run/task?feedback=The%20tests%20pin%20a%20message"]}
    >
      <TaskView
        source={source}
        row={{ id: "task", name: "task" }}
        feedback={<p>Feedback Form</p>}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('aria-selected="true">Feedback</button>');
  expect(html).toContain("Feedback Form");
});

test("a status poll on a task without files keeps the tab the person opened", async () => {
  const { Window } = await import("happy-dom");
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const uninstall = installGlobals(globals);
  try {
    // The task page builds a new source on every poll, with no bundles yet.
    const polled = (): TaskSource => ({
      ...source,
      artifacts: async () => ({
        runId: "run",
        taskId: "task",
        candidateId: "task",
        groups: {
          review: [],
          verification: [],
          verify: [],
          authoring: [],
          environments: [],
          audits: [],
          "environment-preflights": [],
          validation: [],
          "validation-repairs": [],
          reviews: [],
          repairs: [],
          provenance: [],
          conversion: [],
        },
        bundles: [],
        agents: [],
      }),
    });
    const row = { id: "task", name: "task" };
    const feedback = <p>Feedback Form</p>;
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (current: TaskSource) => {
      await act(async () =>
        root.render(
          <MemoryRouter>
            <TaskView source={current} row={row} feedback={feedback} />
          </MemoryRouter>,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
    };
    await render(polled());
    const selected = () => container.querySelector('[aria-selected="true"]')?.textContent;
    expect(selected()).toBe("Pipeline");
    const tab = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Feedback",
    );
    await act(async () => tab?.click());
    expect(selected()).toBe("Feedback");
    await render(polled());
    expect(selected()).toBe("Feedback");
    expect(container.textContent).toContain("Feedback Form");
    await act(async () => root.unmount());
  } finally {
    uninstall();
    await browser.happyDOM.close();
  }
});

test("the Project tab shows a written task's starting files and what the solution does", async () => {
  const { Window } = await import("happy-dom");
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    // The diff viewer, which loads on the first diff shown, registers an element and watches width.
    customElements: browser.customElements,
    ResizeObserver: browser.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b\n",
    "diff --git a/src/new file.ts b/src/new file.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new file.ts\t\n@@ -0,0 +1 @@\n+c\n",
    "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-d\n",
  ].join("");
  const requested: string[] = [];
  let failing = true;
  const written = (scenario: boolean): TaskSource => ({
    ...source,
    artifacts: async () => ({
      runId: "run",
      taskId: "task",
      candidateId: "task",
      groups: {} as never,
      bundles: [{ key: `bundle-${scenario}`, sizeBytes: 1, stage: "verify" }],
      agents: [],
    }),
    loadBundle: async () => ({
      taskId: "task",
      files: [
        {
          path: "task.toml",
          sizeBytes: 1,
          text: scenario ? '[metadata]\nsource = "scenario"\n' : "[metadata]\nsource_pr = 4\n",
        },
        { path: "solution/gold.patch", sizeBytes: patch.length, text: patch },
      ],
    }),
    loadProject: async (key) => {
      requested.push(key);
      if (failing) throw new Error("no project");
      return {
        taskId: "task",
        files: [
          { path: "README.md", sizeBytes: 6, text: "# Demo" },
          { path: "old.txt", sizeBytes: 1, text: "d" },
          { path: "src/app.ts", sizeBytes: 1, text: "starting contents" },
        ],
      };
    },
  });
  const container = browser.document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const render = async (current: TaskSource) => {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <TaskView source={current} row={{ id: "task", name: "task" }} />
        </MemoryRouter>,
      ),
    );
    await settle();
  };
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((each) => each.textContent?.startsWith(text));
  const press = async (text: string) => {
    await act(async () => button(text)?.click());
    await settle();
  };
  try {
    await render(written(true));
    expect(requested).toEqual([]);
    await press("Project");
    // A status poll hands in a new source; a failed load is not repeated until asked for.
    await render(written(true));
    expect(container.textContent).toContain("no project");
    expect(requested).toEqual(["bundle-true"]);
    failing = false;
    await press("Try Again");
    expect(requested).toEqual(["bundle-true", "bundle-true"]);
    expect(container.textContent).toContain("# Demo");
    expect(button("app.ts")?.textContent).toBe("app.tsChanged by Solution");
    expect(button("old.txt")?.textContent).toBe("old.txtDeleted by Solution");
    // A file the solution adds is listed apart from the starting files.
    const added = container.querySelector('[aria-label="Added by Solution"]');
    expect([...(added?.querySelectorAll("button") ?? [])].map((each) => each.textContent)).toEqual([
      "new file.ts",
    ]);
    await press("app.ts");
    await press("Starting File");
    expect(container.textContent).toContain("starting contents");

    // A pull request task starts from the whole repository: no tab, and no request for it.
    await render(written(false));
    expect(button("Project")).toBeUndefined();
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain("File");
    expect(requested).toEqual(["bundle-true", "bundle-true"]);
    await act(async () => root.unmount());
  } finally {
    uninstall();
    await browser.happyDOM.close();
  }
});
