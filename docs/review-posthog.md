# PostHog Monorepo Check

This is a discovery and snapshot check, not an accuracy benchmark. We took the same 500 merged PRs on `PostHog/posthog` master, newest first by merge time, without a title filter (2026-12-07 14:42:06 through 2026-12-08 23:08:49 UTC). The original strict scan found no cases. These counts precede the subsequent stricter check that a single-parent merge covers the full multi-commit PR, so they are not a current acceptance count. We reran the expanded feedback miner directly over the fixed PR list, not through a live Temporal deployment.

| Unit | Observed |
| --- | ---: |
| PRs with at least one candidate | 28 / 500 |
| Distinct reviewed revisions | 31 |
| Raw matching comments before grouping | 46 (35 bot, 11 human) |
| Independently approved cases | Not measured |

A match needs a submitted inline review anchored to a line added at the reviewed head and a subsequent localized replacement. This admits later commits and bot feedback that the old path missed. Comments can overlap, proposed changes can be incidental, and bot comments are not independent truth. Do not report 46 defects or a 5.6% defect rate.

Separately, all six previously oversized trees from the regression-tracing sample loaded with the disk-backed reader (fix PRs #148320, #149478, #149504, #149356, #148721 and #148595). The largest had 78,937 files and 940,968,431 bytes. This was a read check, not proof that those PRs caused regressions. The in-memory pytest replay still has a 192 MiB tree limit.

For [PR #149900](https://github.com/PostHog/posthog/pull/149900#discussion_r4841736293), a review questioned whether skipping a recorded timer would break Temporal replay. We gave local `qwen4:35b-a3b-q4_K_M` the historical diff and read-only tools for the 79,137-file head `fc35c919e896e325a6c7b8b0729304ae9a84fcb8`. Both configurations returned empty findings without using tools: `agent` (three calls allowed) in 1.20 s and `agent-plus` (eight allowed) in 12.65 s. Each missed the proposed issue (0/1); no judge call, $0 metered model cost. One selected example cannot rank configurations or validate the remaining candidates.
