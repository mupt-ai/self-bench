import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { callback } from "../tests/support/link-setup.js";

// Resolve the active Docker context before isolating HOME. Inspect reads local
// metadata only. Never forward context files, registry auth or remote endpoints.
function localDockerHost() {
  const result = Bun.spawnSync(
    ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    },
  );
  const host = result.stdout.toString().trim();
  return result.success && /^unix:\/\/\/[^\r\n]+$/.test(host) ? host : undefined;
}

// No operator keys, provider credentials or live gateway URL are accepted. Keep
// test diagnostics (which can contain request objects) out of operator output.
function setup() {
  const { values } = parseArgs({
    options: {
      sdk: { type: "string" },
      origin: { type: "string", default: "https://selfbench.test" },
      docker: { type: "boolean" },
      check: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "bun run link:setup [--check | --docker] [--origin https://selfbench.test] [--sdk PATH_TO_TRUSTED_GATEWAY_PACKAGE]\nSynthetic only. --check verifies registration without running trial fixtures.",
    );
    return 0;
  }
  if (values.check && values.docker) {
    console.error("Choose --check or --docker, not both.");
    return 2;
  }
  let redirectUri: string;
  try {
    redirectUri = callback(values.origin);
  } catch {
    console.error("Use --origin https://selfbench.test without a path, query or credentials.");
    return 2;
  }
  console.log("SelfBench → dedicated Link | disposable local fixture only");
  console.log(`Callback: ${redirectUri}`);
  const dir = mkdtempSync(join(tmpdir(), "selfbench-link-"));
  try {
    const args = ["bun", "test", "--no-env-file"];
    // Until the restricted bootstrap ships, exercise a trusted gateway checkout
    // without editing either package's dependencies or the project's tsconfig.
    if (values.sdk !== undefined) {
      const src = resolve(values.sdk, "src");
      const stub = join(src, "self_host/stub_gateway.ts");
      if (!existsSync(stub)) {
        console.error("Point --sdk at the trusted dari/packages/gateway directory.");
        return 2;
      }
      const config = join(dir, "tsconfig.json");
      writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            paths: {
              "@mupt-ai/dari-gateway/link/*": [join(src, "link/*")],
              "@mupt-ai/dari-gateway/self_host/stub_gateway": [stub],
            },
          },
        }),
      );
      args.push(`--tsconfig-override=${config}`);
    }
    const dockerHost = values.docker ? localDockerHost() : undefined;
    if (values.docker && !dockerHost) {
      console.error(
        "Select a local Docker context with a Unix socket. Remote daemons are not supported.",
      );
      return 2;
    }
    const result = Bun.spawnSync([...args, "tests/gateway/dari-link-private.test.ts"], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
        HOME: dir,
        TMPDIR: dir,
        SB_FIXTURE_DOCKER: values.docker ? "1" : "0",
        SB_FIXTURE_MODE: values.check ? "check" : "setup",
        SB_FIXTURE_CALLBACK: redirectUri,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60000,
    });
    const markers = new Set(result.stdout.toString().split("\n"));
    if (markers.has("link:unsupported")) {
      console.error(
        "Restricted bootstrap unavailable. Use --sdk with a gateway checkout supporting restrictedLinkVersion 1. No fallback.",
      );
      return 1;
    }
    if (!markers.has("link:checked")) {
      console.error(
        "Check failed. Verify the gateway build, exact callback and restricted plan pins.",
      );
      return 1;
    }
    console.log(
      "Verified restricted registration twice with one client. Both plan pins confirmed.",
    );
    if (
      !result.success ||
      (!values.check && (!markers.has("link:benchmark") || !markers.has("link:trials")))
    ) {
      console.error(
        values.docker && !markers.has("link:benchmark")
          ? "Benchmark failed. Check local Docker and cached alpine:3.22. No images are pulled."
          : "Connection failed. Check private ownership and plan-bound child support; no fallback.",
      );
      return 1;
    }
    if (!values.check) {
      console.log("Two signed-in users. Gateway restart and duplicate-run protection passed.");
      console.log(
        `Claude Code 1/1 · Codex 1/1 · ${values.docker ? "offline Docker" : "in-memory"} grading · SQL and API verified.`,
      );
      console.log("Other owner, key substitution and revocation denied. API-key calls: 0.");
    }
    console.log("Fixture removed. No live connection enabled.");
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  process.exitCode = setup();
} catch {
  console.error("Cannot run setup. Check local dependencies and bun run link:setup --help.");
  process.exitCode = 1;
}
