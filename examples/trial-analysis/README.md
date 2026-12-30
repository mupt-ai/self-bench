# Compare scored trials

Run these commands from this directory with Python 3.10 or newer. No packages are required.

## Synthetic replay

```sh
python3 -B -m unittest
python3 -B test_demo.py > /tmp/sample-trials.json
python3 -B demo.py --replay /tmp/sample-trials.json > /tmp/comparisons.json
python3 -B demo.py --replay /tmp/sample-trials.json --baseline v2-base
```

Replay reads saved rows without credentials or network access. The synthetic example has two model versions, each with and without a configured skill. Compare each version's baseline to its skill variant. On v2 the parser task starts failing. The matched cohort has two tasks, but only one has token counts on both sides. That pair saves 50% of tokens. The third task has results only for v1.

## Workspace read API

Set `SELFBENCH_ORG` to the workspace login and supply `SELFBENCH_API_KEY` through your environment with read scope. Run against a workspace with finished evaluations and the trial events API. The client uses authenticated GETs to app.selfbench.dev. It never launches evaluations or publishes results.

```sh
umask 077
python3 -B demo.py --live example/pkg example/web > report.json
python3 -B demo.py --replay report.json > replay.json
```

Keep reports private. They contain task and evaluation identifiers and configured skill sources. The client reads results, fetches each referenced evaluation detail once and pages both event streams for every scored trial. This can be expensive on large projects. Start with one repository.

To label tasks, supply `--labels labels.json` on the live command. Use exact task identities from `rows` and exact paths as recorded by the harness. Relevance and language come from your labels. A repository's main language may be misleading for a particular task.

```json
[{"task":["example/pkg","batch","parser"],"language":"Python","paths":["src/a.py"]}]
```

## Reading the report

- `rows` gives per-task results and event measures. `comparisons` pairs configurations within each project and each labeled language. Null language means the whole project. Default direction sorts by model, then configurations without skills first, then key. Use `--baseline` with an exact configuration key to fix direction.
- Match the latest scored results on repository, task source run and task ID. Accuracy is the fraction passing in that intersection. Newly failing means pass to fail. Inspect blocked rows separately. Unscored or missing trials stay outside the denominator. The chart's fixed cohort can differ.
- Each metric reports its own pair count. Savings are one minus candidate total divided by baseline total, undefined for a zero baseline. Negative values mean increased use. Total tokens sum the four disjoint trial buckets. Inspect inferred cache writes and cost sources. Keep billed dollars separate from displayed costs, and agent seconds separate from wall seconds.
- To compare skill effects across model versions, hold tasks, harness, reasoning and other condition options constant. Check the matched task identities across both comparisons. Pin skill refs. Configuration alone cannot show invocation or causality.
- For context growth, plot `gatewayPromptTokens` by recorded request order within each model. Null means incomplete token accounting. Parallel calls can interleave. `tracePromptTokens` is a separate harness observation series with different cache semantics and possible repeats. Neither measures exact context occupancy.
- First edit and first relevant read use recognized tool calls relative to agent start. Times describe the containing step or message. Calls can fail, shell edits can be invisible, and a read cannot establish understanding. Missing timestamps stay null. Partial traces or missing relevance labels yield unknown. No observed match does not prove the action never happened.
- Adjacent identical tool signatures are a loop proxy. Repeated checks can be intentional. A partial trace counts only the visible portion and clipping can conflate distinct arguments.
