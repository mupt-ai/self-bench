import { expect, test } from "bun:test";
import { runCondition } from "../src/evaluation/conditions.js";
import { approvedTasks, inputs, publish, rowsOf, run } from "./support/release-fixture.js";

test("a release offers a saved harness's setting, named by it not public until published", () => {
  const source = inputs({
    tasks: approvedTasks(["t1"]),
    runs: [
      run({ model: "sol", results: { t1: 1 } }),
      {
        ...run({ model: "sol", results: { t1: 1 } }),
        id: "conditioned",
        condition: runCondition({ name: "With Skills", skills: ["https://github.com/a/b"] }),
      },
    ],
  });
  const rows = rowsOf(source);
  expect(rows.map((row) => [row.label.endsWith("(With Skills)"), row.published])).toEqual([
    [false, undefined],
    [true, undefined],
  ]);
});

test("a release offers a repo ablation, named by it not public until published", () => {
  const source = inputs({
    tasks: approvedTasks(["t1"]),
    runs: [
      run({ model: "sol", results: { t1: 1 } }),
      {
        ...run({ model: "sol", results: { t1: 0 } }),
        id: "ablated",
        condition: runCondition({ name: "No AGENTS.md", skills: [], environment: 7 }),
      },
    ],
  });
  const rows = rowsOf(source);
  expect(rows.map((row) => row.label.endsWith("(No AGENTS.md)")).sort()).toEqual([false, true]);
});

test("a repo ablation or a saved harness never takes a model's place on the frontier", () => {
  const source = inputs({
    tasks: approvedTasks(["t1"]),
    runs: [
      run({ model: "sol", results: { t1: 0 } }),
      {
        ...run({ model: "sol", results: { t1: 1 } }),
        id: "ablated",
        condition: runCondition({ name: "No AGENTS.md", skills: [], environment: 7 }),
      },
      {
        ...run({ model: "sol", results: { t1: 1 } }),
        id: "skilled",
        condition: runCondition({ name: "With Skills", skills: ["https://github.com/a/b"] }),
      },
    ],
  });
  const keys = rowsOf(source).map((row) => row.key);
  const { settings } = publish(source, keys, {
    repository: { id: 1, fullName: "a/b" },
    publisher: { login: "acme", kind: "org" },
  }).payload;
  expect(
    settings.map((setting) => [
      setting.ablation ?? setting.customHarness ?? "",
      setting.onFrontier,
    ]),
  ).toEqual(
    expect.arrayContaining([
      ["", true],
      ["No AGENTS.md", false],
      ["With Skills", false],
    ]),
  );
});
