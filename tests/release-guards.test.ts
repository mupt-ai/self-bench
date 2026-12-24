import { beforeEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { sendApiError } from "../src/api/http.js";
import { createPublicReleaseRoutes } from "../src/api/routes/public-releases.js";
import type { ReleaseStore } from "../src/db/releases.js";
import {
  type ReleaseServer,
  releaseServer,
  releaseServerPerTest,
} from "./support/release-server.js";

/** Refusals that keep a release honest: stale pages and GitHub being down. */
const suite = releaseServerPerTest(["sol", "terra"]);
let server: ReleaseServer;
beforeEach(() => {
  server = suite.server;
});

test("an unpublish after the preview is a conflict, not a re-publish of what came down", async () => {
  const settings = await server.allSettings();
  expect((await server.release({ settings })).status).toBe(201);
  const stale = await server.preview();
  expect((await server.unpublish(2)).status).toBe(200);
  const response = await server.release({
    settings,
    head: stale.head.id,
    fingerprint: stale.preview.fingerprint,
  });
  expect(response.status).toBe(409);
  expect((await response.json()).current).toBeNull();
  expect((await server.request("/api/public/repos/vercel/next.js", {}, null)).status).toBe(404);
  // Confirming the refreshed preview publishes again, chained to the withdrawn head.
  const again = await server.release({ settings });
  expect(again.status).toBe(201);
});

test("GitHub failing the live check is temporary, not a private repository", async () => {
  server.github.lookupStatus = 403;
  const response = await server.release({ settings: await server.allSettings() });
  expect(response.status).toBe(503);
  expect((await response.json()).error).toContain("Try again");
  // Nothing was released, and the page still answers.
  const list = await server.request(`${server.base}/preview`);
  expect(list.status).toBe(200);
  expect(await server.releases.list(server.line)).toEqual([]);
});

test("a failed public read is not cached", async () => {
  const broken = {
    currentLines: async () => {
      throw new Error("database unavailable");
    },
  } as unknown as ReleaseStore;
  const routes = createPublicReleaseRoutes(broken);
  const failing = createServer(async (request, response) => {
    try {
      await routes.handle(request, new URL(request.url ?? "/", "http://127.0.0.1"), response);
    } catch (error) {
      sendApiError(response, error);
    }
  });
  await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
  const address = failing.address();
  if (!address || typeof address === "string") throw new Error("No port");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/public/releases`);
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control") ?? "no-store").toBe("no-store");
  } finally {
    failing.closeAllConnections();
    await new Promise<void>((resolve) => failing.close(() => resolve()));
  }
});

test("with no results site configured, the list offers no public link", async () => {
  const bare = await releaseServer(suite.database, null);
  try {
    expect((await (await bare.request(`${bare.base}/preview`)).json()).resultsSiteUrl).toBeNull();
  } finally {
    await bare.close();
  }
});
