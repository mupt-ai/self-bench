import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { PRIVATE_IMPORT_REF } from "../../../../src/contracts/harbor-registry";
import { benchmarkRefusal } from "./AddBenchmarkCard";
import { BenchmarkCard, BenchmarkList } from "./BenchmarkList";
import { benchmarksForView } from "./useBenchmarks";

test("each benchmark is a box like a repository's, with one more box to add a dataset", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <BenchmarkList
        benchmarks={[
          {
            id: 1,
            name: "terminal-bench/terminal-bench-2",
            ref: "latest",
            tasks: 89,
            runs: 3,
            addedAt: new Date().toISOString(),
            status: "ready",
          },
        ]}
        onAdd={async () => {}}
        onRemove={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('href="/public/terminal-bench/terminal-bench-2"');
  expect(html).toContain('aria-label="Open terminal-bench/terminal-bench-2"');
  expect(html).toContain(">89</span></dd>");
  expect(html).toContain(">3</span></dd>");
  expect(html).toContain(">latest</span></dd>");
  expect(html).toContain('aria-label="Add a Dataset"');
});

test("a box being added can't be opened yet, and a failed one says why", () => {
  const box = (name: string, status: "adding" | "failed", error?: string) => ({
    id: name.length,
    name,
    ref: "latest",
    tasks: 0,
    runs: 0,
    addedAt: new Date().toISOString(),
    status,
    ...(error ? { error } : {}),
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <BenchmarkList
        benchmarks={[
          box("swe-bench/swe-bench-verified", "adding"),
          box("attacker/dataset", "failed", "unsafe/leak: task bundle refused: task.toml sets env"),
        ]}
        onAdd={async () => {}}
        onRemove={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).not.toContain("href=");
  expect(html).toContain("Downloading and checking tasks…");
  expect(html).toContain("unsafe/leak: task bundle refused: task.toml sets env");
});

test("a dataset is checked before it is added", () => {
  const added = ["terminal-bench/terminal-bench-2"];
  expect(benchmarkRefusal("swe-bench/swe-bench-verified", added)).toBeUndefined();
  expect(benchmarkRefusal("swe-bench/swe-bench-verified@1.0", added)).toBeUndefined();
  expect(benchmarkRefusal("--help", added)).toBe(
    "Enter a dataset such as org/name or org/name@ref.",
  );
  expect(benchmarkRefusal("terminal-bench", added)).toBe(
    "Enter a dataset such as org/name or org/name@ref.",
  );
  expect(benchmarkRefusal("terminal-bench/terminal-bench-2@2.0", added)).toBe(
    "terminal-bench/terminal-bench-2 is already added.",
  );
});

test("private imports belong only to Custom Benchmarks and keep their dataset links", () => {
  const imported = {
    id: 1,
    name: "sample/checkout",
    ref: PRIVATE_IMPORT_REF,
    tasks: 2,
    runs: 3,
    addedAt: new Date().toISOString(),
    status: "ready" as const,
  };
  const registry = { ...imported, id: 2, name: "sample/registry", ref: "latest" };
  const all = [imported, registry];
  const listing = renderToStaticMarkup(
    <MemoryRouter>
      <BenchmarkList benchmarks={all} onAdd={async () => {}} onRemove={() => {}} />
    </MemoryRouter>,
  );
  expect(listing).toContain(registry.name);
  expect(listing).not.toContain(imported.name);
  expect(benchmarksForView(all, "imports")).toEqual([imported]);
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ul>
        <li>
          <BenchmarkCard benchmark={imported} onRemove={() => {}} />
        </li>
      </ul>
    </MemoryRouter>,
  );
  expect(html).toContain('href="/public/sample/checkout"');
  expect(html).toContain("Private Import");
  expect(html).toContain("Workspace");
});
