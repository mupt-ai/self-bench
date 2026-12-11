import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { catalog } from "../../../../src/evaluation/catalog";
import { RunExecution, runBlocker } from "./RunExecution";
import { sandboxCredentialFor } from "./run-draft";
import { selectionReady } from "./run-readiness";

function renderExecution(ready: boolean, pairs: number) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <RunExecution
        pages="/repos/mupt-ai/self-bench"
        draft={{
          id: "preview",
          tasks: [{ runId: "batch", taskId: "task" }],
          models: [],
          sandbox: "e2b",
          sandboxCredentialId: ready ? "sandbox" : "",
        }}
        credentials={[]}
        sandboxes={["e2b"]}
        submitted={false}
        busy={false}
        ready={ready}
        pairs={pairs}
        onChange={() => {
          throw new Error("Render must not change a draft");
        }}
        onSubmit={() => {
          throw new Error("Render must not start an evaluation");
        }}
        onRunMissing={() => {
          throw new Error("Render must not start an evaluation");
        }}
      />
    </MemoryRouter>,
  );
}

/** The Run All Tasks button's opening tag; placeholder options are disabled too. */
function fullButton(html: string): string {
  return html.match(/<button[^>]*>(?=(?:(?!<\/button>)[\s\S])*Run All Tasks)/)?.[0] ?? "";
}

test("the run page explains why a run is unavailable, once tasks load", () => {
  const draft = {
    id: "preview",
    tasks: [{ runId: "batch", taskId: "task" }],
    models: [],
    sandbox: "e2b" as const,
    sandboxCredentialId: "",
  };
  const blocker = (overrides: Partial<Parameters<typeof runBlocker>[0]>) =>
    runBlocker({ draft, ready: false, submitted: false, tasksReady: true, pairs: 0, ...overrides });
  expect(blocker({ tasksReady: false })).toBeUndefined();
  expect(blocker({ draft: { ...draft, tasks: [] } })).toBe("Select at least one task to continue.");
  expect(blocker({})).toBe("Add a model to continue.");
  expect(blocker({ pairs: 2 })).toBe("Select a sandbox credential to continue.");
  expect(blocker({ pairs: 2, ready: true })).toBeUndefined();
  expect(fullButton(renderExecution(false, 2))).toContain('disabled=""');
});

test("managed execution hides provider credentials and does not name its backend", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunExecution
        pages="/repos/mupt-ai/self-bench"
        draft={{
          id: "preview",
          tasks: [],
          models: [],
          sandbox: "managed",
          sandboxCredentialId: "managed-sandbox",
        }}
        credentials={[]}
        sandboxes={["managed", "e2b"]}
        submitted={false}
        busy={false}
        ready={true}
        pairs={1}
        onChange={() => {}}
        onSubmit={() => {}}
        onRunMissing={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('value="managed" selected=""');
  expect(html).not.toContain("Sandbox Credential");
  expect(html).toContain("SelfBench&#x27;s platform account");
});

test("Docker execution names no credential and says it needs none", () => {
  const changes: unknown[] = [];
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunExecution
        pages="/repos/mupt-ai/self-bench"
        draft={{
          id: "preview",
          tasks: [],
          models: [],
          sandbox: "docker",
          sandboxCredentialId: "local-docker",
        }}
        credentials={[]}
        sandboxes={["docker", "e2b"]}
        submitted={false}
        busy={false}
        ready={true}
        pairs={1}
        onChange={(value) => changes.push(value)}
        onSubmit={() => {}}
        onRunMissing={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('value="docker" selected=""');
  expect(html).toContain(">Docker</option>");
  expect(html).not.toContain("Sandbox Credential");
  expect(html).toContain("needs no credential");
  expect(sandboxCredentialFor("docker")).toBe("local-docker");
  expect(sandboxCredentialFor("managed")).toBe("managed-sandbox");
  expect(sandboxCredentialFor("e2b")).toBe("");
});

test("a Docker selection is ready only where the deployment offers Docker", () => {
  const draft = {
    models: [{ catalogId: "gpt-6-sol", credentialId: "key", harnesses: ["pi" as const] }],
    sandbox: "docker" as const,
    sandboxCredentialId: "local-docker",
  };
  const ready = (dockerSandbox: boolean, sandboxCredentialId = "local-docker") =>
    selectionReady({
      draft: { ...draft, sandboxCredentialId },
      models: catalog,
      credentials: [
        { id: "key", name: "OpenAI", kind: "openai", auth: "api-key", createdAt: "2026-12-01" },
      ],
      sandboxes: dockerSandbox ? ["docker", "e2b"] : ["e2b"],
    });
  expect(ready(true)).toBe(true);
  expect(ready(false)).toBe(false);
  expect(ready(true, "managed-sandbox")).toBe(false);
});

test("ready execution shows the trial total and enables the run action", () => {
  const html = renderExecution(true, 2);
  expect(html).toContain("Total Trials");
  expect(html).toContain(">2</dd>");
  expect(fullButton(html)).toMatch(/^<button/);
  expect(fullButton(html)).not.toContain('disabled=""');
  expect(html.indexOf("Run Missing Tasks")).toBeLessThan(html.indexOf("Run All Tasks"));
});
