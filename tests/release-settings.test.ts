import { expect, test } from "bun:test";
import { paretoFrontier } from "@mupt-ai/dari-pareto";
import { setGatewayListing } from "../src/gateway/registry.js";
import { frontierOf } from "../src/public/release-rule.js";
import { approvedTasks, full, inputs, names, rowsOf, run } from "./support/release-fixture.js";

/** How runs resolve to settings: catalog ids across the catalog change, and credentials. */
const tPrev = names(1, 40);

test("a model no longer in the catalog keeps the name its runs recorded", () => {
  const retired = run({ model: "openai-terra56", results: { t1: 1 } });
  const rows = rowsOf(inputs({ runs: [retired], tasks: approvedTasks(["t1"]) }));
  expect(rows[0]?.label).toBe(retired.modelLabel);
});

test("a model only a gateway lists is named as the gateway lists it", () => {
  const listed = run({ model: "qwen/qwen4-coder", provider: "openrouter", results: { t1: 1 } });
  const listing = {
    models: [{ id: "alibaba/qwen4-coder", label: "Qwen4 Coder" }],
    rates: new Map(),
  };
  setGatewayListing("vercel-ai-gateway", listing);
  try {
    const rows = rowsOf(inputs({ runs: [listed], tasks: approvedTasks(["t1"]) }));
    expect(rows[0]?.label).toBe("Qwen4 Coder");
  } finally {
    setGatewayListing("vercel-ai-gateway", { models: [], rates: new Map() });
  }
});

test("unresolvable settings (no credentials block, unknown credential) are ignored", () => {
  const legacy = full("legacy", tPrev);
  delete (legacy as { credentials?: unknown }).credentials;
  const unknown = full("unknown", tPrev, { credential: "deleted-and-purged" });
  const managed = full("managed", tPrev, { credential: "managed-model", provider: "openrouter" });
  const labels = rowsOf(inputs({ runs: [legacy, unknown, managed] })).map(
    (setting) => setting.label,
  );
  expect(labels).toEqual(["MANAGED"]);
});

test("runs on a member's private subscription can be published, though no workspace credential is", () => {
  const plan = full("plan", tPrev, { credential: "a-private-account" });
  Object.assign(plan.credentials ?? {}, { subscriptionUserId: 1 });
  expect(rowsOf(inputs({ runs: [plan] })).map((setting) => setting.label)).toEqual(["PLAN"]);
});

test("the frontier matches the Pareto package the charts draw with", () => {
  // The server cannot import the chart package (a browser dependency), so it keeps its own
  // frontier; this keeps the two in agreement, ties and duplicates included.
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let round = 0; round < 200; round += 1) {
    const settings = Array.from({ length: 1 + Math.floor(random() * 12) }, (_, index) => ({
      id: `s${index}`,
      // Coarse values, so ties and exact duplicates are common.
      accuracy: Math.round(random() * 10) * 10,
      costPerTaskUsd: Math.round(random() * 8) / 2,
    }));
    const ours = frontierOf(settings);
    const theirs = paretoFrontier(
      settings.map((setting) => ({
        id: setting.id,
        label: setting.id,
        x: setting.costPerTaskUsd,
        y: setting.accuracy,
      })),
    ).map((point) => point.id);
    expect([...ours].sort()).toEqual([...theirs].sort());
  }
});

test("each named Dari router is a setting of its own, apart from the default router", () => {
  const dari = (router?: { id: string; name: string }) => ({
    ...run({ model: "dari/routing", provider: "dari", harness: "pi", results: { t1: 1 } }),
    modelLabel: "Dari Router",
    ...(router ? { router } : {}),
  });
  const runs = [
    dari(),
    dari({ id: "rtr_jev", name: "Jev" }),
    dari({ id: "rtr_cheap", name: "Cheap" }),
    dari({ id: "rtr_jev", name: "Jev" }),
  ];
  const settings = rowsOf(inputs({ runs, tasks: approvedTasks(["t1"]) }));
  expect(settings.map((setting) => setting.label).sort()).toEqual([
    "Dari Router",
    "Dari Router (Cheap)",
    "Dari Router (Jev)",
  ]);
  expect(settings.find((setting) => setting.label === "Dari Router")?.key).toBe(
    JSON.stringify(["dari/routing", "pi", "default"]),
  );
});
