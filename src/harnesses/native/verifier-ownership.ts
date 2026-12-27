import { shellQuote } from "../../lib/util.js";

/**
 * Tasks built before 2026-11-08 give the verifier user /app in their image, not in test.sh, so the
 * files the agent's patch adds stay root's. Where a solver left its own test output in the patch
 * (junit.xml), the tests could not write theirs and every one failed. This adds the handover to
 * such a script, after the patch is applied and before the held-out paths are locked to root.
 * Scripts that hand /app over themselves, and hand-written ones, are left alone.
 */
export function handOverAppScript(testScriptPath = "/tests/test.sh"): string {
  return [
    `f=${shellQuote(testScriptPath)}`,
    `if [ -f "$f" ] && ! grep -qE 'chown -R verifier:verifier /app|^  find /app -user root ' "$f" && grep -q '^  kill_verifier_processes$' "$f"; then`,
    // Each step only after the last, so a failure never leaves the script cut short.
    "  t=$(mktemp) &&",
    // Only what root owns: a service's files stay its own.
    `  awk '/^  for protected_path in .*; do$/ { print "  find /app -user root -exec chown -h verifier:verifier {} +" } { print }' "$f" > "$t" &&`,
    // Written over in place, so the script keeps its mode.
    '  cat "$t" > "$f"',
    '  rm -f "$t"',
    "fi",
  ].join("\n");
}
