import { expect, test } from "bun:test";
import { evaluationCatalog } from "../src/gateway/catalog.js";
import { vendorColor, vendorName } from "../src/public/vendors.js";

test("catalog vendors have distinct chart colors and never use the custom fallback", () => {
  const colors = new Map<string, string>();
  const fallback = vendorColor({ provider: "custom", model: { name: "" } });
  for (const { provider, model } of evaluationCatalog()) {
    const source = { provider, model: { name: model } };
    const color = vendorColor(source).toLowerCase();
    const name = vendorName(source);
    expect(color, model).not.toBe(fallback);
    expect(name.trim().length, model).toBeGreaterThan(0);
    if (colors.has(color)) expect(colors.get(color), model).toBe(name);
    colors.set(color, name);
  }
});
