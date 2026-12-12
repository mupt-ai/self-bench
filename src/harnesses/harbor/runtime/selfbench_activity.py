"""Only fixed lifecycle and Codex action categories cross into SelfBench's live feed."""
import json
from collections import deque


def emit(kind):
    print(f"\nSELFBENCH_ACTIVITY {kind}", flush=True)


class TrialActivity:
    async def on_job_start(self, job):
        async def solving(_event):
            emit("solving")

        async def grading(_event):
            emit("grading")

        job.on_agent_started(solving)
        job.on_verification_started(grading)

    async def on_job_end(self, _result):
        pass


CODEX_ACTIONS = {
    ("item.started", "command_execution"): "command",
    ("item.completed", "file_change"): "edit",
    ("item.started", "mcp_tool_call"): "tool",
    ("item.completed", "web_search"): "search",
    ("item.started", "collab_tool_call"): "delegate",
}


class CodexActions:
    """Consume bounded JSON lines from `codex exec --json`, including split chunks."""

    def __init__(self):
        self.recent = deque(maxlen=64)
        self.reset()

    def reset(self):
        self.line = ""
        self.skip = False

    def feed(self, chunk):
        parts = chunk.split("\n")
        for i, part in enumerate(parts):
            if not self.skip:
                if len(self.line) + len(part) <= 32_768:
                    self.line += part
                else:
                    self.skip = True
            if i != len(parts) - 1:
                if not self.skip:
                    self.event(self.line)
                self.reset()

    def event(self, line):
        if not line.startswith("{"):
            return
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            return
        item = event.get("item") if isinstance(event, dict) else None
        if not isinstance(item, dict):
            return
        event_type, item_type, item_id = event.get("type"), item.get("type"), item.get("id")
        if not all(isinstance(value, str) for value in (event_type, item_type, item_id)):
            return
        action = CODEX_ACTIONS.get((event_type, item_type))
        if not action or len(item_id) > 80:
            return
        key = (action, item_id)
        if key not in self.recent:
            self.recent.append(key)
            emit(action)
