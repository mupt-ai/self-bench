import { expect, test } from "bun:test";
import { docsSandboxReady } from "./sandbox-ready";

test("Vercel Docs runs require an offered credential and runtime image", () => {
  const options = {
    available: true,
    sandboxes: ["vercel"],
    credentials: [{ id: "vercel-id", kind: "vercel", auth: "api-key" }],
  };
  expect(docsSandboxReady(options, "vercel", "vercel-id")).toBe(false);
  expect(
    docsSandboxReady({ ...options, vercelImage: "runtime@sha256:digest" }, "vercel", "vercel-id"),
  ).toBe(true);
  expect(
    docsSandboxReady({ ...options, vercelImage: "runtime@sha256:digest" }, "vercel", "other"),
  ).toBe(false);
});
