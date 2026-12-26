import { expect, test } from "bun:test";
import { validRunBudget } from "./RunPage";

test("run budget accepts only positive finite values within the API limit", () => {
  for (const value of ["1.00", "0.001", "1000000"])
    expect(validRunBudget(value)).toBe(true);
  for (const value of ["", " ", "0", "-1", "1000001", "Infinity", "NaN"]) {
    expect(validRunBudget(value)).toBe(false);
  }
});
