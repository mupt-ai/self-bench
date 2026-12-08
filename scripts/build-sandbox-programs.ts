import { copyFile, cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const outputDirectory = join(root, "dist");

const programs = ["check", "verifier", "compiler", "task-operation", "job"] as const;

const extensions = ["authoring", "reviewer"] as const;

await mkdir(outputDirectory, { recursive: true });
await mkdir(join(outputDirectory, "harnesses/harbor/runtime"), { recursive: true });
for (const asset of [
  "harbor_agents.py",
  "harbor_gateway.py",
  "harbor_dari.py",
  "harbor_muse.py",
  "harbor_smoke.py",
  "registry_auth.py",
  "selfbench_daytona.py",
  "selfbench_vercel.py",
  "selfbench_e2b.py",
  "selfbench_modal.py",
  "selfbench_prepare.py",
]) {
  await copyFile(
    join(root, "src/harnesses/harbor/runtime", asset),
    join(outputDirectory, "harnesses/harbor/runtime", asset),
  );
}
await copyFile(
  join(root, "src/evaluation/cost/dari/capture.cjs"),
  join(outputDirectory, "harnesses/harbor/runtime/dari_capture.cjs"),
);
await Promise.all([
  ...extensions.map(async (extension) => {
    // pi loads each extension file standalone, so shared modules are bundled in while pi's own
    // API and TypeBox stay external and resolve inside the sandbox exactly as before.
    const result = await Bun.build({
      entrypoints: [join(root, "src/harnesses/pi/extensions", `${extension}.ts`)],
      outdir: outputDirectory,
      naming: `extension-${extension}.bundle.js`,
      target: "node",
      format: "esm",
      external: ["@earendil-works/pi-coding-agent", "@sinclair/typebox"],
    });
    if (!result.success) {
      throw new AggregateError(result.logs, `failed to bundle ${extension} extension`);
    }
  }),
  ...programs.map(async (program) => {
    const result = await Bun.build({
      entrypoints: [join(root, "src/sandbox/programs", `${program}.ts`)],
      outdir: outputDirectory,
      naming: `sandbox-${program}.bundle.js`,
      target: "node",
    });
    if (!result.success) {
      throw new AggregateError(result.logs, `failed to bundle sandbox ${program} program`);
    }
  }),
]);

await Promise.all(
  ["generation/task/runtime", "runtime"].map((path) =>
    cp(join(root, "src/generation/task/runtime"), join(outputDirectory, path), {
      recursive: true,
    }),
  ),
);
await Promise.all(
  ["generation/pipeline/prompts", "evaluation/summaries/prompts"].map((path) =>
    cp(join(root, "src", path), join(outputDirectory, path), { recursive: true }),
  ),
);
