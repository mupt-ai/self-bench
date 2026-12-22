import { describe, expect, test } from "bun:test";
import { isSitePage } from "../src/api/http.js";

describe("site page routing", () => {
  test.each([
    "/repos/vercel/next.js",
    "/repos/vercel/next.js/",
    "/repos/vercel/next.js/results",
    "/repos/vercel/next.js/batches/batch.v1",
    "/repos/vercel/next.js/tasks/run-one/task.v1",
    "/code-review/vercel/next.js",
    "/docs-checks/vercel/next.js",
    "/repos/example/.github",
    "/repos/vercel/next%2Ejs",
    "/benchmarks/snorkel-ai/senior-swe-bench-v2026.06/results",
    "/public/snorkel-ai/senior-swe-bench-v2026.06",
    "/custom/release-notes.v2",
    "/releases/repos/vercel/next.js",
    "/releases/public/snorkel-ai/senior-swe-bench-v2026.06",
    "/releases/custom/release-notes.v2",
    "/",
    "/login",
    "/settings/credentials",
  ])("serves the app shell on direct navigation to %s", (pathname) => {
    expect(isSitePage(pathname)).toBe(true);
  });

  test.each([
    "/api",
    "/api/github-repos/vercel/next.js",
    "/auth/github/callback",
    "/v1/runs",
    "/v2/",
    `/v2/task-1/manifests/sha256:${"a".repeat(64)}`,
    "/assets/app.js",
    "/assets/missing",
    "/dari-logo.svg",
    "/favicon.ico",
    "/missing.js",
  ])("keeps API, auth, and asset requests out of the app shell: %s", (pathname) => {
    expect(isSitePage(pathname)).toBe(false);
  });
});
