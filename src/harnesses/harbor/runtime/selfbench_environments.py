"""Consolidated SelfBench Harbor environment adapters (Modal, Daytona, Vercel, E2B).

Unifies scoped private-registry authentication, prebuilt image cache keying, compose DinD
login staging/cleanup, and provider-specific reliability fixes without monkeypatching Harbor.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import random
import re
import shlex
import tempfile
import time
import uuid
from collections.abc import Awaitable, Callable
from functools import cached_property
from pathlib import Path
from typing import TypeVar

T = TypeVar("T")

# Shared policy constants.
SANDBOX_LIFETIME_SECS = 3 * 60 * 60
SANDBOX_IDLE_SECS = 30 * 60
E2B_TAG = "default"
CAPACITY_WAIT_SECS = (15, 120)
BUILD_POLL_SECS = (10, 60)
RECONNECTS = 6
RECONNECT_WAIT_SECS = 2
REGISTRY_RETRIES = 6
REGISTRY_WAIT_SECS = 2
PLAN_LIMIT = re.compile(r"Timeout cannot be greater than (\d+) hours?")
MEMORY_LIMIT = re.compile(r"Memory can't be higher than (\d+) MiB")
IMAGE_ENV = "/etc/profile.d/selfbench-image-env.sh"
PREPARED = "SELFBENCH_E2B_TEMPLATES_PREPARED"
TEMPLATE_SUFFIX = "__env"
DOCKER_HUB = "registry-1.docker.io"
MANIFEST_TYPES = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


def registry_login() -> tuple[str, str, str] | None:
    host = os.environ.get("SELFBENCH_REGISTRY_HOST")
    password = os.environ.get("SELFBENCH_REGISTRY_PASSWORD")
    if not host or not password:
        return None
    return host, os.environ.get("SELFBENCH_REGISTRY_USERNAME", "selfbench"), password


def registry_image_login(image: str | None) -> tuple[str, str, str] | None:
    login = registry_login()
    return login if login and image and image.startswith(f"{login[0]}/") else None


def prebuilt_image_hash(image: str, length: int = 32) -> str:
    return hashlib.sha256(image.encode("utf-8")).hexdigest()[:length]


async def stage_compose_login(run, upload) -> None:
    login = registry_login()
    if not login:
        return
    if (await run("mkdir -p /root/.docker")).return_code != 0:
        raise RuntimeError("Could not prepare compose registry authentication")
    host, username, password = login
    auth = base64.b64encode(f"{username}:{password}".encode()).decode()
    with tempfile.TemporaryDirectory(prefix="selfbench-pull-") as root:
        path = Path(root) / "config.json"
        path.write_text(json.dumps({"auths": {host: {"auth": auth}}}))
        path.chmod(0o600)
        await upload(path, "/root/.docker/config.json")


async def clear_compose_login(run) -> None:
    if registry_login() and (await run("rm -f /root/.docker/config.json")).return_code != 0:
        raise RuntimeError("Could not clear compose registry authentication")


class _ComposeAuthMixin:
    """Stages and cleans up Docker registry auth on compose DinD hosts across providers."""

    def _is_compose(self) -> bool:
        return bool(getattr(self, "_compose_mode", False) or getattr(self, "_compose", False))

    async def _sdk_upload_dir(self, source_dir, target_dir):
        if self._is_compose():
            await stage_compose_login(self._root_exec, self._sdk_upload_file)
        return await super()._sdk_upload_dir(source_dir, target_dir)

    async def start(self, force_build):
        try:
            return await super().start(force_build)
        finally:
            if self._is_compose() and getattr(self, "_sandbox", None):
                await clear_compose_login(self._root_exec)


class PullAuthenticatedBuilder:
    """Vercel image-mirroring wrapper authenticating only source-registry reads."""

    def __init__(self, module, login, image):
        self.module, self.login, self.image = module, login, image

    def __getattr__(self, name):
        return getattr(self.module, name)

    async def create_sandbox(self, **kwargs):
        sandbox = await self.module.create_sandbox(**kwargs)
        host, username, password = self.login
        auth = base64.b64encode(f"{username}:{password}".encode()).decode()
        name = self.image.removeprefix(f"{host}/").split("@", 1)[0]
        m = self.module
        transform = (m.NetworkPolicyTransform(headers={"Authorization": f"Basic {auth}"}),)
        try:
            await sandbox.update_network_policy(m.NetworkPolicy.custom(allow={
                "*": (),
                host: (
                    m.NetworkPolicyRule(transform=transform, match=m.NetworkPolicyRequestMatcher(
                        method=("GET", "HEAD"), path=m.NetworkPolicyMatcher.exact("/v2/"),
                    )),
                    m.NetworkPolicyRule(transform=transform, match=m.NetworkPolicyRequestMatcher(
                        method=("GET", "HEAD"), path=m.NetworkPolicyMatcher.starts_with(f"/v2/{name}/"),
                    )),
                ),
            }))
        except BaseException:
            await sandbox.destroy()
            raise
        return sandbox


def failed_build(name: str, response) -> str:
    reason = getattr(response, "reason", None)
    lines = [getattr(e, "message", str(e)) for e in getattr(reason, "log_entries", None) or []]
    detail = "\n".join([getattr(reason, "message", None) or "", *lines[-20:]]).strip()
    return f"E2B could not make the task's image into template {name}" + (f": {detail}" if detail else "")


def mib(amount: int) -> str:
    return f"{amount // 1024} GiB" if amount % 1024 == 0 else f"{amount} MiB"


def image_env(config: dict) -> dict[str, str]:
    return dict(entry.split("=", 1) for entry in config.get("Env") or [] if "=" in entry)


def profile_script(env: dict[str, str]) -> str:
    return "".join(
        f"export {name}={shlex.quote(value)}\n" if name == "PATH"
        else f'[ -n "${{{name}+set}}" ] || export {name}={shlex.quote(value)}\n'
        for name, value in env.items()
    )


def image_parts(image: str) -> tuple[str, str, str]:
    name, _, digest = image.partition("@")
    first, _, rest = name.partition("/")
    if rest and ("." in first or ":" in first or first == "localhost"):
        host, repository = first, rest
    else:
        host, repository = DOCKER_HUB, name
    if host in ("docker.io", "index.docker.io", DOCKER_HUB):
        host = DOCKER_HUB
        if "/" not in repository:
            repository = f"library/{repository}"
    tag = "latest"
    if ":" in repository.rsplit("/", 1)[-1]:
        repository, tag = repository.rsplit(":", 1)
    return host, repository, digest or tag


async def patient(request: Callable[[], Awaitable]):
    for attempt in range(REGISTRY_RETRIES):
        response = await request()
        if response.status_code != 429 and response.status_code < 500:
            return response
        after = response.headers.get("retry-after", "")
        delay = float(after) if after.isdigit() else REGISTRY_WAIT_SECS * 2**attempt
        await asyncio.sleep(delay * random.uniform(1, 1.25))
    return await request()


async def token(challenge: str, repository: str, grant: tuple[str, str] | None) -> str:
    import httpx

    fields = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
    params = {"scope": fields.get("scope") or f"repository:{repository}:pull"}
    if fields.get("service"):
        params["service"] = fields["service"]
    async with httpx.AsyncClient(follow_redirects=True, timeout=60) as client:
        response = await patient(lambda: client.get(fields["realm"], params=params, auth=grant))
        body = response.raise_for_status().json()
    return body.get("token") or body["access_token"]


async def image_config(image: str, grant: tuple[str, str] | None = None) -> dict:
    import httpx

    host, repository, reference = image_parts(image)
    async with httpx.AsyncClient(
        base_url=f"https://{host}/v2/{repository}", follow_redirects=True, timeout=60
    ) as client:
        headers: dict[str, str] = {}

        async def get(path: str, accept: str | None = None):
            extra = {"accept": accept} if accept else {}
            response = await patient(lambda: client.get(path, headers={**headers, **extra}, auth=grant))
            challenge = response.headers.get("www-authenticate", "")
            if response.status_code == 401 and challenge.lower().startswith("bearer "):
                headers["authorization"] = f"Bearer {await token(challenge, repository, grant)}"
                response = await patient(lambda: client.get(path, headers={**headers, **extra}, auth=None))
            return response.raise_for_status()

        found = (await get(f"/manifests/{reference}", MANIFEST_TYPES)).json()
        if "manifests" in found:
            platform = next(
                c for c in found["manifests"]
                if c.get("platform", {}).get("os") == "linux"
                and c.get("platform", {}).get("architecture") == "amd64"
            )
            found = (await get(f"/manifests/{platform['digest']}", MANIFEST_TYPES)).json()
        return (await get(f"/blobs/{found['config']['digest']}")).json().get("config") or {}


async def dockerfile_env(path: str) -> dict[str, str]:
    from dockerfile_parse import DockerfileParser

    parsed = DockerfileParser(path)
    if sum(inst["instruction"] == "FROM" for inst in parsed.structure) > 1:
        raise ValueError("Multi-stage Dockerfiles are not supported")
    base = parsed.baseimage
    inherited = image_env(await image_config(base)) if base and base != "scratch" else {}
    return {**inherited, **DockerfileParser(path, env_replace=True, parent_env=inherited).envs}


def _modal_class():
    from modal import Image, Secret
    from harbor.environments.modal import ModalEnvironment

    class SelfBenchModalEnvironment(_ComposeAuthMixin, ModalEnvironment):
        def __init__(
            self, *args,
            sandbox_timeout_secs: int = SANDBOX_LIFETIME_SECS,
            sandbox_idle_timeout_secs: int | None = SANDBOX_IDLE_SECS,
            **kwargs,
        ):
            super().__init__(
                *args,
                sandbox_timeout_secs=sandbox_timeout_secs,
                sandbox_idle_timeout_secs=sandbox_idle_timeout_secs,
                **kwargs,
            )

        def _root_exec(self, command):
            return self._sdk_exec(command)

        async def _create_sandbox(self, **kwargs):
            image = self.task_env_config.docker_image
            login = None if self._compose_mode else registry_image_login(image)
            if login:
                _, username, password = login
                self._image = Image.from_registry(
                    image,
                    secret=Secret.from_dict({"REGISTRY_USERNAME": username, "REGISTRY_PASSWORD": password}),
                )
            return await super()._create_sandbox(**kwargs)

    return SelfBenchModalEnvironment


def _daytona_class():
    from daytona_api_client_async.api.docker_registry_api import DockerRegistryApi
    from daytona_api_client_async.models.create_docker_registry import CreateDockerRegistry
    from harbor.environments.daytona import DaytonaEnvironment

    class SelfBenchDaytonaEnvironment(_ComposeAuthMixin, DaytonaEnvironment):
        @cached_property
        def environment_id(self) -> str:
            image = getattr(getattr(self, "task_env_config", None), "docker_image", None)
            if image and not self._is_compose():
                return prebuilt_image_hash(image)
            return super().environment_id

        def _root_exec(self, command):
            return self._sandbox_exec(command, user="root")

        async def _create_sandbox(self, params, daytona=None):
            image = self.task_env_config.docker_image
            login = None if self._compose_mode else registry_image_login(image)
            if not login:
                return await super()._create_sandbox(params=params, daytona=daytona)
            client = daytona or await self._client_manager.get_client()
            registry = DockerRegistryApi(client._api_client)
            host, username, password = login
            project = image.removeprefix(f"{host}/").split("@", 1)[0]
            entry = await registry.create_registry(CreateDockerRegistry(
                name=f"selfbench-{uuid.uuid4().hex}", url=host, project=project,
                username=username, password=password,
            ))
            try:
                return await super()._create_sandbox(params=params, daytona=client)
            finally:
                await registry.delete_registry(entry.id)

    return SelfBenchDaytonaEnvironment


def _vercel_class():
    from harbor.environments.vercel import VercelSandboxEnvironment, environment as runtime
    from harbor.models.task.config import NetworkMode

    class SelfBenchVercelEnvironment(_ComposeAuthMixin, VercelSandboxEnvironment):
        @staticmethod
        def _vercel_network_policy(network_policy):
            policy = runtime.VercelNetworkPolicy
            if network_policy.network_mode == NetworkMode.PUBLIC:
                return policy.allow_all()
            if network_policy.network_mode == NetworkMode.NO_NETWORK:
                return policy.deny_all()
            return policy.custom(allow={host: () for host in network_policy.allowed_hosts})

        def _effective_network_policy(self, network_policy):
            injection = self._credential_injection_rules()
            if not injection or network_policy.network_mode == NetworkMode.NO_NETWORK:
                return self._vercel_network_policy(network_policy)
            allow = {
                host: ()
                for host in (("*",) if network_policy.network_mode == NetworkMode.PUBLIC else network_policy.allowed_hosts)
            }
            allow.update(injection)
            return runtime.VercelNetworkPolicy.custom(allow=allow)

        def _root_exec(self, command):
            return self._sandbox_exec(command, sudo=True)

        async def _prepare_vcr_image(self, *, force_build):
            image = self.task_env_config.docker_image
            login = None if self._compose else registry_image_login(image)
            if not login:
                return await super()._prepare_vcr_image(force_build=force_build)
            scope = await runtime.resolve_vcr_scope()
            with tempfile.TemporaryDirectory(prefix="selfbench-vcr-empty-") as empty:
                self._resolved_task_image = await runtime.build_or_mirror_task_image(
                    PullAuthenticatedBuilder(runtime.vercel_sandbox_module, login, image),
                    scope=scope, environment_dir=Path(empty), docker_image=image,
                    builder_image=self._builder_image,
                    build_timeout_sec=int(self.task_env_config.build_timeout_sec),
                    force=force_build, force_scope=str(self.trial_paths.trial_dir.parent.resolve()),
                )
            return True

    return SelfBenchVercelEnvironment


def _e2b_class():
    from e2b import (
        AsyncTemplate, BuildException, BuildInfo, RateLimitException,
        SandboxException, Template, TemplateBuildStatus,
    )
    import harbor.environments.e2b as harbor_e2b
    from harbor.environments.e2b import E2BEnvironment

    class SelfBenchE2BEnvironment(E2BEnvironment):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            image = getattr(getattr(self, "task_env_config", None), "docker_image", None)
            name = getattr(self, "environment_name", None)
            if image and name:
                self._template_name = f"{name}__{prebuilt_image_hash(image, 12)}".replace("/", "__").replace(".", "-")
            self._template_name += TEMPLATE_SUFFIX

        async def _when_free(self, what: str, start: Callable[[], Awaitable[T]]) -> T:
            wait, most = CAPACITY_WAIT_SECS
            while True:
                try:
                    return await start()
                except RateLimitException as error:
                    delay = wait * random.uniform(0.75, 1.25)
                    self.logger.warning(f"E2B refused the {what} ({error}); asking again in {delay:.0f}s")
                    await asyncio.sleep(delay)
                    wait = min(wait * 2, most)

        async def _create_sandbox(self):
            async def create():
                try:
                    return await super(SelfBenchE2BEnvironment, self)._create_sandbox()
                except SandboxException as error:
                    limit = PLAN_LIMIT.search(str(error))
                    refused = getattr(error, "status_code", None) == 400 or str(error).startswith("400:")
                    if not refused or not limit:
                        raise
                    hours = int(limit[1])
                    raise SandboxException(
                        f"This E2B key's plan allows sandboxes of at most {hours} hour"
                        f"{'' if hours == 1 else 's'}, and SelfBench trials run in 24-hour sandboxes. "
                        "Use an E2B key on a plan that allows 24-hour sandboxes, such as Pro."
                    ) from error

            return await self._when_free("sandbox", create)

        async def _create_template(self):
            try:
                await self._when_free(f"template build {self._template_name}", self._build_template)
            except BuildException as error:
                if str(error) == "build was cancelled" and await self._template_ready():
                    return
                limit = MEMORY_LIMIT.search(str(error))
                if not str(error).startswith("400:") or not limit:
                    raise
                raise BuildException(
                    f"This E2B key's plan allows sandboxes of at most {mib(int(limit[1]))} of memory, "
                    f"and this task asks for {mib(self._effective_memory_mb)}. Ask E2B support "
                    "(support@e2b.dev) to raise the team's memory limit, or run the task on another sandbox."
                ) from error

        async def _dispatch_live(self, command, *, cwd, env, timeout_sec, user, on_stdout):
            # Use the pinned Harbor dispatch retry policy; a command with a pid is never re-run.
            dispatch = self._dispatch_command.retry.copy()
            return await dispatch(
                self._sandbox.commands.run, cmd=command, background=True, cwd=cwd,
                envs=env, timeout=timeout_sec or 0, user=user, on_stdout=on_stdout,
            )

        async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
            from e2b.exceptions import TimeoutException
            from e2b.sandbox.commands.command_handle import CommandExitException
            from harbor.environments.base import ExecResult

            activity = None
            if "codex exec " in command and "--json " in command and "/codex.txt" in command:
                from selfbench_activity import CodexActions

                activity = CodexActions()
            dispatch = self._dispatch_live if activity else self._dispatch_command
            callback = {"on_stdout": activity.feed} if activity else {}
            status = f"/tmp/.selfbench-exit-{uuid.uuid4().hex}"
            user = self._resolve_user(user)
            handle = await dispatch(
                f"trap 'printf %s $? > {status}' EXIT\n{command}",
                cwd=harbor_e2b.effective_exec_cwd(cwd, self.task_env_config.workdir, self._workdir),
                env=self._merge_env(env),
                timeout_sec=timeout_sec,
                user=str(user) if user is not None else "root",
                **callback,
            )
            pid = handle.pid
            deadline = time.monotonic() + timeout_sec if timeout_sec else None
            stdout: list[str] = []
            stderr: list[str] = []

            def ended(code: int, out: str = "", err: str = "") -> ExecResult:
                return ExecResult(stdout="".join(stdout) + out, stderr="".join(stderr) + err, return_code=code)

            dropped: Exception | None = None
            for attempt in range(RECONNECTS + 1):
                if attempt:
                    await asyncio.sleep(RECONNECT_WAIT_SECS * 2 ** (attempt - 1))
                    code = await self._exit_status(status)
                    if code is not None:
                        return ended(code)
                    remaining = 0 if deadline is None else deadline - time.monotonic()
                    if deadline is not None and remaining <= 0:
                        raise TimeoutException(f"Command exceeded its {timeout_sec}s time limit")
                    try:
                        if activity:
                            activity.reset()
                        handle = await self._sandbox.commands.connect(pid, timeout=remaining, **callback)
                    except Exception as error:
                        self.logger.warning(f"Reconnecting to pid {pid} failed ({error})")
                        continue
                try:
                    result = await handle.wait()
                    return ended(result.exit_code, result.stdout, result.stderr)
                except CommandExitException as exited:
                    return ended(exited.exit_code, exited.stdout, exited.stderr)
                except TimeoutException:
                    raise
                except Exception as error:
                    stdout.extend(getattr(handle, "_stdout_chunks", []))
                    stderr.extend(getattr(handle, "_stderr_chunks", []))
                    dropped = error
                    self.logger.warning(f"E2B dropped the stream of pid {pid} ({error})")
            code = await self._exit_status(status)
            if code is not None:
                return ended(code)
            assert dropped is not None
            raise dropped

        async def _exit_status(self, path: str) -> int | None:
            try:
                if not await self._sandbox.files.exists(path):
                    return None
                return int((await self._sandbox.files.read(path)).strip())
            except Exception:
                return None

        async def _does_template_exist(self) -> bool:
            return await self._when_free("template lookup", self._template_ready)

        async def _template_ready(self) -> bool:
            if not await super()._does_template_exist():
                return False
            name = self._template_name
            build = await self._default_build()
            first, most = BUILD_POLL_SECS
            wait = first
            while build is not None:
                info = BuildInfo(template_id=name, build_id=build, name=name, alias=name, tags=[E2B_TAG])
                try:
                    response = await AsyncTemplate.get_build_status(info)
                    status = response.status
                except BuildException as error:
                    if str(error) != f"400: Build '{build}' not found":
                        raise
                    response, status = None, None
                if status == TemplateBuildStatus.READY:
                    return True
                if status is None or status == TemplateBuildStatus.ERROR:
                    current = await self._default_build()
                    if current is None or current == build:
                        if status == TemplateBuildStatus.ERROR and os.environ.get(PREPARED) == "1":
                            raise BuildException(failed_build(name, response))
                        self.logger.warning(f"Template {name} build {build} did not finish; building it again")
                        return False
                    self.logger.warning(f"Template {name} build {build} did not finish; waiting for {current}")
                    build, wait = current, first
                    continue
                self.logger.warning(f"Template {name} build {build} is {status.value}; waiting for it")
                await asyncio.sleep(wait)
                wait = min(wait * 2, most)
            return False

        async def _default_build(self) -> str | None:
            tags = await AsyncTemplate.get_tags(self._template_name)
            return next((tag.build_id for tag in tags if tag.tag == E2B_TAG), None)

        async def _build_template(self):
            image = self.task_env_config.docker_image
            login = registry_image_login(image)
            grant = (login[1], login[2]) if login else None
            config: dict = {}
            if image:
                username, password = grant or (None, None)
                config = await image_config(image, grant)
                template = Template().from_image(image=image, username=username, password=password)
                env = image_env(config)
            else:
                dockerfile = str(self._environment_definition_path)
                template = Template(file_context_path=str(self.environment_dir)).from_dockerfile(
                    dockerfile_content_or_path=dockerfile
                )
                env = await dockerfile_env(dockerfile)
            if env:
                template = template.run_cmd(
                    f"printf %s {shlex.quote(profile_script(env))} > {IMAGE_ENV}", user="root"
                )
            if config.get("User"):
                template = template.set_user(config["User"])
            if config.get("WorkingDir"):
                template = template.set_workdir(config["WorkingDir"])
            cpus = None if self._effective_cpus is None else int(self._effective_cpus)
            resources = {"cpu_count": cpus, "memory_mb": self._effective_memory_mb}
            await AsyncTemplate.build(
                template=template,
                alias=self._template_name,
                **{key: value for key, value in resources.items() if value is not None},
            )

    return SelfBenchE2BEnvironment


_FACTORIES = {
    "SelfBenchModalEnvironment": _modal_class,
    "SelfBenchDaytonaEnvironment": _daytona_class,
    "SelfBenchVercelEnvironment": _vercel_class,
    "SelfBenchE2BEnvironment": _e2b_class,
}


def __getattr__(name: str):
    if name in _FACTORIES:
        cls = _FACTORIES[name]()
        globals()[name] = cls
        return cls
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
