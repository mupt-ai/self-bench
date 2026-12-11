"""Daytona pulls portable images with a short-lived registry entry scoped to this task."""

from __future__ import annotations

from functools import cached_property
import hashlib
from uuid import uuid4

from daytona_api_client_async.api.docker_registry_api import DockerRegistryApi
from daytona_api_client_async.models.create_docker_registry import CreateDockerRegistry
from harbor.environments.daytona import DaytonaEnvironment
from registry_auth import clear_compose_login, registry_login, stage_compose_login


class SelfBenchDaytonaEnvironment(DaytonaEnvironment):
    @cached_property
    def environment_id(self) -> str:
        image = getattr(getattr(self, "task_env_config", None), "docker_image", None)
        if image and not getattr(self, "_compose_mode", False):
            # A prebuilt image's snapshot identity depends only on `docker_image` (not scripts in
            # `environment_dir`), so agent and verifier sharing a base image reuse one snapshot.
            return hashlib.sha256(image.encode("utf-8")).hexdigest()[:32]
        return super().environment_id

    def _root_exec(self, command):
        return self._sandbox_exec(command, user="root")

    async def _sdk_upload_dir(self, source_dir, target_dir):
        if self._compose_mode:
            await stage_compose_login(self._root_exec, self._sdk_upload_file)
        return await super()._sdk_upload_dir(source_dir, target_dir)

    async def _create_sandbox(self, params, daytona=None):
        login = registry_login()
        image = self.task_env_config.docker_image
        if self._compose_mode or not login or not image or not image.startswith(f"{login[0]}/"):
            return await super()._create_sandbox(params=params, daytona=daytona)
        client = daytona or await self._client_manager.get_client()
        registry = DockerRegistryApi(client._api_client)
        host, username, password = login
        # Different tasks use different registry projects, avoiding cross-task credential races.
        project = image.removeprefix(f"{host}/").split("@", 1)[0]
        entry = await registry.create_registry(CreateDockerRegistry(
            name=f"selfbench-{uuid4().hex}", url=host, project=project,
            username=username, password=password,
        ))
        try:
            return await super()._create_sandbox(params=params, daytona=client)
        finally:
            await registry.delete_registry(entry.id)

    async def start(self, force_build):
        try:
            return await super().start(force_build)
        finally:
            if self._compose_mode and self._sandbox:
                await clear_compose_login(self._root_exec)
