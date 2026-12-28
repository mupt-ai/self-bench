import { expect, test } from "bun:test";
import { formatBytes, formatClockTime } from "./format";

test("formatBytes keeps one decimal below 10 and rounds above", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
});

test("formatClockTime shows the time of day with seconds, and nothing for a bad date", () => {
  expect(formatClockTime("2026-12-08T13:04:05")).toMatch(/1:04:05\s?PM|13:04:05/);
  expect(formatClockTime("not a date")).toBe("");
});
