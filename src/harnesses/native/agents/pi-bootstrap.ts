import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../../lib/process.js";
import { shellQuote } from "../../../lib/util.js";
import { withTemporaryDirectory } from "../../../sandbox/temporary.js";
import { execChecked, retryInstall } from "../agent-setup.js";
import type { AgentRunContext } from "./pi-muse.js";

const NODE_VERSION = "22.24.0";
const NODE_SHA256 = {
  x64: "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
  arm64: "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
  "x64-musl": "4dc8f91eccdc680afdffcd17c3bd4e4cbc87c3790e2d92973f4dbbe0de06c069",
  "arm64-musl": "60bb95ef0d6f6af7335841377060ff4a2f100450620fc06dd61b2578de506903",
};

const ALPINE_GCC_VERSION = "15.2.0-r2";
const ALPINE_GCC = {
  x86_64: {
    libgcc: "4279d14cbf43311312d3a7d43619f4c15ede2e46d5608ba421ed157ded57c700",
    "libstdc++": "d4be2967a06d78b499f5e136323f4ebe51ad367b381933b3369539499c4f5752",
  },
  aarch64: {
    libgcc: "eaaafda78fde1c904e1741680ddea91649f051e29a343152c8a4327605704b0f",
    "libstdc++": "10d72e25f6fcc0f3d9fdd801c9bdaed81d6e836aa2b65b63f25d2d97f860a7d1",
  },
};

async function stageMuslLibraries(
  root: string,
  stage: string,
  arch: keyof typeof ALPINE_GCC,
  options: { signal?: AbortSignal },
): Promise<void> {
  const lib = join(stage, "lib");
  await mkdir(lib);
  for (const [pkg, file] of [
    ["libgcc", "libgcc_s.so.1"],
    ["libstdc++", "libstdc++.so.6.0.34"],
  ] as const) {
    const apk = join(root, pkg + ".apk");
    const url = `https://dl-cdn.alpinelinux.org/alpine/v3.23/main/${arch}/${pkg}-${ALPINE_GCC_VERSION}.apk`;
    await runCommand("curl", ["-fsS", "--proto", "=https", "-o", apk, url], {
      ...options,
      timeoutMs: 90_000,
    });
    if (
      createHash("sha256")
        .update(await readFile(apk))
        .digest("hex") !== ALPINE_GCC[arch][pkg]
    ) {
      throw new Error(`Alpine ${pkg} checksum mismatch for ${arch}`);
    }
    await runCommand(
      "tar",
      ["-xzf", apk, "-C", lib, "--strip-components=2", `usr/lib/${file}`],
      options,
    );
  }
  // The sandbox upload carries regular files, not symlinks.
  await copyFile(join(lib, "libstdc++.so.6.0.34"), join(lib, "libstdc++.so.6"));
  // Node's loader needs its own libraries; child commands keep the task's search path.
  await writeFile(
    join(stage, "restore-library-path.cjs"),
    `
const original = process.env.SELFBENCH_PI_LIBRARY_PATH;
if (original) process.env.LD_LIBRARY_PATH = original;
else delete process.env.LD_LIBRARY_PATH;
delete process.env.SELFBENCH_PI_LIBRARY_PATH;
`,
  );
}

function piSpec(requested: unknown): { name: string; version: string } {
  const version = (typeof requested === "string" && requested.trim()) || "latest";
  // Pass only registry versions/tags to npm on the worker, never a user-controlled URL or path.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/.test(version)) {
    throw new Error("Pi version must be a package version or registry tag");
  }
  const legacy = /^0\.(\d+)\./.exec(version);
  const name =
    legacy && Number(legacy[1]) < 74
      ? "@mariozechner/pi-coding-agent"
      : "@earendil-works/pi-coding-agent";
  return { name, version };
}

/** Stages a runtime from the worker, without giving the task sandbox package registry egress. */
export async function preparePi(ctx: AgentRunContext): Promise<string> {
  const { name, version } = piSpec(ctx.kwargs.version);
  const commandOptions = ctx.signal ? { signal: ctx.signal } : {};
  const platform = await execChecked(
    ctx.env,
    [
      "arch=$(uname -m);",
      'if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then arch="$arch-musl"; fi;',
      'printf "%s\\n" "$arch"',
    ].join(" "),
    { ...commandOptions, label: "detect Pi runtime platform" },
  );
  const arch = platform.stdout
    .trim()
    .replace(/^x86_64/, "x64")
    .replace(/^aarch64/, "arm64");
  if (arch !== "x64" && arch !== "arm64" && arch !== "x64-musl" && arch !== "arm64-musl") {
    throw new Error(`Unsupported Pi runtime platform: ${arch}`);
  }
  const musl = arch.endsWith("-musl");
  const dist = musl
    ? "https://unofficial-builds.nodejs.org/download/release"
    : "https://nodejs.org/dist";
  const nodeRoot = `node-v${NODE_VERSION}-linux-${arch}`;
  const remote = `/tmp/selfbench-pi-${randomUUID()}`;

  let cliPath = "";
  await retryInstall(
    async () => {
      cliPath = await withTemporaryDirectory("sb-pi-", async (root) => {
        const stage = join(root, "pi");
        await mkdir(join(stage, "bin"), { recursive: true });
        const archive = join(root, "node.tar.gz");
        await runCommand(
          "curl",
          [
            "-fsS",
            "--proto",
            "=https",
            "-o",
            archive,
            `${dist}/v${NODE_VERSION}/${nodeRoot}.tar.gz`,
          ],
          { ...commandOptions, timeoutMs: 90_000 },
        );
        if (
          createHash("sha256")
            .update(await readFile(archive))
            .digest("hex") !== NODE_SHA256[arch]
        ) {
          throw new Error(`Node ${NODE_VERSION} checksum mismatch for ${arch}`);
        }
        await runCommand(
          "tar",
          [
            "-xzf",
            archive,
            "-C",
            join(stage, "bin"),
            "--strip-components=2",
            `${nodeRoot}/bin/node`,
          ],
          commandOptions,
        );
        if (musl)
          await stageMuslLibraries(
            root,
            stage,
            arch === "arm64-musl" ? "aarch64" : "x86_64",
            commandOptions,
          );
        // Take npm's integrity checks, but do not run dependency scripts or load the worker's npm config.
        await writeFile(join(stage, "package.json"), '{"private":true}\n');
        await runCommand(
          "npm",
          [
            "install",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--omit=dev",
            "--save-exact",
            "--registry=https://registry.npmjs.org",
            "--strict-ssl=true",
            "--os=linux",
            `--cpu=${arch.replace(/-musl$/, "")}`,
            `--libc=${musl ? "musl" : "glibc"}`,
            `${name}@${version}`,
          ],
          {
            ...commandOptions,
            cwd: stage,
            timeoutMs: 120_000,
            env: {
              PATH: process.env.PATH,
              HOME: root,
              npm_config_userconfig: join(root, "user.npmrc"),
              npm_config_globalconfig: join(root, "global.npmrc"),
            },
          },
        );
        const manifest = JSON.parse(
          await readFile(join(stage, "node_modules", name, "package.json"), "utf8"),
        );
        const cli: unknown = manifest.bin?.pi;
        if (typeof cli !== "string" || !cli.startsWith("dist/") || cli.split("/").includes("..")) {
          throw new Error("Installed Pi package does not declare a CLI");
        }
        ctx.signal?.throwIfAborted();
        await ctx.env.uploadDir(stage, remote);
        return cli;
      });
    },
    { ...commandOptions, ...(ctx.onLog ? { onLog: ctx.onLog } : {}) },
  );

  const node = shellQuote(`${remote}/bin/node`);
  const cli = shellQuote(`${remote}/node_modules/${name}/${cliPath}`);
  const entry = musl
    ? `SELFBENCH_PI_LIBRARY_PATH="${"${LD_LIBRARY_PATH-}"}" LD_LIBRARY_PATH=${shellQuote(`${remote}/lib`)} ${node} --require ${shellQuote(`${remote}/restore-library-path.cjs`)} ${cli}`
    : `${node} ${cli}`;
  await execChecked(ctx.env, `${entry} --version`, {
    ...commandOptions,
    ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
    label: "start staged pi",
  });
  return entry;
}
