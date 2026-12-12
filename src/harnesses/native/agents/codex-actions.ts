import type { TrialAction } from "../../../contracts/trial-activity.js";
import { isRecord } from "../../../lib/util.js";

const ACTIONS = new Map<string, TrialAction>([
  ["item.started:command_execution", "command"],
  ["item.completed:file_change", "edit"],
  ["item.started:mcp_tool_call", "tool"],
  ["item.completed:web_search", "search"],
  ["item.started:collab_tool_call", "delegate"],
]);

/** Classify bounded Codex JSON lines without forwarding any tool payload, text, or identifiers. */
export function codexActions(emit: (action: TrialAction) => void) {
  let line = "";
  let skip = false;
  const seen = new Set<string>();
  const parse = (text: string) => {
    if (!text.startsWith("{")) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(event) || typeof event.type !== "string" || !isRecord(event.item)) return;
    const { type, id } = event.item;
    if (typeof type !== "string" || typeof id !== "string" || id.length > 80) return;
    const action = ACTIONS.get(`${event.type}:${type}`);
    if (!action) return;
    const key = `${action}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const oldest = seen.values().next().value;
    if (seen.size > 64 && oldest !== undefined) seen.delete(oldest);
    emit(action);
  };
  return (chunk: string) => {
    const parts = chunk.split("\n");
    for (const [index, part] of parts.entries()) {
      if (!skip && line.length + part.length <= 32_768) line += part;
      else skip = true;
      if (index === parts.length - 1) break;
      if (!skip) parse(line);
      line = "";
      skip = false;
    }
  };
}
