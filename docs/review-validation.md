# Historical PR Review: Public OSS Validation

December 16, 2026 · SelfBench host runner, not the UI or Harbor. **No reliable winner.** On the same 21 review snapshots, agent-led manual review found 4 historical bugs with `agent` and 5 with `agent-plus`. The original automatic grade lost nine submissions to judge formatting errors. Regrading the same answers with span IDs reduced this to one, but did not eliminate substantive grading errors.

These are archival results from the former scoring protocol, not ValidationBench results. SelfBench no longer runs or regrades that protocol.

## Paired Results

One target per task. All-attempt recall gives failed grades zero credit without treating them as solver misses. Valid pairs require both grades on that row. Empty findings are valid misses and skip the judge. No invalid reviewer outputs, model transport failures or observed context overflows.

| Measurement | agent | agent-plus |
|---|---:|---:|
| Primary v1, all attempts | 2/21 (9.5%) | 4/21 (19.0%) |
| v1, valid grades only | 2/16 | 4/17 |
| v1, valid pairs only | 1/13 | 1/13 |
| v1, failed judges / judge calls | 5/10 | 4/9 |
| v2 regrade, all attempts | 5/21 | 5/21 |
| v2, valid grades only | 5/20 | 5/21 |
| v2, valid pairs only | 5/20 | 5/20 |
| Manual, all attempts | 4/21 (19.0%) | 5/21 (23.8%) |
| Manual, incidents / comments | 4/15 · 0/6 | 4/15 · 1/6 |
| Empty submissions | 11 | 12 |
| Tasks using tools | 6 (11 reads) | 11 (15 reads, 5 searches) |
| Median reviewer time | 11,556 ms | 13,893 ms |
| Median wall time incl. judge | 14,442 ms | 15,114 ms |
| Total primary wall time | 362,391 ms | 380,362 ms |

Wall time starts after snapshot preparation. Reviewer time uses runner latency or the sum of measured reviewer calls if grading threw. Order was reversed on odd first hex digits of case IDs; warm caches can affect timings. Both configurations used the same installed quantized model, not different providers. **$0 metered inference** for review and grading; hardware and electricity not priced.

| Findings: hits / near misses / confirmed false positives / novel / unknown | agent | agent-plus |
|---|---|---|
| v1 (valid grades only) | 2 / 2 / 0 / 0 / 5 | 4 / 0 / 0 / 0 / 2 |
| v2 (valid grades only) | 5 / 3 / 2 / 0 / 4 | 5 / 1 / 0 / 1 / 3 |
| Manual (all 27 findings) | 4 / 2 / 6 / 2 / 3 | 5 / 0 / 3 / 0 / 2 |

V1 failed exact quotation checks on 9/19 calls (9/42 submissions). With v2 all nine recovered; the new failure was a near miss missing its bug ID on Vue #13957 (1/19 calls, 1/42 submissions). The grading peer verified 42 unchanged reviewer hashes and no new reviewer calls. V2 still overcredited Cargo and called a false retention claim novel. The judge shares the solver's model and sees less code than a full-tree auditor. These are not independent reliability estimates.

An independent agent locked verdicts before receiving automatic labels or configurations for the first five nonempty submissions available by 08:05:50 PST, shuffled with opaque IDs, preserving finding order. This convenience sample includes both sources and the baseline pytest #10517 failure. Manual labels here agree on 6/6 findings; v2 agreed on 4/6 (typed cause and retention disagreements). Not a random sample of the whole run.

## Selection and Limitations

We searched public merged fixes and regressions, localized replacements and production-line review feedback, including nominations from the history developer. We ran `generateReviewCases` on public GitHub REST data, then inspected diffs, review changes and fix evidence. Across evolving miner revisions, 369 completed unique repository/source/PR nominations yielded 21/208 incident and 13/161 comment candidates. This excludes retries and failed reads (including HTTP 502/504). Common rejections: ambiguous or unproven removed line (111), not a merged human PR (78), ambiguous post-review ancestry (38), non-local fix (35). These targeted samples cannot estimate bug prevalence.

Of 34 candidates, 13 not run: pytest #14505 required an intervening API, #9956 wording; Vue #15952 unrelated prior list, #16672 existing `_value`, #15738 oversized diff, #14538 preexisting out-in behavior, #8470 uncertain transpilation; mypy #5683 unsupported submodule; pandas #71086 speculative, #65099 documentation, #63451 unclear copy impact; CLI #13946 nit, #13084 ambiguous username whitespace.

Separate automatic discovery (`scanLimit:15`) yielded 2/225 incident rows across 16 repositories (one out of scope, one Cargo) and 2/75 comment rows across five (both Vue). Overlaps nominations; do not add counts. Discovery coverage was low, especially without nominations.

We froze three successive waves of 7, 10 and 4 before running each pair, not a preregistered sample. **20/21 survived causal inspection**: Vue #16514 moved existing behavior, caught after pairing. The tightened miner rejects that and pandas #70520 (comment updated one second after submission, before fix). Retaining both protects the original denominator. Dropping just Vue gives manual 4/20 vs 5/20; dropping both gives 4/19 vs 5/19. Neither exclusion changes automatic all-attempt hit counts either. Static inspection, not execution of third-party tests, supports these judgments. Public-code memorization cannot be ruled out.

## Task Audit

Evidence ledger `scripts/review-validation/results.jsonl` in table order: repository, exact base/head, proof PR and commit, review/comment IDs when applicable, path/line, SHA-256 of diff, target and responses, calls, timings and decisions. `ERR` means invalid judge; `-` means no findings. Below: proposed PR → later fix, or just the PR for pre-feedback snapshots. A/P are manual labels in response order: H historical hit, M related but misses cause or impact, F contradicted, N distinct supported issue, U unresolved, dash empty. Only H earns recall. A missed target need not imply a false positive.

| Review | A | P | Historical mechanism and adjudication |
|---|---|---|---|
| pytest 10517 | F | H | Setup skip has no call report; directory removed despite policy `all`. A withdraws its ordinary-failure claim (`call=false` retains). P identifies skip despite also mentioning `none`. |
| Vue 15618 | – | – | Public proxy skips `$count`; compiled increment produces NaN instead of updating setup state. |
| Vue 15223 | – | – | Numeric generic directive tuple still typed as string, causing TS2322. |
| pytest 15255 | – | F | Windows PermissionError escapes FileExistsError retry. P claims retention lost, but getbasetemp separately cleans up (tmpdir.py 254–257). |
| Vue 15839 → 16257 | – | – | CSS getter uses raw props without `$props.area`. |
| Vue 16514 → 16557 | – | – | Truthy nonfunction directive return called as cleanup; **already in removed block**, invalid introduction. |
| pytest 15006 → 15285 | – | – | JAX `.flat` raises NotImplementedError despite getattr default. |
| CLI 10328 → 10521 | HN | H | Non-404 falls through to nil workflow. A also identifies lost typed 404 cause for errors.As (no `%w`). |
| CLI 5577 → 5605 | H | U | Collision dirty map uses current instead of previous codespace. P's survey ANSI stripping unsupported. |
| CLI 1124 → 1164 | H | H | Omitted milestone prompt writes `[""]`. |
| pandas 60538 → 60906 | – | – | Unequal MultiIndex early reindex ignores fill_value. |
| pandas 70520 | – | – | Negative float `-1.0` skips warning; timing caveat above. |
| pandas 65044 | – | – | `(None,None)` suffixes differ from empty strings, incorrectly rejecting multi-join. |
| Vue 13957 → 15539 | FUM | FU | Slot literal 0 becomes string, yielding `01` not 1. Static template contradicts dropped numeric value; performance speculative; A notes conversion without slot impact. P's mutable constant claim false, missing operation impact speculative. |
| Vue 14550 → 14629 | – | – | Nullish `onUpdate:modelValue` listener retained. |
| mypy 10057 → 10412 | – | – | IntEnum inherited `__new__` treated as custom, losing NewType inference. |
| Prettier 5240 → 5416 | UU | – | Raw afterName repeats CSS comments. Neither speculative semicolon loss (declaration, at-rule) established from parser raws. |
| ESLint 10373 → 10802 | F | F | Same name in distinct key/value nodes visited twice. A's ununderscored computed local cannot trigger; P's string key has undefined name, so equality fails and value still reports. |
| ESLint 11551 → 11566 | HNF | H | Missing data.rulesMeta throws. A also finds broken missing-metadata href (empty, not literal undefined); claimed top-level URL contradicted by camelcase/no-console meta.docs.url. |
| Cargo 16436 → 16486 | M | H | Version requirement checked against parent rather than dependency causes panic. A notes mismatch but misses wrong variable. P identifies it despite dubious rename aside. |
| pytest 14758 → 15342 | FF | – | CPython 3.10.0 uninitialized slotted `_str_cache` crashes startup. Missing location would fail attribute access before assert; equal hashes don't imply equality (no `__eq__`). |

## Reproduction

Use a clean disposable tunnel worktree containing these scripts. Revisions below are source commits in this PR, not release tags. Restore only the named components there; do not overwrite ongoing work. Bun, Git, GitHub CLI public read access and the already installed local model are required. First recover the archived adapter from Git history. From worktree root:

```sh
root=$PWD
out=$(mktemp -d)
git restore --source=28bdc76945be -- scripts/review-validation/run.ts
git restore --source=8c39e96d -- src/code-review/runner.ts src/code-review/tools.ts
git restore --source=1a5ac7a1 -- src/code-review/snapshot
git restore --source=366e22e6 -- src/code-review/grading
git restore --source=e7465667 -- src/code-review/history
for i in 1 2; do bun scripts/review-validation/prepare.ts "$i" > "$out/w$i" || exit 1; done
git restore --source=42d5187b -- src/code-review/history
bun scripts/review-validation/prepare.ts 3 > "$out/w3" || exit 1
```

All three reconstructed seed arrays matched the frozen arrays in this check. Future PR edits or unavailable objects may break reconstruction; fail closed rather than substitute cases. Start `OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11579 ollama serve` separately on the mini. No model pull or provider fallback. The adapter checks the installed digest for `qwen4:35b-a3b-q4_K_M` (M4 Pro, 48 GiB); JSON, thinking off, temperature 0, seed 42, 32,768 context, 1,024 generation cap. Then:

```sh
(cd "$out" && for i in 1 2 3; do bun "$root/scripts/review-validation/run.ts" "$out/w$i" || exit 1; done)
git restore --source=4dff7154 -- src/code-review/grading
(cd "$out" && for i in 1 2 3; do bun "$root/scripts/review-validation/run.ts" "$out/w$i" --regrade || exit 1; done)
```

The host fetches public Git objects via `materializeReviewSnapshot` before inference. No checkout, build or execution of repository code. `runReview` gives both agents the diff and literal read/list/search over only head snapshot bytes; no shell, network tool, Git history, proof, future patch or grader transcript. A allows three requests, P eight plus caller/contract/test tracing instructions. The adapter checks for the diff and preceding tool result in reviewer prompts. Only loopback model requests, fresh conversations for judging. Regrade calls `gradeReview` with the stored final reviewer text after checking seed and diff identity. Keep output private: traces include grader evidence. The ledger records hashes rather than distributing raw responses or third-party trees. Fresh model outputs and timings may vary.

## Separate Regression Replay Smoke Test · December 20, 2026

Not part of the 21 paired reviewer tasks. A local Temporal dev server ran generation and Harbor-queue workers with real GitHub REST/GraphQL reads, signed API callbacks, local artifact storage and four fresh Docker containers. Account, repository connection and member vault stores were in-memory test doubles. No reviewer, judge or paid inference. Python 3.13 slim, pytest 8.4.2, pretend 1.0.9 and tomli-w 1.2.0.

- Automatic `pallets/click` discovery without PR numbers: **1 candidate / 20 scanned**, 19 rejected, 0 infrastructure failures. A separate nominated run on #2940 and #3504 produced the same candidate and rejected #2940. Do not add these overlapping samples.
- [Fix #3504](https://github.com/pallets/click/pull/3504) → [introducing PR #3126](https://github.com/pallets/click/pull/3126), fish completion formatting. Blame commit `19fd4d6e18bc9fce451f92f422696b11169faa57`. Seven selected tests from `tests/test_shell_completion.py`. The same three `test_full_complete` fish parameters failed on both buggy revisions. One candidate, not three.

| Point | Git revision | Passed | Failed |
| --- | --- | ---: | ---: |
| Merge base | `c69643b60cf971cd5d8e5d3902632807ceab9b8f` | 7 | 0 |
| Reviewed head | `8e1c9170168fcdb67f867df88d16e498673e26f3` | 4 | 3 |
| Fix parent | `bc36cd1a2b3bc18f401a98476154dbc5a2d212c9` | 4 | 3 |
| Fixed | `c3535905c77a29afc84861b29d3ad366ce5451bd` | 7 | 0 |

Exploratory `pypa/packaging` replays showed why the base control matters: #1555 had failures even before the blamed change. Other historical modules failed to import older APIs. These probes are not an unbiased estimate of mining yield.

To reproduce the line tracing and four isolated replays independently of Temporal, configure the Docker flag and pinned image described in `docs/concepts/code-review.mdx`, supply `GITHUB_TOKEN` for GitHub GraphQL and run `node --import tsx scripts/review-validation/regression.ts`. The script checks the reviewed and fixed SHAs before replay and does not save a case.
