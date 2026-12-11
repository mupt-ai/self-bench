"""Shared Harbor agent mixins, DariPi, and the declarative BYO ContractAgent."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shlex
import tempfile
from pathlib import Path

INSTALL_ATTEMPTS = 3
INSTALL_WAIT_SECS = 10
PI_COMMAND = "pi --print --mode json "
INSTRUCTION_FILE = "/tmp/selfbench-instruction.md"
MAX_ENV_INSTRUCTION_BYTES = 32_768

_PROTOCOL_ENV = {
    "anthropic-messages": ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"),
    "openai-completions": ("OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE"),
    "openai-responses": ("OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE"),
}


async def _retry_install(step):
    for attempt in range(INSTALL_ATTEMPTS):
        try:
            return await step()
        except Exception:
            if attempt == INSTALL_ATTEMPTS - 1:
                raise
            await asyncio.sleep(INSTALL_WAIT_SECS * 2**attempt)


class RetriesInstall:
    """Retries transient sandbox download/TLS failures during agent install up to 3 times."""

    async def install(self, environment):
        return await _retry_install(lambda: super(RetriesInstall, self).install(environment))


class EndsPiOptions:
    """Inserts `--` before Pi's prompt so instructions starting with `-` are not parsed as flags."""

    async def run(self, instruction, environment, context):
        self._pi_prompt = shlex.quote(self.render_instruction(instruction))
        return await super().run(instruction, environment, context)

    async def exec_as_agent(self, environment, command, **kwargs):
        prompt = getattr(self, "_pi_prompt", None)
        if prompt is not None and PI_COMMAND in command:
            argument = f" {prompt} 2>&1 "
            if command.count(argument) != 1:
                raise ValueError("Harbor Pi command changed; cannot end Pi's options before the task")
            command = command.replace(argument, f" -- {prompt} 2>&1 ", 1)
        return await super().exec_as_agent(environment, command, **kwargs)


def canonical_contract_digest(contract: dict) -> str:
    """Matches TypeScript `agentContractDigest` byte-for-byte."""
    ordered: dict = {}
    if contract.get("allowed_hosts"):
        ordered["allowed_hosts"] = sorted(set(contract["allowed_hosts"]))
    if contract.get("env"):
        ordered["env"] = dict(sorted(contract["env"].items()))
    if contract.get("install_cmd"):
        ordered["install_cmd"] = contract["install_cmd"]
    ordered["name"] = contract["name"]
    ordered["protocol"] = contract["protocol"]
    ordered["run_cmd"] = contract["run_cmd"]
    if contract.get("secrets"):
        ordered["secrets"] = sorted(set(contract["secrets"]))
    if contract.get("thinking_env"):
        ordered["thinking_env"] = contract["thinking_env"]
    ordered["version"] = contract["version"]
    payload = json.dumps(ordered, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return f"sha256:{hashlib.sha256(payload.encode('utf-8')).hexdigest()}"


def load_verified_contract(path: str | Path) -> dict:
    contract = json.loads(Path(path).read_text(encoding="utf-8"))
    expected = contract.get("digest")
    actual = canonical_contract_digest(contract)
    if not expected or expected != actual:
        raise ValueError(
            f"Agent contract digest mismatch for {contract.get('name')}: "
            f"expected {expected}, computed {actual}"
        )
    return contract


def _dari_pi_class():
    from harbor.agents.installed.pi import Pi

    class DariPi(RetriesInstall, EndsPiOptions, Pi):
        """Retains Dari's response prices independently of Pi's transcript or catalog pricing."""

        async def exec_as_agent(self, environment, command, **kwargs):
            if PI_COMMAND in command:
                if command.count(PI_COMMAND) != 1:
                    raise ValueError("Harbor Pi command changed; cannot install response pricing")
                capture = Path(__file__).with_name("dari_capture.cjs").read_text()
                await super().exec_as_agent(
                    environment,
                    command="mkdir -p /logs/agent && printf %s " + shlex.quote(capture)
                    + " > /logs/agent/dari_capture.cjs && : > /logs/agent/dari-billing.jsonl",
                )
                command = command.replace(
                    PI_COMMAND, PI_COMMAND + "--extension /logs/agent/dari_capture.cjs ", 1
                )
            return await super().exec_as_agent(environment, command, **kwargs)

    return DariPi


def _contract_agent_class():
    from harbor.agents.base import BaseAgent
    from harbor.agents.installed.base import NonZeroAgentExitCodeError

    class ContractAgent(BaseAgent):
        """Executes any digest-pinned declarative BYO-agent contract inside Harbor."""

        def __init__(self, *args, contract_path: str | None = None, **kwargs):
            if not contract_path:
                raise ValueError("ContractAgent requires contract_path")
            self._contract = load_verified_contract(contract_path)
            super().__init__(*args, **kwargs)

        @staticmethod
        def name() -> str:
            return "selfbench-contract"

        def version(self) -> str:
            return self._contract["digest"]

        def _base_env(self) -> dict[str, str]:
            env = dict(self._contract.get("env") or {})
            for secret_name in self._contract.get("secrets") or ():
                value = os.environ.get(secret_name)
                if not value:
                    raise RuntimeError(f"Required contract secret {secret_name} is not set")
                env[secret_name] = value
            return env

        async def setup(self, environment) -> None:
            install_cmd = self._contract.get("install_cmd")
            if not install_cmd:
                return
            env = self._base_env()

            async def _install():
                res = await environment.exec(install_cmd, env=env)
                if res.return_code != 0:
                    raise RuntimeError(
                        f"Contract install_cmd failed (exit {res.return_code}): "
                        f"{(res.stderr or res.stdout or '')[-2000:]}"
                    )

            await _retry_install(_install)

        async def run(self, instruction: str, environment, context) -> None:
            logs_dir = str(getattr(self, "environment_logs_dir", "/logs/agent"))
            env = self._base_env()
            for key in _PROTOCOL_ENV.get(self._contract["protocol"], ()):
                if key in os.environ:
                    env[key] = os.environ[key]
            model = self.model_name or ""
            env.update(
                MODEL=model,
                SELFBENCH_MODEL=model,
                INSTRUCTION_FILE=INSTRUCTION_FILE,
                SELFBENCH_LOGS_DIR=logs_dir,
            )
            if len(instruction.encode("utf-8")) <= MAX_ENV_INSTRUCTION_BYTES:
                env["SELFBENCH_INSTRUCTION"] = instruction
            thinking = os.environ.get("SELFBENCH_THINKING")
            if thinking:
                env["SELFBENCH_THINKING"] = thinking
                if self._contract.get("thinking_env"):
                    env[self._contract["thinking_env"]] = thinking
            mk = await environment.exec(f"mkdir -p {shlex.quote(logs_dir)}")
            if mk.return_code != 0:
                raise RuntimeError("Could not prepare contract logs directory in sandbox")
            if hasattr(environment, "upload_file"):
                with tempfile.TemporaryDirectory(prefix="selfbench-contract-") as tmp:
                    src = Path(tmp) / "instruction.md"
                    src.write_text(instruction, encoding="utf-8")
                    await environment.upload_file(src, INSTRUCTION_FILE)
            else:
                staged = await environment.exec(
                    f"printf %s {shlex.quote(instruction)} > {INSTRUCTION_FILE}"
                )
                if staged.return_code != 0:
                    raise RuntimeError("Could not stage contract instruction in sandbox")
            log_file = shlex.quote(f"{logs_dir}/agent.txt")
            run_cmd = self._contract["run_cmd"]
            wrapped = f"bash -o pipefail -c {shlex.quote(f'({run_cmd}) 2>&1 | tee {log_file}')}"
            result = await environment.exec(wrapped, env=env)
            context.metadata = {
                "contract_name": self._contract["name"],
                "contract_digest": self._contract["digest"],
                "exit_code": result.return_code,
            }
            if result.return_code != 0:
                raise NonZeroAgentExitCodeError(
                    f"Contract run_cmd failed (exit {result.return_code}): "
                    f"{(result.stderr or result.stdout or '')[-2000:]}"
                )

    return ContractAgent


def __getattr__(name: str):
    if name == "DariPi":
        cls = _dari_pi_class()
        globals()[name] = cls
        return cls
    if name == "ContractAgent":
        cls = _contract_agent_class()
        globals()[name] = cls
        return cls
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
