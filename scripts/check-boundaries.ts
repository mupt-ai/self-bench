import { dirname, join } from "node:path";
import { Glob } from "bun";

/** Which folders of `src` the files of `from` may never import, types included. */
const rules = [
  {
    from: [
      "evaluation",
      "workflows/evaluation",
      "gateway",
      "harnesses",
      "sandbox",
      "artifacts",
      "public",
      "registry",
    ],
    never: ["generation", "workflows/coding", "workflows/code-review"],
    why: "evaluations run without generation; move what both need to one of these folders or to contracts/ or lib/",
  },
  {
    from: ["harbor"],
    never: [
      "evaluation",
      "generation",
      "workflows",
      "temporal",
      "api",
      "db",
      "gateway",
      "harnesses",
      "public",
      "artifacts",
    ],
    why: "harbor/ is our own runner for Harbor tasks and knows nothing of who runs them; pass what it needs in",
  },
  {
    from: ["generation", "workflows/coding", "workflows/code-review", "gateway"],
    never: ["evaluation", "workflows/evaluation"],
    why: "generation runs without evaluation; keep shared model routing in gateway/",
  },
  {
    from: ["workflows/shared"],
    never: ["generation", "evaluation"],
    why: "shared workflow helpers run in both evaluation and generation bundles",
  },
  {
    from: ["contracts", "lib"],
    never: ["generation", "evaluation", "api", "db", "temporal", "workflows"],
    why: "contracts/ and lib/ are what the rest is built on",
  },
];

/** The same for `frontend`: the app and selfbench.dev meet only in shared/. */
const frontendRules = [
  { from: ["app"], never: ["site"], why: "move what both need to frontend/shared/" },
  { from: ["site"], never: ["app"], why: "move what both need to frontend/shared/" },
  { from: ["shared"], never: ["app", "site"], why: "shared/ is what both are built on" },
];

const root = join(import.meta.dir, "..");
// `import`, `import type`, `export … from`, and `import()`; Biome keeps the quotes double.
const relativeImport = /\b(?:from|import)\s*\(?\s*"(\.[^"]+)"/g;
const violations: string[] = [];

const checks = [
  ...rules.map((rule) => ({ ...rule, base: "src" })),
  ...frontendRules.map((rule) => ({ ...rule, base: "frontend" })),
];

for (const { base, from, never, why } of checks) {
  // Braces need two names to expand.
  const folders = from.length > 1 ? `{${from.join(",")}}` : from[0];
  const glob = new Glob(`${base}/${folders}/**/*.{ts,tsx}`);
  for await (const path of glob.scan({ cwd: root, onlyFiles: true })) {
    const contents = await Bun.file(join(root, path)).text();
    for (const [, specifier = ""] of contents.matchAll(relativeImport)) {
      const target = join(dirname(path), specifier);
      if (never.some((folder) => target.startsWith(`${base}/${folder}/`)))
        violations.push(`  ${path} imports ${target} (${why})`);
    }
  }
}

if (violations.length > 0) {
  throw new Error(`Imports cross a module boundary:\n${violations.sort().join("\n")}`);
}
