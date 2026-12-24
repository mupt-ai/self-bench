import { expect, test } from "bun:test";
import { approvedTasks, inputs, publish, rowsOf, run } from "./support/release-fixture.js";

test("a public release prices a setting by the mean of its priced tasks", () => {
  const source = inputs({
    tasks: approvedTasks(["t1", "t2"]),
    runs: [run({ model: "sol", results: { t1: { apiCostUsd: 2 }, t2: 1 } })],
  });
  // The second task has no price.
  delete source.runs[0]?.trials[1]?.apiCostUsd;
  const release = publish(
    source,
    rowsOf(source).map((row) => row.key),
    {
      repository: { id: 1, fullName: "test/repo" },
      publisher: { login: "test", kind: "org" },
    },
  );
  expect(release.payload.settings[0]).toMatchObject({
    totalCostUsd: 2,
    costPerTaskUsd: 2,
    costedTasks: 1,
    onFrontier: true,
  });
});
