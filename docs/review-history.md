# Building Code Review Datasets

New Code Review cases use `validationbench-v1`. The private batch starts from merged follow-up fixes and reverts. The history miner uses an explicit same-repository PR or reverted commit reference, or a conservative same-line attribution for unlinked fixes. It checks the landing history and pins the original PR's final pre-merge head and merge base. Ambiguous history is rejected instead of using today's target branch.

Three different model vendors independently review the original diff and available head files without later evidence. A separate pass consolidates the reports and mines the follow-ups into one hypothesis per root cause. Then each model independently looks at the same change, describes why the same trigger behaves differently in prior code and at the head, cites a changed line, and classifies severity. A bug needs two agreeing votes. Every case needs a verified historical link and at least one P0 or P1. The selected providers receive only the code and evidence needed for those steps; the generation flow never executes repository code.

The batch owner can inspect the candidate rubric, later patch and independent votes before approving an exact case version. Approving saves the evidence privately; the evaluated reviewer receives only review-time code, not the answers. Existing cases and results remain readable as archives. The old comment-only and executable replay paths are not available for generation or evaluation.

The process is selective: it does not enumerate every fix or regression, and excludes security-related cases, large diffs, inaccessible trees, and uncertain attribution. Model votes are evidence to inspect, not a substitute for human approval or an executable regression test.
