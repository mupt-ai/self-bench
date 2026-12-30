"""Synthetic API-shaped input for offline analysis and replay."""
import json
import unittest
from demo import behavior, compare, pages, rows


def fixture(path):
    if path == "/results":
        configs = [dict(key=f"{model}-{variant}", model=model, harness="codex", reasoning="high")
                   for model in ("v1", "v2") for variant in ("base", "skill")]
        tasks = []
        for i, task in enumerate(("parser", "layout", "old-only")):
            results = [dict(configuration=c["key"], evaluationId=c["key"], trialIndex=i,
                            harness="codex", costUsd=0.5 if "skill" in c["key"] else 1,
                            passed=i != 0 or c["key"] != "v2-skill")
                       for c in configs if i != 2 or c["key"].startswith("v1")]
            tasks.append(dict(runId="batch", taskId=task, results=results))
        return dict(configurations=configs, taskResults=tasks)
    if "/events?" in path:
        if "stream=gateway" in path:
            return dict(source="gateway", coverage="unknown", events=[
                dict(model="main", status="completed", input=n, cacheRead=2, cacheWrite=0)
                for n in (8, 18)])
        edit = dict(kind="tool", tool="apply_patch", signature=2, at="2026-01-01T00:00:06Z")
        return dict(source="atif", coverage="recorded", events=[
            dict(kind="tool", tool="Read", signature=1, path="src/a.py", at="2026-01-01T00:00:02Z"),
            edit, edit])
    skill = path.endswith("skill")
    trials = [dict(runId="batch", taskId=t, harness="codex", costSource="reference-rates",
                   agentStartedAt="2026-01-01T00:00:00Z", agentFinishedAt="2026-01-01T00:01:00Z",
                   tokenUsage=dict(input=50 if skill else 110, output=10, cacheRead=0, cacheWrite=0))
              for t in ("parser", "layout", "old-only")]
    del trials[1]["tokenUsage"]
    return dict(trials=trials, condition=dict(id="skill", skills=["example/tools@v1"]) if skill else None)


def synthetic():
    labels = {("example/pkg", "batch", "parser"): dict(language="Python", paths=["src/a.py"])}
    return list(rows(fixture, "example/pkg", labels))


class DemoTest(unittest.TestCase):
    def test_pairs(self):
        data = synthetic()
        reports = list(compare(data))
        pair = next(p for p in reports if p["baseline"] == "v1-base"
                    and p["candidate"] == "v2-skill" and p["language"] is None)
        self.assertEqual((pair["matched"], pair["baselineScored"]), (2, 3))
        self.assertEqual(pair["newlyFailing"], [("example/pkg", "batch", "parser")])
        self.assertEqual(pair["tokens"]["pairs"], 1)
        self.assertEqual(pair["tokens"]["savedFraction"], .5)
        self.assertEqual(pair["candidateAccuracy"], .5)
        self.assertEqual(pair["billedCostUsd"]["pairs"], 0)
        self.assertTrue(any(p["language"] == "Python" for p in reports))
        anchored = list(compare(data, "v2-skill"))
        self.assertTrue(anchored and all(p["baseline"] == "v2-skill" for p in anchored))
        self.assertEqual(data[0]["firstRelevantRead"]["seconds"], 2)
        self.assertEqual(data[0]["firstEditCall"]["seconds"], 6)
        self.assertEqual(data[0]["gatewayPromptTokens"]["main"], [10, 20])
        self.assertEqual(data[0]["adjacentRepeatPairs"], 1)

    def test_missing(self):
        for coverage, expected in [("recorded", "none_observed"), ("partial", "unknown")]:
            self.assertEqual(behavior({}, coverage, [], [], [])["firstEditCall"]["state"], expected)
        pages_in = iter([dict(source="pi", coverage="partial", events=[1], nextOffset=1),
                         dict(source="pi", coverage="partial", events=[2])])
        self.assertEqual(pages(lambda _: next(pages_in), "/events", "trace"), ("pi", "partial", [1, 2]))


if __name__ == "__main__":
    print(json.dumps(dict(source="synthetic", rows=synthetic())))
