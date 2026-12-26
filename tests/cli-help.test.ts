import { expect, test } from "bun:test";
import { helpText } from "../src/api/cli/help.js";

test("the top level lists one line per command, not every verb", () => {
  const text = helpText([]);
  expect(text).toContain("  task  Create, review, fix, and inspect tasks");
  expect(text).not.toContain("task approve");
  expect(text).toMatch(/Benchmarks[\s\S]*repo\s+Code Generation:/);
  expect(text).toMatch(/Benchmarks[\s\S]*review\s+Code Review:/);
  expect(text).toMatch(/docs\s+Documentation Review:/);
  expect(text).toContain("import private Harbor datasets");
});

test("nested commands reach their own help", () => {
  expect(helpText(["repo", "batch", "create"])).toContain(
    "sbench repo batch create --repo OWNER/NAME",
  );
  expect(helpText(["task", "feedback"])).toContain("sbench task feedback TASK_URL");
});

test("the implementation's recovery, upload, and variant commands are discoverable", () => {
  for (const verb of ["resume", "regrade", "import-output"])
    expect(helpText(["run", verb])).toContain(`sbench run ${verb} ID`);
  expect(helpText(["custom", "import"])).toContain("sbench custom import FILE.tar.gz");
  expect(helpText(["task", "replace"])).toContain("--drop-results");
  expect(helpText(["repo", "environment", "build"])).toEqual(
    helpText(["repo", "variant", "build"]),
  );
  expect(helpText(["release", "publish"])).not.toContain("--import");
});
