import { shellQuote } from "../../../lib/util.js";
import {
  ensureSystemDeps,
  execChecked,
  installAgent,
  npmGlobalInstall,
  nvmNodeInstallSnippet,
} from "../agent-setup.js";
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

/** Installs Pi inside the task sandbox (as in Harbor / Codex), then limits network egress. */
export async function preparePi(
  ctx: AgentRunContext,
  retryIf?: (error: unknown) => boolean,
): Promise<string> {
  const { name, version } = piSpec(ctx.kwargs.version);
  const spec = `${name}@${version}`;
  const nvmHome = ctx.agentUser
    ? `$(awk -F: -v u=${shellQuote(ctx.agentUser)} '$1==u{print $6}' /etc/passwd)`
    : "$HOME";
  await installAgent(
    ctx,
    async () => {
      await ensureSystemDeps(ctx.env, ["curl", "bash", "ca-certificates", "ripgrep"], ctx.signal);
      await execChecked(
        ctx.env,
        `set -euo pipefail; ${nvmNodeInstallSnippet()} && ${npmGlobalInstall(spec)} && pi --version`,
        {
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: "install pi",
        },
      );
      await ctx.env
        .exec(
          `H="${nvmHome}"; if [ -s "$H/.nvm/nvm.sh" ]; then export NVM_DIR="$H/.nvm"; . "$NVM_DIR/nvm.sh"; fi; for bin in node pi; do P="$(command -v "$bin" 2>/dev/null || true)"; if [ -n "$P" ] && [ "$P" != "/usr/local/bin/$bin" ]; then ln -sf "$P" "/usr/local/bin/$bin"; fi; done`,
          { user: "root" },
        )
        .catch(() => undefined);
    },
    retryIf ? { retryIf } : {},
  );
  return "pi";
}
