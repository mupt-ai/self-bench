import { z } from "zod";
import type { ReviewSnapshot } from "./snapshot/index.js";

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
    const file = files.get(call.path);
    if (!file || file.includes(0)) return "Not a text file in this snapshot.";
    let start = 0;
    for (let n = 1; n < call.line; n++) {
      start = file.indexOf(10, start) + 1;
      if (!start) return "Line past end of file.";
    }
    return file
      .toString("utf8", start, start + 6000)
      .split("\n")
      .slice(0, 120)
      .map((line, i) => `${i + call.line}: ${line}`)
      .join("\n");
  }
  const hits: string[] = [];
  for (const path of files.keys()) {
    if (call.tool === "list") {
      if (path.includes(call.query)) hits.push(path);
    } else {
      const file = files.get(path);
      if (!file || file.includes(0)) continue;
      const offset = file.indexOf(call.query);
      if (offset >= 0) {
        let line = 1;
        for (let i = 0; i < offset; i++) if (file[i] === 10) line++;
        hits.push(
          `${path}:${line} ${file.toString("utf8", Math.max(0, offset - 80), offset + 160)}`,
        );
      }
    }
    if (hits.length >= 100) break;
  }
  return hits.join("\n") || "No matches.";
}
