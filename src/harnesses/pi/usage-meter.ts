import type { ModelUsage } from "../../sandbox/contracts.js";
import { LineSplitter } from "./line-splitter.js";

/**
 * Accumulates Pi's per-message token usage from its JSON event stream: sandbox stdout is a
 * stream of JSON events, where each assistant `message_end` carries the message's usage.
 */
export class PiUsageMeter {
  private totals: { input: number; output: number; cacheRead: number; cacheWrite: number } = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  private messages = 0;

  private lines = new LineSplitter((line) => this.accept(line));

  push(chunk: Uint8Array): void {
    this.lines.push(chunk);
  }

  private accept(line: string) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return; // Non-event command output.
    }
    if (typeof event !== "object" || event === null) return;
    const record = event as { type?: unknown; message?: unknown };
    if (record.type !== "message_end" || typeof record.message !== "object") return;
    const message = record.message as { role?: unknown; usage?: unknown };
    if (message.role !== "assistant" || typeof message.usage !== "object" || message.usage === null)
      return;
    const counts = message.usage as Record<string, unknown>;
    const token = (key: string) => (typeof counts[key] === "number" ? counts[key] : 0);
    this.totals = {
      input: this.totals.input + token("input"),
      output: this.totals.output + token("output"),
      cacheRead: this.totals.cacheRead + token("cacheRead"),
      cacheWrite: this.totals.cacheWrite + token("cacheWrite"),
    };
    this.messages += 1;
  }

  /** Total token consumption across every assistant message observed so far. */
  usage(): ModelUsage {
    return { ...this.totals, messages: this.messages };
  }
}
