import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueueNav } from "./QueueNav";
import { queuePosition, queueState } from "./review-queue";

const first = { runId: "run", taskId: "first" };
const second = { runId: "run", taskId: "second" };
const back = "/repos/example/repo?state=needs_review";

function renderQueue(tasks: (typeof first)[], current: typeof first) {
  const { queue } = queueState(tasks, back, "Dataset");
  const position = queuePosition(queue, current);
  if (!position) throw new Error("Missing task position");
  return renderToStaticMarkup(
    <MemoryRouter>
      <QueueNav queue={queue} position={position} onGo={() => {}} />
    </MemoryRouter>,
  );
}

test("a single task keeps the filtered dataset link without a pager", () => {
  const html = renderQueue([first], first);
  expect(html).toContain(`href="${back}"`);
  expect(html).toContain("Back to Dataset");
  expect(html).not.toContain("<button");
  expect(html).not.toContain('role="status"');
});

test("a multi-task queue announces position and disables the arrow at each end", () => {
  for (const [index, task] of [first, second].entries()) {
    const html = renderQueue([first, second], task);
    expect(html).toContain(`role="status">${index + 1} of 2<`);
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('aria-label="Previous Task"');
    expect(buttons[1]).toContain('aria-label="Next Task"');
    expect(buttons[index]).toContain('disabled=""');
    expect(buttons[1 - index]).not.toContain('disabled=""');
  }
});
