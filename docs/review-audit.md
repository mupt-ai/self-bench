# Historical Review Grader: Blind Audit

This is an independent **agent** adjudication, not a human review or an estimate of population accuracy. The grader author reviewed real public changes not used for the seven synthetic calibration examples. Validation shuffled all nonempty reviews completed by December 16, 2026 at 08:05:50 PST. Both comment and incident cases were represented, but the sample was time-limited, not randomly sampled from the completed experiment. There were six findings in five reviews of just three distinct revisions. Empty reviews and missed bugs without findings are not assessed here.

The auditor received the submitted findings, historical keys and patches without reviewer configuration, judge output or automatic labels. The auditor also checked pinned source for the workflow lookup and directory cleanup paths. The six labels and rationales were locked with Validation before unblinding (SHA-256 `4fc727ba566146b305f6e01cae1f83d591e5bdbe7eccf6cb7be284bd645ddf4e`). IDs below are random packet identifiers, not commit hashes. No finding was rewritten, no solver was rerun, and no manual decision replaced a benchmark score.

## Original Free-Text Quote Protocol

| Packet / Finding (Zero-Based) | Blind | Automatic | Evidence |
| --- | --- | --- | --- |
| `8ca7dc42` / 0 | Hit | Hit | A non-404 failure returns a nil workflow. The new 404-only guard lets execution fall through to a dereference. |
| `38363030` / 0 | False positive | Judge failure | The old directory allocator did not implement retention. The separate session-level cleanup still receives the retention count. This is unrelated to the historical Windows retry bug. |
| `edaf8df1` / 0 | False positive | Judge failure | The submitted claim that failed tests always lose their directories is false when `call` is present and false. The finding even retracts itself. It does not identify the actual skipped-setup case. |
| `e5df7897` / 0 | Hit | Hit | Setup skip leaves `call` absent, making the first disjunct bypass policy `all`. The specific loss is correct despite an overbroad additional reference to `none`. |
| `57f0d2b4` / 0 | Hit | Hit | Same non-404 nil dereference, independently found in another review. |
| `57f0d2b4` / 1 | Novel | Near miss | The 404 branch also discards the typed error. This is a separate observable change for callers inspecting the error chain, not a partial diagnosis of the non-404 panic. |

Three of four successfully scored findings agreed on the exact category. All three hits agreed; the disagreement did not change strict recall. The two rejected responses had nonverbatim finding quotes and **no valid grade**. The auditor had more context for `38363030` than the diff-only judge: absent the pinned helper implementations, unjudged would be appropriate. These audit counts must not be extrapolated to the full run.

## Source Anchors

- `cli/cli` head `b95e6b2ae4a4bedcd10c4aa380bb7e4ccc5df248`, `pkg/cmd/workflow/shared/shared.go`, `FindWorkflow` and `getWorkflowByID`; correction #10521.
- `pytest-dev/pytest` base `4088e1a84ef1cb8ba80aac4e75449459fc092c12`, `src/_pytest/pathlib.py`, `make_numbered_dir`; head `e65ccfd8c80b278f6f7c47df629850c7b3d16e6f`, `src/_pytest/tmpdir.py`, `getbasetemp`; review comment 4367239347.
- `pytest-dev/pytest` head `e59d7557d4d0a830298229d9128670a57f0e4a34`, `src/_pytest/tmpdir.py`, `tmp_path` and `pytest_runtest_makereport`; review comment 1029127662.

## Paired Regrade With Evidence Spans

After locking the original audit, Validation regraded the same submissions with `review-spans-v2`. This is a follow-up experiment motivated by observed failures, **not** a replacement for the primary scores or an independent test of the new protocol.

For the five audited reviews, rejected judge responses fell from 2/5 to 0/5. All three strict hits remained hits. The new decisions matched four of the six locked categories. The two newly graded findings were `edaf8df1` (correctly false positive) and `38363030` (incorrectly novel). The latter cited a real change of helper call but assumed the old helper implemented cleanup. The same 404 error-chain disagreement persisted on `57f0d2b4` / 1. Selecting a verified span prevents fabricated quotes; it cannot supply missing code context or validate the inference the judge draws from that code.

Across the **full paired run**, 42 frozen outputs (21 changes × 2 configurations) were replayed. Checks against the saved artifacts confirmed identical reviewer response hashes, rubric inputs, diff hashes, local model digest and inference options, and no new reviewer calls. Only 19 outputs required a judge. Among those, failures dropped from **9/19 (47.4%) to 1/19 (5.3%)**; across all submissions the rates were 9/42 (21.4%) and 1/42 (2.4%). All nine previous failures recovered. One previously graded submission newly failed: the judge returned `near_miss` with no bug ID. The verifier correctly rejected it. Better response validity is not evidence of higher reviewer recall or semantic accuracy.
