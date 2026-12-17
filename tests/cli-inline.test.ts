import { expect, test } from "bun:test";
import { stripVTControlCharacters as plain } from "node:util";
import stringWidth from "string-width";
import { frame, hints, wrap } from "../src/api/cli/inline.js";
import { urlLines } from "../src/api/cli/tui.js";

test("short inline pages keep the active row, keys and search visible without wrapping", () => {
  const lines = [
    "Choose Documentation",
    "search",
    ...Array.from({ length: 80 }, (_, i) => `path-${i}`),
  ];
  const rows = frame(
    lines,
    {
      pinned: 2,
      focus: 62,
      footer: hints(26, "↑↓ move", "tab toggle", "enter confirm", "esc cancel"),
    },
    26,
    12,
  );
  expect(rows.length).toBeLessThan(12);
  expect(rows.map(plain).join("\n")).toMatch(/search[\s\S]*path-60[\s\S]*esc cancel/);
  expect(rows.every((line) => stringWidth(line) < 30)).toBe(true);
  expect(wrap("中文".repeat(20), 13).every((l) => stringWidth(l) <= 13)).toBe(true);
});

test("wrapped browser login links keep the complete destination", () => {
  const url = `https://example.test/?state=${"abc".repeat(50)}`;
  const links = urlLines(url, 34);
  const rows = frame(["Sign In", ...links], {}, 34, 24);
  for (const link of links)
    expect(rows.some((row) => row.includes(link) && row.includes(url))).toBe(true);
});
