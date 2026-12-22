/**
 * Marks a trial whose saved agent output was not produced by its agent but supplied afterwards
 * (importTrialOutput), such as feedback rebuilt from its transcript. It stays on the trial so an
 * imported archive is never mistaken for an agent-produced one.
 */
export interface ImportedOutput {
  /** The login that imported it. */
  by: string;
  at: string;
  /** The caller's short label for where the text came from. */
  source: string;
  /** SHA-256 of the imported files' paths and text, which makes importing the same files again a no-op. */
  sha256: string;
  /** The files imported, as paths under `artifacts/`. */
  files: string[];
}
