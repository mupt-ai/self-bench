import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { TaskItem } from "../../shared/api/client";
import { TaskList, TaskTable } from "./TaskList";

test("deletion controls sit outside task links and active generation stays disabled even when approved", () => {
  const tasks = [
    {
      runId: "run-one",
      taskId: "terminal",
      pipelineStatus: "accepted",
      state: "needs_review",
      difficulty: "easy",
    },
    {
      runId: "run-two",
      taskId: "active",
      pipelineStatus: "in_progress",
      state: "accepted",
      difficulty: "easy",
    },
  ] as TaskItem[];
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TaskList
        fullName="owner/repo"
        tasks={tasks}
        back="/repos/owner/repo"
        selected={new Set(["run-one:terminal"])}
        busy={false}
        onSelect={() => {}}
        onDelete={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('aria-label="Select terminal from run-one" checked=""');
  expect(html).toMatch(/aria-label="Select active from run-two" disabled=""/);
  expect(html).toMatch(/aria-label="Task Actions for active from run-two" disabled=""/);
  const links = html.match(/<a\b[^>]*>.*?<\/a>/g) ?? [];
  expect(links).toHaveLength(2);
  expect(links.every((link) => !link.includes("<button") && !link.includes("<input"))).toBe(true);
});

test("review rows use the dataset table without requiring generation or deletion metadata", () => {
  const task = { runId: "head", taskId: "case", sourcePr: 41, state: "needs_review" as const };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TaskTable
        tasks={[task]}
        selected={new Set(["head:case"])}
        busy={false}
        back="/code-review/demo/cache?q=cache"
        href={(row) => `/code-review/demo/cache/tasks/${row.taskId}?q=cache`}
        actions={() => <button type="button">Approve</button>}
        onSelect={() => {}}
        name={() => "src/cache.ts"}
        subtitle={() => "Bug Fix"}
        heading="Bugs"
        metric={() => "2"}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('aria-label="Select src/cache.ts from Bug Fix" checked=""');
  expect(html).toContain('href="/code-review/demo/cache/tasks/case?q=cache"');
  expect(html).toContain(">Bugs<");
  expect(html).toContain(">Needs Review<");
  expect(html).toContain("</a><button");
  expect(html).not.toMatch(/Difficulty|Delete Task/);
});

test("rows lead with a task's title and add the run ID only to tell two apart", () => {
  const task = (runId: string, title: string) =>
    ({ runId, taskId: `scenario-${runId}`, title, state: "accepted" }) as TaskItem;
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TaskList
        fullName="owner/repo"
        tasks={[task("one", "Export IDs"), task("two", "Rename"), task("three", "Rename")]}
        back="/repos/owner/repo"
        selected={new Set()}
        busy={false}
        onSelect={() => {}}
        onDelete={() => {}}
      />
    </MemoryRouter>,
  );
  const text = (html.match(/<a\b[^>]*>.*?<\/a>/g) ?? []).map((link) =>
    link.replace(/<[^>]+>/g, " "),
  );
  expect(text[0]).toContain("Export IDs");
  expect(text[0]).not.toMatch(/scenario-one|\bone\b/);
  expect(text[1]).toContain("two");
  expect(text[2]).toContain("three");
});
