import { expect, test } from "bun:test";
import { runCommand } from "../../src/lib/process.js";
import { ENVIRONMENT, STUBS } from "../support/e2b-runtime.js";

test("E2B emits Codex action categories before wait returns, without exposing payloads", async () => {
  const result = await runCommand("python3", [
    "-B",
    "-c",
    `${STUBS}import asyncio, contextlib, io, json
for name in ["e2b.exceptions", "e2b.sandbox.commands.command_handle", "harbor.environments.base"]:
    sys.modules[name] = types.ModuleType(name)
sys.modules["e2b.exceptions"].TimeoutException = TimeoutError
sys.modules["e2b.sandbox.commands.command_handle"].CommandExitException = ValueError
sys.modules["harbor.environments.base"].ExecResult = types.SimpleNamespace
harbor_e2b.effective_exec_cwd = lambda cwd, workdir, default: cwd or default
class Retry:
    def copy(self): return self
    async def __call__(self, fn, **kwargs): return await fn(**kwargs)
class Environment:
    def _resolve_user(self, user): return user
    def _merge_env(self, env): return env
    async def _dispatch_command(self, **kwargs): raise AssertionError("did not attach callback")
    _dispatch_command.retry = Retry()
harbor_e2b.E2BEnvironment = Environment
module = load()
command = {"type": "item.started", "item": {"type": "command_execution", "id": "item_1", "command": "sensitive input"}}
secret = json.dumps({"type": "item.completed", "item": {"type": "reasoning", "text": "private text"}})
class Commands:
    async def run(self, *, on_stdout, **kwargs):
        assert kwargs["background"]
        self.emit = on_stdout
        return self
    pid = 1
    async def wait(self):
        line = json.dumps(command) + "\\n"
        self.emit(secret + "\\n" + line[:15])
        assert output.getvalue() == ""
        self.emit(line[15:] + line)
        assert output.getvalue().strip() == "SELFBENCH_ACTIVITY command", output.getvalue()
        return types.SimpleNamespace(stdout="unchanged", stderr="", exit_code=0)
env = module.SelfBenchE2BEnvironment.__new__(module.SelfBenchE2BEnvironment)
env._sandbox = types.SimpleNamespace(commands=Commands())
env.task_env_config, env._workdir = types.SimpleNamespace(workdir=None), "/app"
with contextlib.redirect_stdout(io.StringIO()) as output:
    result = asyncio.run(env.exec("codex exec --json -- instruction | tee /logs/agent/codex.txt"))
assert result.stdout == "unchanged" and result.return_code == 0
`,
    ENVIRONMENT,
  ]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
});
