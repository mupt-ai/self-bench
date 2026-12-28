import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installGlobals } from "../../shared/test-globals";
import { useReviewRunJobs } from "./useReviewRunJobs";

const base = "/api/example/code-review";
const job = { id: "123", status: "running", createdAt: "2026-01-01", updatedAt: "2026-01-01" };

test("resumes a running review after refresh and reloads saved results on completion", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let completed = false;
  let reloads = 0;
  const reload = async () => {
    reloads++;
  };
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input) => {
    if (input === `${base}/run`) return Response.json({ runs: [job] });
    if (input === `${base}/run/123`)
      return Response.json({ run: { ...job, status: completed ? "completed" : "running" } });
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  function Probe() {
    const { jobs, error } = useReviewRunJobs(base, reload);
    return <div>{error || jobs?.[0]?.status || "loading"}</div>;
  }
  try {
    await act(async () => {
      root.render(<Probe />);
    });
    expect(container.textContent).toBe("running");
    expect(reloads).toBe(0);
    // Remount as after a browser refresh: the collection restores the job, and the individual
    // status endpoint returns the persisted terminal state.
    await act(async () => {
      root.render(null);
    });
    completed = true;
    await act(async () => {
      root.render(<Probe />);
    });
    expect(container.textContent).toBe("completed");
    expect(reloads).toBe(1);
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    browser.close();
  }
});

test("an uncertain start is retried with the same request ID", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const bodies: Array<{ requestId: string }> = [];
  let saved: typeof job | undefined;
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (input === `${base}/run` && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (bodies.length === 1) throw new Error("Network disconnected");
      saved = { ...job, id: body.requestId };
      return Response.json({ run: saved });
    }
    if (input === `${base}/run`) return Response.json({ runs: saved ? [saved] : [] });
    if (saved && input === `${base}/run/${saved.id}`) return Response.json({ run: saved });
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  const reload = async () => {};
  let api!: ReturnType<typeof useReviewRunJobs>;
  function Probe() {
    api = useReviewRunJobs(base, reload);
    return <div>{api.startError}</div>;
  }
  try {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api.start({ caseId: "case" });
    });
    expect(container.textContent).toContain("Network disconnected");
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(<Probe />);
    });
    expect(container.textContent).toContain("previous start was not confirmed");
    await act(async () => {
      await api.retry();
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].requestId).toBeTruthy();
    expect(bodies[1].requestId).toBe(bodies[0].requestId);
    expect(api.jobs?.[0]?.status).toBe("running");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    browser.close();
  }
});

test("a definitive rejection of the first start lets the user correct the request", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const root = createRoot(document.createElement("div"));
  const bodies: Array<{ requestId: string }> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (input === `${base}/run` && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (bodies.length === 1)
        return Response.json({ error: "Choose another model." }, { status: 400 });
      return Response.json({ run: { ...job, id: body.requestId } });
    }
    if (input === `${base}/run`) return Response.json({ runs: [] });
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  const reload = async () => {};
  let api!: ReturnType<typeof useReviewRunJobs>;
  function Probe() {
    api = useReviewRunJobs(base, reload);
    return <div>{api.rejection}</div>;
  }
  try {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api.start({ caseId: "case" });
    });
    expect(api.rejection).toBe("Choose another model.");
    expect(api.startError).toBe("");
    await act(async () => {
      await api.start({ caseId: "corrected" });
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].requestId).not.toBe(bodies[0].requestId);
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    browser.close();
  }
});
