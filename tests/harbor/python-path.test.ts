import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { harborPythonPath } from "../../src/harnesses/harbor/command.js";

test("the sources find Harbor's adapters beside the module", () => {
  expect(harborPythonPath()).toBe(`${resolve("src/harnesses/harbor/runtime")}/`);
});
