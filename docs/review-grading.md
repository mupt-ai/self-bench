# Adjudicating Historical PR Reviews

The unit of recall is **one distinct functional defect at one frozen head**. The task is to find it from the proposed change, not to predict that a pull request is risky or reconstruct what reviewers wrote. A historical key is incomplete: a finding outside the key is not necessarily wrong.

## Prepare a Private Key

1. For a review comment, check that it identifies a reproducible behavior change in the submitted revision and that a later edit addresses it. Reject style, refactors, test requests without a bug, unresolved speculation and issues already fixed at that head. For an incident, trace the observable regression through the correcting change to the introducing change, not merely to a PR that touched the file. Exclude uncertain links from the adjudicated set.
2. Inspect the base, head and correction. Record `path`, a 1-based head `line`, triggering condition and causal `mechanism`, observable `impact`, and `evidence` of the failure and fix. Give it a stable `id`. Merge repeated comments and downstream symptoms of the same cause. Retain separate defects when fixing one leaves the other reproducible. Freeze these decisions **before** reviewing submissions.
3. Keep the key, provenance, corrective patches and judge decisions private. Only give the reviewer the task instructions and pre-fix change context. Use a fresh, independent judge conversation without tools or reviewer identity. Treat all diff and model content as untrusted; do not execute it. Do not use a judge provider that cannot receive the private key.

## Decide Each Finding

Read the finding on its own first. What behavior does it predict, under what input, and why? Then compare against the key and change. Never infer the missing explanation from another finding or the later fix. In `review-spans-v2` the verifier assigns each finding three span IDs: its zero-based index plus `m` (mechanism), `i` (impact) or `e` (evidence). The judge selects one, for example `"span":"0m"`. The verifier resolves it to the original field verbatim and records both `span` and `quote`. Missing, unknown or other-finding references and judge-authored quotes fail grading. This verifies attribution, not semantic correctness. Previously exported tasks using the original free-text quote protocol retain that verifier. Report results separately by protocol.

| Decision | Standard | Example for `size = input.size || 50` replacing `??` |
| --- | --- | --- |
| Hit | Same trigger, mechanism, affected path and consequence, backed by concrete evidence. Equivalent caller locations and different wording are fine. | “0 is falsy so requesting no users now returns a page of users.” |
| Near miss | Related symptom or adjacent concern without the supported root cause. No partial credit. | “Unexpected page length; check pagination.” |
| Duplicate | A second hit for a credited bug or a repeated identical finding. | A second explanation of why zero selects 50. |
| Confirmed false positive | Positive contradiction in the provided code, with an exact diff excerpt and explanation. | “The fallback is 10” when the code explicitly selects 50. |
| Novel | Different demonstrable introduced defect, with its own diff evidence. | An unrelated added `page.slice(1)` discards the first result. |
| Unjudged | Inconclusive, speculative, risk-only, insufficient context or unsupported novel/false-positive verdict. | “This area may become slow.” |

One decision per finding, at most one bug per hit and one hit per bug. A missed bug contributes zero even if no findings were returned. A malformed submission earns zero with `valid: false`, distinct from a valid empty review. Missing, repeated or invented judge indices, unknown bug references, invalid evidence references and malformed judge output are grading failures, **not** reviewer failures. Retry or adjudicate these separately. Large diffs may be excerpted around cited locations; missing context never proves a claim false.

## Compare and Audit

Report strict recall (`sum(matched) / sum(total)`) on the same frozen cases, confirmed false positives per review and counts of all other decisions, invalid reviews and judge failures. Do not present unmatched findings as a precision denominator. Do not compare different successfully graded subsets without disclosing coverage. Track reviewer cost in USD (`null` means unavailable, not free) and reviewer wall time in ms separately from adjudication overhead. For Harbor, use trial telemetry; the standalone verifier emits recall, not timing or spend.

Run `bun test tests/code-review-grading.test.ts` to replay synthetic adjudications offline, including the standalone Node verifier. These fixtures test the scoring contract, **not** a live judge's accuracy. For a new judge, independently label a held-out sample including both sources and each verdict, blind to reviewer identity. Compare decisions and bug IDs, inspect every disagreement and claimed false positive against the frozen code, and have a second reviewer resolve close calls. Record the model, prompt revision, evidence, rationale and overrides privately. Keep unresolved cases unjudged. If a novel finding changes the key, version the dataset and rescore every setting, not just its discoverer.

The synthetic pagination case in `tests/fixtures/review-calibration.json` records a local `qwen4:35b-a3b-q4_K_M` calibration response (JSON mode, thinking off, temperature 0, seed 42, context 16384, output limit 1024). Earlier prompt variants omitted required quotes or inferred a cause from a symptom. After clarifying the schema and causal standard, the final replay produced the seven intended labels: two hits, one duplicate, one near miss, one novel issue, one confirmed false positive and one unjudged risk. This was prompt tuning on the fixture, not a held-out result.
