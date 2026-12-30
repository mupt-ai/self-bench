"""Workspace read API example. Requires Python 3.10+ and no packages."""
import argparse
import json
import os
from collections import Counter, defaultdict
from datetime import datetime
from itertools import combinations
from pathlib import Path
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, Request, build_opener

BUCKETS = ("input", "output", "cacheRead", "cacheWrite")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # Never forward the read key to a redirect target.


def reader(org, repo, origin="https://app.selfbench.dev"):
    owner, name = repo.split("/")
    base = origin + "/api/orgs/{}/repos/{}/{}/evaluations".format(
        *(quote(part, safe="") for part in (org, owner, name)))
    headers = {"Authorization": "Bearer " + os.environ["SELFBENCH_API_KEY"]}
    opener = build_opener(NoRedirect)

    def get(path):
        with opener.open(Request(base + path, headers=headers), timeout=60) as response:
            return json.load(response)

    return get


def pages(get, path, stream):
    events, offset = [], 0
    provenance = None
    while True:
        page = get(f"{path}?stream={stream}&offset={offset}&limit=500")
        current = (page["source"], page["coverage"])
        if provenance and provenance != current:
            raise ValueError("Event source changed during collection. Retry on a finished run.")
        provenance = current
        events.extend(page["events"])
        if "nextOffset" not in page:
            return (*provenance, events)
        if page["nextOffset"] <= offset:
            raise ValueError("Event pagination did not advance")
        offset = page["nextOffset"]


def seconds(start, end):
    if start and end:
        a, b = (datetime.fromisoformat(t.replace("Z", "+00:00")) for t in (start, end))
        if a.tzinfo and b.tzinfo and b >= a:
            return (b - a).total_seconds()
    return None


def behavior(trial, coverage, trace, calls, relevant):
    tools = [e for e in trace if e["kind"] == "tool"]
    edits = {"edit", "write", "apply_patch", "multiedit", "write_file", "edit_file"}
    reads = {"read", "read_file", "open_file", "view"}

    def first(names, paths=None):
        if coverage != "recorded" or paths == []:
            return {"state": "unknown"}
        for event in tools:
            if event["tool"].lower() not in names:
                continue
            if paths is not None and event.get("path") not in paths:
                continue
            elapsed = seconds(trial.get("agentStartedAt"), event.get("at"))
            return {"state": "observed", "seconds": elapsed}
        return {"state": "none_observed"}

    # Group by served model so parallel subagents on different models stay separate.
    prompts = defaultdict(list)
    for call in calls:
        if call["status"] == "completed":
            values = [call[k] for k in ("input", "cacheRead", "cacheWrite")]
            prompts[call["model"]].append(sum(values) if None not in values else None)
    repeats = sum(a["signature"] == b["signature"] for a, b in zip(tools, tools[1:]))
    return dict(traceCoverage=coverage, firstEditCall=first(edits),
                firstRelevantRead=first(reads, relevant),
                adjacentRepeatPairs=repeats if tools else None,
                gatewayPromptTokens=prompts,
                tracePromptTokens=[e.get("promptTokens") for e in trace if e["kind"] == "usage"])


def rows(get, repo, labels):
    report = get("/results")
    settings = {entry["key"]: entry for entry in report["configurations"]}
    # Cache only fields needed for joins. Evaluation details can contain large logs.
    runs = {}
    for task in report["taskResults"]:
        ref = [repo, task["runId"], task["taskId"]]
        label = labels.get(tuple(ref), {})
        for result in task["results"]:
            run_id, index = result["evaluationId"], result["trialIndex"]
            if run_id not in runs:
                detail = get("/" + run_id)
                runs[run_id] = dict(condition=detail.get("condition"), trials=[
                    {k: v for k, v in t.items() if k in (
                        "runId", "taskId", "harness", "agentStartedAt", "agentFinishedAt",
                        "startedAt", "finishedAt", "tokenUsage", "costSource",
                        "billedCostUsd", "cacheWritesInferred")} for t in detail["trials"]])
                del detail
            run = runs[run_id]
            trial = run["trials"][index]
            if (trial["runId"], trial["taskId"], trial["harness"]) != (
                    ref[1], ref[2], result["harness"]):
                raise ValueError("Task changed during collection. Refresh the report.")
            path = f"/{run_id}/trials/{index}/events"
            source, coverage, trace = pages(get, path, "trace")
            gateway, gateway_coverage, calls = pages(get, path, "gateway")
            key = result["configuration"]
            setting = settings[key]
            condition = run.get("condition") or {}
            tokens = trial.get("tokenUsage", {})
            yield dict(project=repo, task=ref, language=label.get("language"),
                       evaluationId=run_id, trialIndex=index, traceSource=source,
                       gatewaySource=gateway, gatewayCoverage=gateway_coverage,
                       configuration=key, model=setting["model"], harness=setting["harness"],
                       reasoning=setting["reasoning"], condition=condition.get("id"),
                       configuredSkills=condition.get("skills", []),
                       passed=result["passed"], blocked=result.get("blocked", False),
                       costUsd=result.get("costUsd"), costSource=trial.get("costSource"),
                       billedCostUsd=trial.get("billedCostUsd"),
                       cacheWritesInferred=trial.get("cacheWritesInferred", False),
                       agentSeconds=seconds(trial.get("agentStartedAt"), trial.get("agentFinishedAt")),
                       wallSeconds=seconds(trial.get("startedAt"), trial.get("finishedAt")),
                       **{k: tokens.get(k) for k in BUCKETS},
                       tokens=sum(tokens[k] for k in BUCKETS) if all(k in tokens for k in BUCKETS) else None,
                       **behavior(trial, coverage, trace, calls, label.get("paths", [])))


def metric(pairs, field):
    known = [(a[field], b[field]) for a, b in pairs if a[field] is not None and b[field] is not None]
    if not known:
        return {"pairs": 0}
    a, b = map(sum, zip(*known))
    return dict(pairs=len(known), baselineTotal=a, candidateTotal=b,
                savedFraction=1-b/a if a else None)


def compare(data, anchor=None):
    groups = defaultdict(lambda: defaultdict(dict))
    for row in data:
        for language in ([None, row["language"]] if row["language"] else [None]):
            groups[row["project"], language][row["configuration"]][tuple(row["task"])] = row
    for (project, language), settings in groups.items():
        def order(key):
            row = next(iter(settings[key].values()))
            return row["model"], bool(row["configuredSkills"]), key

        for baseline, candidate in combinations(sorted(settings, key=order), 2):
            if anchor is not None:
                if anchor not in (baseline, candidate):
                    continue
                baseline, candidate = anchor, candidate if anchor == baseline else baseline
            left, right = settings[baseline], settings[candidate]
            paired = sorted(left.keys() & right.keys())
            pairs = [(left[t], right[t]) for t in paired]
            def accuracy(side):
                return sum(side[t]["passed"] for t in paired) / len(paired) if paired else None
            a, b = next(iter(left.values())), next(iter(right.values()))
            yield dict(baselineModel=a["model"], candidateModel=b["model"],
                       baselineSkills=a["configuredSkills"], candidateSkills=b["configuredSkills"],
                       project=project, language=language, baseline=baseline, candidate=candidate,
                       matched=len(paired), baselineScored=len(left), candidateScored=len(right),
                       baselineAccuracy=accuracy(left), candidateAccuracy=accuracy(right),
                       newlyFailing=[t for t in paired if left[t]["passed"] and not right[t]["passed"]],
                       improved=[t for t in paired if right[t]["passed"] and not left[t]["passed"]],
                       costSources=[Counter(side[t]["costSource"] or "unknown" for t in paired)
                                    for side in (left, right)],
                       **{k: metric(pairs, k) for k in (*BUCKETS, "tokens", "costUsd", "billedCostUsd",
                                                       "agentSeconds", "wallSeconds")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--live", nargs="+", metavar="OWNER/REPO")
    source.add_argument("--replay", type=Path)
    parser.add_argument("--labels", type=Path)
    parser.add_argument("--baseline", help="Exact configuration key from rows")
    args = parser.parse_args()
    if args.live:
        tags = json.loads(args.labels.read_text()) if args.labels else []
        lookup = {tuple(tag["task"]): tag for tag in tags}
        data = [row for repo in args.live
                for row in rows(reader(os.environ["SELFBENCH_ORG"], repo), repo, lookup)]
    else:
        data = json.loads(args.replay.read_text())["rows"]
    if args.baseline is not None and not any(r["configuration"] == args.baseline for r in data):
        parser.error("Unknown baseline configuration")
    print(json.dumps(dict(source="live" if args.live else "replay", rows=data,
                          comparisons=list(compare(data, args.baseline))), indent=2))
