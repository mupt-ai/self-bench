import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../src/lib/process.js";

// Harbor itself is stubbed: the adapter is checked for what it asks the agent environment to run
// and what it reports, not for Harbor's own user and network handling.
test("the smoke agent reports smoke's outcome and leaves /app as the snapshot", async () => {
  const result = await runCommand("python3", [
    "-c",
    `import asyncio, importlib.util, sys, types
module = types.ModuleType("harbor.agents.base")
class BaseAgent:
    pass
module.BaseAgent = BaseAgent
sys.modules[module.__name__] = module
spec = importlib.util.spec_from_file_location("adapter", sys.argv[1])
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
class Result:
    def __init__(self, code, out):
        self.return_code, self.stdout = code, out
class Environment:
    def __init__(self, smoke_code):
        self.smoke_code, self.commands, self.directories = smoke_code, [], []
    async def exec(self, command, cwd=None, **kwargs):
        self.commands.append(command)
        self.directories.append(cwd)
        return Result(self.smoke_code if "smoke.sh" in command else 0, "pnpm 9.1.0" if "smoke.sh" in command else "")
class Context:
    metadata = None
async def check():
    passing, context = Environment(0), Context()
    await adapter.SmokeAgent().run("", passing, context)
    assert context.metadata == {"smoke_exit_code": 0, "smoke_output": "pnpm 9.1.0"}, context.metadata
    assert passing.commands[0] == "bash /opt/selfbench-environment/smoke.sh 2>&1"
    assert passing.directories[0] == "/app"
    assert "reset -q --hard" in passing.commands[1] and "clean -fdq" in passing.commands[1]
    failing, context = Environment(1), Context()
    try:
        await adapter.SmokeAgent().run("", failing, context)
        raise AssertionError("smoke failure did not raise")
    except adapter.SmokeCheckFailed:
        pass
    assert context.metadata["smoke_exit_code"] == 1
    assert len(failing.commands) == 1
asyncio.run(check())
`,
    fileURLToPath(new URL("../../src/harnesses/harbor/runtime/harbor_smoke.py", import.meta.url)),
  ]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
});

test("the smoke agent stages smoke.sh, services.sh, and base.git when SELFBENCH_SMOKE_DIR is set", async () => {
  const result = await runCommand("python3", [
    "-c",
    `import asyncio, importlib.util, os, pathlib, sys, tempfile, types
module = types.ModuleType("harbor.agents.base")
class BaseAgent:
    pass
module.BaseAgent = BaseAgent
sys.modules[module.__name__] = module
spec = importlib.util.spec_from_file_location("adapter", sys.argv[1])
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
class Result:
    def __init__(self, code=0, out=""):
        self.return_code, self.stdout = code, out
class Environment:
    def __init__(self):
        self.commands, self.uploads = [], []
    async def exec(self, command, cwd=None, **kwargs):
        self.commands.append(command)
        return Result(0)
    async def upload_file(self, source, target):
        self.uploads.append((pathlib.Path(source).name, target))
async def check():
    with tempfile.TemporaryDirectory() as tmp:
        for name in ("smoke.sh", "services.sh"):
            (pathlib.Path(tmp) / name).write_text("true\\n")
        os.environ["SELFBENCH_SMOKE_DIR"] = tmp
        env = Environment()
        await adapter.SmokeAgent().setup(env)
        assert env.uploads == [
            ("smoke.sh", "/opt/selfbench-environment/smoke.sh"),
            ("services.sh", "/opt/selfbench-environment/services.sh"),
        ], env.uploads
        assert any("selfbench-setup" in cmd and "/opt/selfbench/base.git" in cmd for cmd in env.commands), env.commands
asyncio.run(check())
`,
    fileURLToPath(new URL("../../src/harnesses/harbor/runtime/harbor_smoke.py", import.meta.url)),
  ]);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
});
