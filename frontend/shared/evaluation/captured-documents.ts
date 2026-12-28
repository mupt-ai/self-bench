import type { EvaluationTrial } from "../api/evaluation";

// Present captured complete Markdown writes, not a reconstruction of arbitrary shell commands.
export function capturedDocuments(steps: EvaluationTrial["steps"]) {
  const documents = new Map<string, string>();
  const pathOf = (path: string) => path.replace(/^\.\//, "").replace(/^\/app\//, "");
  const put = (path: string, content: string) => {
    documents.delete(path);
    if (content.trim()) documents.set(path, content.trim().slice(0, 16_000));
  };
  for (const step of steps)
    for (const tool of step.tools) {
      if (!tool.input.includes(".md") || !tool.output) continue;
      let input: {
        cmd?: string;
        command?: string;
        file_path?: string;
        path?: string;
        content?: string;
      } = {};
      try {
        input = JSON.parse(tool.input) ?? {};
      } catch {
        if (tool.name !== "apply_patch") continue;
        input = { cmd: tool.input };
      }
      const command = input.cmd ?? input.command;
      const file = input.file_path ?? input.path;
      if (typeof file === "string" && /\.md$/i.test(file)) {
        const path = pathOf(file);
        if (
          /^(write|write_file)$/i.test(tool.name) &&
          typeof input.content === "string" &&
          !/^\s*(?:error\b|failed\b|<tool_use_error\b)/i.test(tool.output)
        )
          put(path, input.content);
        else if (/^(write|write_file|edit|str_replace)$/i.test(tool.name)) documents.delete(path);
      }
      if (typeof command !== "string") continue;
      const confirmed = new Set(
        [...tool.output.matchAll(/^A (.+\.md)\r?$/gim)].map((m) => pathOf(m[1] ?? "")),
      );
      for (const m of command.matchAll(
        /^\*\*\* (Add|Update|Delete) File: ([^\r\n]+\.md)\r?\n((?:\+[^\r\n]*\r?\n)*)/gim,
      )) {
        const path = pathOf(m[2] ?? "");
        if (m[1] === "Add" && confirmed.has(path)) put(path, (m[3] ?? "").replace(/^\+/gm, ""));
        else documents.delete(path);
      }
      for (const m of command.matchAll(/(?:>>?|\btee)\s*["']?([^\s"'<>]+\.md)\b/gi))
        documents.delete(pathOf(m[1] ?? ""));
    }
  return [...documents].slice(-3).reverse();
}
