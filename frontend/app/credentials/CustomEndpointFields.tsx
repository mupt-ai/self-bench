import React from "react";
import { cn } from "../../shared/ui/cn";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { controlStyles, fieldStyles, Input } from "../../shared/ui/ui";
import { ModelIdsField, parseModelIds } from "./CredentialSettings";

type Endpoint = { endpoint: string; models: string[]; headers: Record<string, string> };

/**
 * Headers typed one per line as `Name: value`. A line without a colon is kept as a name with an
 * empty value, which the server refuses with its reason.
 */
export function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    const name = (colon < 0 ? line : line.slice(0, colon)).trim();
    headers[name] = colon < 0 ? "" : line.slice(colon + 1).trim();
  }
  return headers;
}

/**
 * A new custom endpoint's address, saved model IDs and headers. Its API is the harness's own:
 * Codex calls it in Responses, Claude Code in Messages, and the rest in Chat Completions.
 */
export function CustomEndpointFields({
  endpoint,
  models,
  onChange,
}: {
  endpoint: string;
  models: string;
  onChange(value: Endpoint): void;
}) {
  // The typed text is kept as typed, so a trailing comma or line is not lost while it is edited.
  const [text, setText] = React.useState(models);
  const [headerText, setHeaderText] = React.useState("");
  const change = (next: Partial<{ endpoint: string; models: string; headers: string }>) =>
    onChange({
      endpoint: next.endpoint ?? endpoint,
      models: parseModelIds(next.models ?? text),
      headers: parseHeaders(next.headers ?? headerText),
    });
  return (
    <>
      <label className={fieldStyles} htmlFor="credential-endpoint">
        <span className="flex items-center gap-1.5">
          Base URL
          <InfoTooltip label="An HTTPS endpoint on an approved host, such as a LiteLLM proxy. Each agent calls it in its own API: Codex in Responses, Claude Code in Messages, the rest in Chat Completions." />
        </span>
        <Input
          id="credential-endpoint"
          aria-label="Base URL"
          type="url"
          required
          placeholder="https://approved-host.example/v1"
          value={endpoint}
          onChange={(event) => change({ endpoint: event.target.value })}
        />
      </label>
      <ModelIdsField
        value={text}
        onChange={(next) => {
          setText(next);
          change({ models: next });
        }}
      />
      <label className={fieldStyles} htmlFor="credential-headers">
        <span className="flex items-center gap-1.5">
          Headers
          <InfoTooltip label="Optional. One per line, as Name: value. Sent on every call with the API key, and stored encrypted with it." />
        </span>
        <textarea
          id="credential-headers"
          aria-label="Headers"
          rows={3}
          autoComplete="off"
          spellCheck={false}
          className={cn(controlStyles, "h-auto resize-y py-2 font-mono")}
          placeholder="x-litellm-tags: selfbench"
          value={headerText}
          onChange={(event) => {
            setHeaderText(event.target.value);
            change({ headers: event.target.value });
          }}
        />
      </label>
    </>
  );
}
