# Mining Historical Code Reviews

`generateReviewCases` in `src/code-review/history/` reads GitHub history, not a working checkout. It does not invoke models, execute repository code or post to GitHub. The input is a single `owner/repository`; the default source is `both`. Omit `pullNumbers` for discovery. To investigate a particular case supply the **fix PR** for `incident`, or the **reviewed PR** for `comment`.

```ts
const { cases, rejected } = await generateReviewCases({
  repository: "cli/cli",
  token, // optional for public reads; subject to GitHub rate limits
  source: "incident",
  scanLimit: 10,
  limit: 2,
});
```

`scanLimit` counts distinct PR candidates, **not** API requests. Discovery interleaves merged PR searches (explicit introducing links first, then fix titles) and repository-wide inline comments (suggestions first). Each feed is bounded at ten pages of 100. A PR can fail one source and succeed on the other; rejection counts aren't counts of distinct rejected PRs. Missing history is not negative evidence. Incomplete search, authentication or rate-limit failures abort rather than silently reporting a clean sample.

## What Qualifies

- **Incident** means a historical functional fix, not necessarily a production outage. The miner looks for one production file and one contiguous replacement, allowing separate additions. It resolves a causal PR reference or, without one, the unique PR associated with the last file-touching commit before the fix. This fallback sacrifices recall instead of guessing among older commits. Both the landed change and the introducing PR's own review diff must add the same unique substantive line that the fix removes. The line must map through the intervening net diff without being replaced. Conflicting attributions, different target branches, ambiguous matches and truncated comparisons are rejected. A validated explicit reference is high confidence; file history is medium.
- **Comment** starts with a substantive, human, non-author root comment on a single right-side addition. The original line and hunk must agree with the original commit and submitted review; the current display line can be null. The review must precede the next commit, which must replace that line. The replacement must survive in the final PR head. Replies, late edits, dismissed reviews, missing commits, nonlinear post-review ancestry and unapplied suggestions are excluded. An exact applied suggestion is high confidence; a localized single-line replacement or supported equivalent suggestion is medium.
- **Snapshot** uses the introducing PR head or the reviewed commit, never the later fixed tree. Its base is the merge base of that head and the first parent of the landing commit. For a two-parent merge the other parent must be the PR's final head. The miner does not use today's target branch, infer the head from timestamps alone, or fall back to a final diff for an unavailable review. GitHub may omit old objects or force-pushed commits. Rebased histories, moves, complex merges, and comments addressed after intervening work may not yield a case.

## Approving a Benchmark

**Confidence measures the strength of the historical link, not causal certainty.** Check candidates manually before treating them as a gold set. Confirm that the old code causes the reported behavior, that the fix addresses that exact issue, and that the evidence needed to spot it was present at review time. Exclude harmless refactors, coincidental edits, requirements introduced later, and failures caused solely by changes to another branch. Commit dates aren't push times; net diffs don't prove a line was never temporarily reverted. This conservative, English-language sample overrepresents small, localized fixes; it isn't an estimate of overall incident risk or precision.

Cases group identical repository/base/head snapshots, marking them `mixed` if distinct bugs come from both sources. A path and head line contribute at most one bug per snapshot. Each private `bugs[i]` pairs with `provenance[i]`, including the fix SHA and PR, and for comments the original comment ID, review ID and submission time. The rubric retains code before and after the change plus the author's or reviewer's account of the impact. Review that text for relevance and sensitive content; redaction is best effort. Keep **all** of this separate from reviewer inputs. Only the repository and SHA pair are needed for [snapshot construction](review-isolation.md).

Offline checks: `bun test tests/code-review-history.test.ts`. Public examples for a targeted rerun: `cli/cli` fix #5605 (introducer #5577), `pytest-dev/pytest` comment PR #10517 and fix #15342 (introducer #14758). A negative control is `vuejs/core` #15952: adding more entries to a list does not incriminate an earlier change to another entry.


## Executable Regression Generation

`selfBenchReviewRegressionWorkflow` is registered on generation and combined workers. `discoverReviewFixes` ranks GitHub fixes or accepts nominations; `traceReviewFix` traces each fix. `verifyReviewFix` runs on the generation Harbor queue and heartbeats during the four Docker replays. `publishReviewFixes` groups independent anchors by snapshot and writes immutable, unapproved cases. The workflow clears temporary member records on exit. One active workflow per repository, one hour maximum. A candidate rejection is distinct from an unavailable sandbox, GitHub error, or test infrastructure failure. These are not reviewer misses.

Only IDs and bounded outcomes cross Temporal. The worker uses short-lived signed callbacks to `/api/review-source`. Each read rechecks workspace membership and live GitHub identity in the API. The encrypted member job contains the current plan and proposed evidence, never the OAuth token. Historical code streams as an archive for each replay. Docker receives inert files over stdin, no mounts, Git metadata, gateway grant or API token. The separate reviewer path reconstructs its own original tree without the test overlay.

This is conservative SZZ, not exhaustive collection. Up to five production files, five distinct line origins and five changed `test_*.py` or `*_test.py` modules per fix. All meaningful removed line origins must map to a single merged PR. No fuzzy patch adaptation: use the same complete fix-side test modules on every point, selecting functions overlapping added lines. Newer test imports can make an old tree incompatible. No shell instructions from the PR, no untrusted host execution. A repository can influence its own pytest process; review the behavior, test names and causal link before approval. See `docs/concepts/code-review.mdx` for configuration.
