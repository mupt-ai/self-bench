"""Run a task's smoke command where the solver runs: its image, user, and network allowlist."""
import os
from pathlib import Path

from harbor.agents.base import BaseAgent

SMOKE = "bash /opt/selfbench-environment/smoke.sh 2>&1"
# Whatever smoke wrote outside .gitignore stays out of agent.patch, so nop grades the snapshot.
RESTORE = "git -C /app reset -q --hard && git -C /app clean -fdq"
# Initializes the agent baseline commit when running on a shared base image (before baking).
INIT_BASE = (
    "chmod 755 /opt/selfbench-environment/smoke.sh /opt/selfbench-environment/services.sh"
    " && git -C /app add -A"
    " && git -C /app -c core.hooksPath=/dev/null commit -qm selfbench-setup --allow-empty --no-verify"
    " && mkdir -p /opt/selfbench"
    " && cp -a /app/.git /opt/selfbench/base.git"
)
OUTPUT_LIMIT = 200_000


class SmokeCheckFailed(Exception):
    """Ends the trial before the verifier: nop results are meaningless if the agent is stuck."""


class SmokeAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "selfbench-smoke"

    def version(self) -> str:
        return "1.0.0"

    async def setup(self, environment) -> None:
        smoke_dir = os.environ.get("SELFBENCH_SMOKE_DIR")
        if not smoke_dir:
            return
        # When verifying against a shared base image, stage smoke.sh, services.sh, and the
        # post-setup baseline commit at runtime instead of baking a new image every turn.
        prep = await environment.exec("mkdir -p /opt/selfbench-environment /opt/selfbench")
        if prep.return_code != 0:
            raise RuntimeError(f"could not prepare /opt/selfbench-environment: {prep.stdout or ''}")
        for name in ("smoke.sh", "services.sh"):
            source = Path(smoke_dir) / name
            if source.is_file():
                await environment.upload_file(source, f"/opt/selfbench-environment/{name}")
        init = await environment.exec(INIT_BASE)
        if init.return_code != 0:
            raise RuntimeError(f"could not initialize agent baseline: {init.stdout or ''}")

    async def run(self, instruction, environment, context) -> None:
        # Harbor calls run() inside the agent phase: [agent] user and network policy both apply.
        result = await environment.exec(SMOKE, cwd="/app")
        context.metadata = {
            "smoke_exit_code": result.return_code,
            "smoke_output": (result.stdout or "")[-OUTPUT_LIMIT:],
        }
        if result.return_code != 0:
            raise SmokeCheckFailed(f"smoke command exited {result.return_code}")
        restore = await environment.exec(RESTORE)
        if restore.return_code != 0:
            raise RuntimeError(f"could not restore /app after smoke: {restore.stdout or ''}")
