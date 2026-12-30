import { expect, test } from "bun:test";
import { solutionChanges } from "./project";

const labels = (patch: string) =>
  [...solutionChanges(patch)].map(([path, change]) => [path, change.label]);

test("a rename marks the old path and adds the new one", () => {
  const patch =
    "diff --git a/notes.txt b/docs/notes.txt\nsimilarity index 100%\nrename from notes.txt\nrename to docs/notes.txt\n";
  expect(labels(patch)).toEqual([
    ["notes.txt", "Renamed"],
    ["docs/notes.txt", "Added"],
  ]);
});

test("paths Git quotes are read as the files they name", () => {
  const cafe = '"a/caf\\303\\251.txt" "b/caf\\303\\251.txt"';
  const patch = [
    `diff --git ${cafe}\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b\n`,
    'diff --git "a/say \\"hi\\".bin" "b/say \\"hi\\".bin"\nnew file mode 100644\nBinary files differ\n',
  ].join("");
  expect(labels(patch)).toEqual([
    ["café.txt", "Changed"],
    ['say "hi".bin', "Added"],
  ]);
});
