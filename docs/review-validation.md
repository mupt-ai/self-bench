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

## Archive

These are historical results from the retired Code Review implementation, not Validation Bench scores. Its scripts were removed when the generation and evaluation protocols changed. The evidence ledger remains available as historical data.
