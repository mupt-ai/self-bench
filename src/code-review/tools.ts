import { z } from "zod";
import type { ReviewSnapshot } from "./snapshot/index.js";
import { hasPossibleReviewSecret, isReviewablePath } from "./snapshot/privacy.js";

const query = z.string().min(1).max(512);
const tool = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("read"), path: query, line: z.int().positive().default(1) }),
  z.strictObject({ tool: z.literal("list"), query: z.string().max(512).default("") }),
  z.strictObject({ tool: z.literal("search"), query }),
]);

// The only capabilities are pure operations on blob bytes. In particular a symlink is
// just its target string, a path is a Map key, and a search term is never a regex.
export function inspectSnapshot(files: ReviewSnapshot["files"], raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
  } catch {
    return;
  }
  const parsed = tool.safeParse(value);
  if (!parsed.success) return;
  const call = parsed.data;
  if (call.tool === "read") {
    if (!isReviewablePath(call.path)) return "Not a text file in this snapshot.";
    const file = files.get(call.path);
    if (!file || file.includes(0) || file.includes("PRIVATE KEY-----"))
      return "Not a text file in this snapshot.";
    let start = 0;
    for (let n = 1; n < call.line; n++) {
      start = file.indexOf(10, start) + 1;
      if (!start) return "Line past end of file.";
    }
    // Screen the same complete lines before clipping the payload. Partial token
    // strings at a character limit can evade a pattern that checks full tokens.
    const end = file.indexOf(10, start + 6000);
    const stop = end === -1 ? file.length : end;
    if (stop - start > 20_000) return "This excerpt cannot be shared with the model.";
    const chunk = file.toString("utf8", start, stop);
    if (hasPossibleReviewSecret(chunk)) return "This excerpt cannot be shared with the model.";
    const excerpt = chunk
      .slice(0, 6000)
      .split("\n")
      .slice(0, 120)
      .map((line, i) => `${i + call.line}: ${line}`)
      .join("\n");
    return `${call.path}\n${excerpt}`;
  }
  const hits: string[] = [];
  if (hasPossibleReviewSecret(call.query)) return "No matches.";
  for (const path of files.keys()) {
    if (!isReviewablePath(path)) continue;
    if (call.tool === "list") {
      if (path.includes(call.query)) hits.push(path);
    } else {
      const file = files.get(path);
      if (!file || file.includes(0) || file.includes("PRIVATE KEY-----")) continue;
      const offset = file.indexOf(call.query);
      if (offset >= 0) {
        const start = offset === 0 ? 0 : file.lastIndexOf(10, offset - 1) + 1;
        const next = file.indexOf(10, offset + Buffer.byteLength(call.query));
        const end = next === -1 ? file.length : next;
        if (end - start > 20_000 || hasPossibleReviewSecret(file.toString("utf8", start, end)))
          continue;
        let line = 1;
        for (let i = 0; i < offset; i++) if (file[i] === 10) line++;
        hits.push(
          `${path}:${line} ${file.toString("utf8", Math.max(start, offset - 80), Math.min(end, offset + 160))}`,
        );
      }
    }
    if (hits.length >= 100) break;
  }
  return hits.join("\n") || "No matches.";
}
