import { expect, test } from "bun:test";
import type { TaskLimits } from "../../../../src/contracts/task-limits";
import { changesOf, differs, problem, shared } from "./limits-form";

const small: TaskLimits = {
  cpus: 4,
  memoryMb: 8192,
  storageMb: 20_480,
  agentMinutes: 40,
  testMinutes: 30,
  agentHosts: [],
  testHosts: [],
};
const large = { ...small, memoryMb: 16_384, testHosts: ["example.com"] };

test("a field shows what every task has, and nothing where they differ", () => {
  expect(shared("cpus", [small, large])).toBe("4");
  expect(shared("memoryMb", [large])).toBe("16");
  expect(shared("memoryMb", [small, large])).toBeUndefined();
  expect(shared("testHosts", [small, large])).toBeUndefined();
});

test("only touched fields change, and only on tasks that differ", () => {
  const changes = changesOf({ memoryMb: "16", testHosts: "https://example.com/a" });
  expect(changes).toEqual({ memoryMb: 16_384, testHosts: ["example.com"] });
  expect(differs(small, changes)).toBe(true);
  expect(differs(large, changes)).toBe(false);
  expect(changesOf({ testHosts: "" })).toEqual({ testHosts: [] });
  expect(differs(large, {})).toBe(false);
});

test("what can't be saved says why", () => {
  expect(problem("cpus", undefined)).toBeUndefined();
  expect(problem("memoryMb", "0")).toBe("Enter a whole number from 1 to 256.");
  expect(problem("agentMinutes", "")).toContain("whole number");
  expect(problem("agentMinutes", "2.5")).toContain("whole number");
  expect(problem("testHosts", "localhost")).toContain("Not a site: localhost");
});
