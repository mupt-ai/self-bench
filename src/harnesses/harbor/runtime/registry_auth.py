"""Scoped pull credentials shared by Harbor adapters; never task/container environment."""

from __future__ import annotations

import base64
import json
import os
import tempfile
from pathlib import Path


def registry_login() -> tuple[str, str, str] | None:
    host = os.environ.get("SELFBENCH_REGISTRY_HOST")
    password = os.environ.get("SELFBENCH_REGISTRY_PASSWORD")
    if not host or not password:
        return None
    return host, os.environ.get("SELFBENCH_REGISTRY_USERNAME", "selfbench"), password


async def stage_compose_login(run, upload) -> None:
    """Gives a compose task's trusted DinD host the pull grant, never its mounted build context.

    `run(command)` runs a shell command as root on that host and returns Harbor's exec result;
    `upload(source, target)` copies a file onto it.
    """
    login = registry_login()
    if not login:
        return
    result = await run("mkdir -p /root/.docker")
    if result.return_code != 0:
        raise RuntimeError("Could not prepare compose registry authentication")
    host, username, password = login
    auth = base64.b64encode(f"{username}:{password}".encode()).decode()
    with tempfile.TemporaryDirectory(prefix="selfbench-pull-") as root:
        path = Path(root) / "config.json"
        path.write_text(json.dumps({"auths": {host: {"auth": auth}}}))
        path.chmod(0o600)
        await upload(path, "/root/.docker/config.json")


async def clear_compose_login(run) -> None:
    """Removes what `stage_compose_login` put on the DinD host once its trial has started."""
    if not registry_login():
        return
    result = await run("rm -f /root/.docker/config.json")
    if result.return_code != 0:
        raise RuntimeError("Could not clear compose registry authentication")
