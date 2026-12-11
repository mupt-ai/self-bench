import { expect, test } from "bun:test";
import { responseCost } from "../src/evaluation/cost/dari/billing.js";
import { costTotal, knownCostLabel } from "../src/evaluation/cost/total.js";

const id = crypto.randomUUID();
const events = (...costs: unknown[]) =>
  costs
    .flatMap((cost, index) => [
      JSON.stringify({ type: "request", index: index + 1 }),
      JSON.stringify({
        type: "cost",
        index: index + 1,
        requestId: index ? crypto.randomUUID() : id,
        cost,
      }),
    ])
    .join("\n");

test("unpriced requests add nothing to the bill, but invalid structure proves none", () => {
  expect(responseCost(events(0.02, null, 0.03))).toBe(0.05);
  expect(responseCost(events(null))).toBe(0);
  expect(responseCost(`${events(0.02)}\n${JSON.stringify({ type: "request", index: 2 })}`)).toBe(
    0.02,
  );
  expect(responseCost(`${events(0.02)}\n{broken`)).toBeUndefined();
  expect(responseCost("")).toBeUndefined();
  expect(
    responseCost(
      `${events(0.02, 0.03)}\n${JSON.stringify({ type: "cost", index: 1, requestId: id, cost: null })}`,
    ),
  ).toBe(0.03);
});

test("a setting's cost per task is the mean of its priced trials", () => {
  expect(costTotal([{ apiCostUsd: 2 }, {}, { apiCostUsd: 3 }])).toEqual({
    total: 5,
    known: 2,
    perTask: 2.5,
  });
  expect(costTotal([{}])).toEqual({ total: 0, known: 0 });
  expect(knownCostLabel(5, String)).toBe("5");
  expect(knownCostLabel(0, String, 0)).toBe("Not Available");
});
