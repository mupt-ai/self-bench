import { expect, test } from "bun:test";
import { parseHeaders } from "./CustomEndpointFields";

test("headers are typed one per line, split at the first colon, so a value may hold colons", () => {
  expect(
    parseHeaders("x-litellm-tags: selfbench\n\n  x-callback : https://hooks.example:8443/x  \n"),
  ).toEqual({ "x-litellm-tags": "selfbench", "x-callback": "https://hooks.example:8443/x" });
  // A line without a value is kept, so saving it fails with the server's reason, not silently.
  expect(parseHeaders("x-missing")).toEqual({ "x-missing": "" });
  expect(parseHeaders("  \n")).toEqual({});
});
