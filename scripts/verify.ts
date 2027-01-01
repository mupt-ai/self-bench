import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [mode, id, ...extra] = process.argv.slice(2);
const base = spawnSync("git", ["merge-base", "HEAD", "origin/main"], {
  encoding: "utf8",
}).stdout?.trim();
const checks = new Map<string, [string, ...string[]]>([
  ["style", ["Formatting and lint", "bun", "x", "--no-install", "biome", "check", "."]],
  ["ui", ["Literal label casing and heading tooltips", "bun", "scripts/check-ui.ts"]],
  ["boundaries", ["Keep app and site independent", "bun", "scripts/check-boundaries.ts"]],
  ["sizes", ["TypeScript file limits", "bun", "scripts/check-file-sizes.ts"]],
  [
    "changed",
    [
      base ? `Bun affected tests since ${base}, not a full gate` : "All tests (no merge base)",
      "bun",
      "test",
      ...(base ? [`--changed=${base}`] : []),
      "tests",
      "frontend",
      "src",
    ],
  ],
  ["vendors", ["Catalog colors and names", "bun", "test", "tests/catalog-vendors.test.ts"]],
  [
    "release",
    [
      "Snapshot, grading, reruns and cohort visibility",
      "bun",
      "test",
      "tests/release-tasks.test.ts",
      "tests/release-routes.test.ts",
      "tests/public-coverage.test.ts",
    ],
  ],
  [
    "site",
    [
      "Crawler policy and server/client parity",
      "bun",
      "test",
      "tests/public-tasks.test.ts",
      "tests/public-trials.test.ts",
      "tests/results-site.test.ts",
      "tests/site-body.test.ts",
      "frontend/site/components/ModelTable.test.tsx",
    ],
  ],
  ["check", ["All static checks including types", "bun", "run", "check"]],
  ["test", ["All unit and integration tests", "bun", "run", "test"]],
  ["build", ["Server and both frontends", "bun", "run", "build"]],
  ["package", ["Verify the built package (run build first)", "bun", "run", "verify:package"]],
]);
function help() {
  console.log(
    "bun verify [--fast | --full | --explain ID | --repro ID]\nDefault: fast + changed. Full: check, test, build, package.",
  );
  for (const [key, [why]] of checks) console.log(`${key}: ${why}`);
}
const fast = ["style", "ui", "boundaries", "sizes"];
function plan() {
  if (!extra.length) {
    if (!id) {
      if (!mode) return [...fast, "changed"];
      if (mode === "--fast") return fast;
      if (mode === "--full") return ["check", "test", "build", "package"];
      if (mode === "--help") {
        help();
        return [];
      }
    } else {
      const check = checks.get(id);
      if (check && mode === "--repro") return [id];
      if (check && mode === "--explain") {
        console.log(check[0], `\n${check.slice(1).join(" ")}`);
        return [];
      }
    }
  }
  help();
  process.exit(2);
}
for (const key of plan()) {
  const entry = checks.get(key);
  if (!entry) throw new Error(`Unknown check: ${key}`);
  const [, command, ...args] = entry;
  if (!command) throw new Error(`No command: ${key}`);
  const dir = mkdtempSync(join(tmpdir(), "selfbench-verify-"));
  const log = join(dir, "output.log");
  const fd = openSync(log, "w");
  const start = performance.now();
  const result = spawnSync(command, args, { stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const output = readFileSync(log, "utf8");
  const summary = output.match(/Ran \d+ tests? across \d+ files?/)?.[0] ?? "";
  console.log(
    `${result.status === 0 ? (summary.startsWith("Ran 0 ") ? "SKIP" : "PASS") : "FAIL"} ${key} ${Math.round(performance.now() - start)}ms ${summary}`.trim(),
  );
  if (result.status !== 0) {
    console.error(
      result.error?.message ??
        output
          .trim()
          .split("\n")
          .filter((line) => !line.startsWith("(pass)"))
          .slice(0, 30)
          .join("\n")
          .slice(0, 2400),
    );
    console.error(`Reproduce: bun verify --repro ${key}\nFull log: ${log}`);
    process.exit(result.status ?? 1);
  }
  rmSync(dir, { recursive: true });
}
