import { expect, test } from "bun:test";
import { canRelease, releaseAccountIds } from "../src/contracts/config/release.js";

test("only GitHub account ids the deployment lists may release, and none by default", () => {
  const workspace = { github: [{ githubId: 154857038 }, { githubId: 7 }] };
  expect(canRelease(workspace, {})).toBe(false);
  expect(canRelease(workspace, { SELFBENCH_RELEASE_GITHUB_IDS: " 1, 154857038 " })).toBe(true);
  expect(canRelease(workspace, { SELFBENCH_RELEASE_GITHUB_IDS: "1,2" })).toBe(false);
  // A workspace named after a listed account's login is not that account.
  expect(canRelease({ github: [] }, { SELFBENCH_RELEASE_GITHUB_IDS: "1" })).toBe(false);
});

test("a login in the list is refused rather than ignored", () => {
  expect(() => releaseAccountIds({ SELFBENCH_RELEASE_GITHUB_IDS: "mupt-ai" })).toThrow(
    "GitHub account ids",
  );
});
