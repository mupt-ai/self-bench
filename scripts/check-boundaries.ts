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

const root = join(import.meta.dir, "..");
// `import`, `import type`, `export … from`, and `import()`; Biome keeps the quotes double.
const relativeImport = /\b(?:from|import)\s*\(?\s*"(\.[^"]+)"/g;
const violations: string[] = [];

for (const { from, never, why } of rules) {
  const glob = new Glob(`src/{${from.join(",")}}/**/*.ts`);
  for await (const path of glob.scan({ cwd: root, onlyFiles: true })) {
    const contents = await Bun.file(join(root, path)).text();
    for (const [, specifier = ""] of contents.matchAll(relativeImport)) {
      const target = join(dirname(path), specifier);
      if (never.some((folder) => target.startsWith(`src/${folder}/`)))
        violations.push(`  ${path} imports ${target} (${why})`);
    }
  }
}

if (violations.length > 0) {
  throw new Error(`Imports cross a module boundary:\n${violations.sort().join("\n")}`);
}
