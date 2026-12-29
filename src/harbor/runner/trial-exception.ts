import { failureMessage } from "../../lib/transport.js";
import { AgentTimeoutError } from "../agents/dispatch.js";
import { VerifierTimeoutError } from "./verifier.js";

/** A trial's error as Harbor's result.json records it. */
export function formatTrialException(error: unknown): {
  exception_type: string;
  exception_message: string;
} {
  if (error instanceof VerifierTimeoutError) {
    return { exception_type: "VerifierTimeoutError", exception_message: error.message };
  }
  if (error instanceof AgentTimeoutError) {
    return { exception_type: "AgentTimeoutError", exception_message: error.message };
  }
  const name = error instanceof Error && error.name ? error.name : "TrialError";
  const message = error instanceof Error ? failureMessage(error) : String(error);
  return { exception_type: name, exception_message: message };
}
