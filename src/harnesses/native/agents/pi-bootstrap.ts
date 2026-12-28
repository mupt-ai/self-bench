import { ensureSystemDeps, execChecked, installAgent, npmGlobalInstall } from "../agent-setup.js";
import type { AgentRunContext } from "./pi-muse.js";

function piSpec(requested: unknown): { name: string; version: string } {
  const version = (typeof requested === "string" && requested.trim()) || "latest";
  // Pass only registry versions/tags to npm, never a user-controlled URL or path.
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

/**
 * Installs Node 22 + Pi system-wide as root inside the task sandbox (works for both Alpine/musl
 * and Debian/Ubuntu, whether the agent runs as root, an explicit `agentUser`, or an image's
 * non-root default user), symlinks `node` and `pi` into `/usr/local/bin`, and limits network egress.
 */
export async function preparePi(
  ctx: AgentRunContext,
  retryIf?: (error: unknown) => boolean,
): Promise<string> {
  const { name, version } = piSpec(ctx.kwargs.version);
  const spec = `${name}@${version}`;
  const nodeSetup = [
    "if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then",
    "  if ! command -v npm >/dev/null 2>&1; then apk add --no-cache nodejs npm; fi;",
    "else",
    '  export NVM_DIR="/usr/local/nvm";',
    '  mkdir -p "$NVM_DIR" && chmod a+rX "$NVM_DIR";',
    '  if [ ! -s "$NVM_DIR/nvm.sh" ]; then',
    "    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | PROFILE=/dev/null bash;",
    "  fi;",
    '  . "$NVM_DIR/nvm.sh";',
    "  nvm install 22 && nvm alias default 22;",
    "fi",
  ].join(" ");
  const linkBins = [
    "mkdir -p /usr/local/bin",
    'for bin in node pi; do P="$(command -v "$bin" 2>/dev/null || true)"; if [ -n "$P" ] && [ "$P" != "/usr/local/bin/$bin" ]; then ln -sf "$P" "/usr/local/bin/$bin"; fi; done',
  ].join(" && ");

  await installAgent(
    ctx,
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "ca-certificates", "ripgrep"], ctx.signal);
      await execChecked(
        ctx.env,
        `set -euo pipefail; umask 022; ${nodeSetup} && ${npmGlobalInstall(spec)} && ${linkBins}`,
        {
          user: "root",
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install pi",
        },
      );
      await execChecked(ctx.env, "pi --version", {
        ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        label: "verify pi",
      });
    },
    retryIf ? { retryIf } : {},
  );
  return "pi";
}
