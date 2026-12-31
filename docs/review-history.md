# Building Code Review Datasets

New Code Review cases use `validationbench-v1`. The private batch starts from merged follow-up fixes and reverts. Reverts and PRs that name a cause are read first, then other fixes, up to 100 in all.

One model reads each later PR and decides whether it may correct a bug and which of the PRs it mentions introduced it. When the description names none, each of the three models searches on its own, starting from the commits that wrote the lines around the fix and reading earlier PRs. A match counts only if all three name the same PR and each has read it. The original must have merged earlier into the same branch, and is pinned at its final pre-merge head and merge base. A traced PR is only a lead: the causal votes below decide whether it had the bug.

Three different model vendors independently review the original diff and available head files without later evidence. A separate pass consolidates the reports and mines the follow-ups into one hypothesis per root cause. Then each model independently looks at the same change, describes why the same trigger behaves differently in prior code and at the head, cites a changed line, and classifies severity. A bug needs two agreeing votes. Every case needs a verified historical link and at least one P0 or P1. The selected providers receive only the code and evidence needed for those steps; the generation flow never executes repository code.

Each PR that passes is saved to the workspace's private dataset as a task awaiting review. Any member can inspect its rubric, later patch and independent votes before approving that exact case version; only approved tasks can be run. The evaluated reviewer receives only review-time code, not the answers. Existing cases and results remain readable as archives. The old comment-only and executable replay paths are not available for generation or evaluation.

The process is selective: it does not enumerate every fix or regression, and excludes security-related cases, diffs over 120,000 characters, inaccessible trees, and causes the models disagree on. Model votes are evidence to inspect, not a substitute for human approval or an executable regression test.
