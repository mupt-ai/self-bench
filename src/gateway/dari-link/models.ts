// What a Dari connection serves, shared with the web app: never import @mupt-ai/dari-link here,
// whose main entry needs Node.

/**
 * The one harness a plan that serves only its vendor's own coding agent runs on: Claude Code for a
 * Claude plan, Muse Code for a Muse plan.
 */
export type DariLinkOnly = "claude-code" | "muse-code" | "codex";

/**
 * What one Dari connection lets SelfBench run. `models` are Dari's model ids
 * (`anthropic/claude-sonnet-5-5`, `opencode-go/glm-5.3`); `only` names the one harness a model
 * runs on when only a Claude or Muse plan serves it. `prefixes` are a gateway key's (`openrouter/`):
 * any of that gateway's models.
 */
export interface DariLinkModels {
  readonly models: readonly {
    readonly id: string;
    readonly name?: string;
    readonly only?: DariLinkOnly;
  }[];
  readonly prefixes: readonly string[];
  /** What the user shared, as Dari names it: `Claude`, `ChatGPT`, `OpenRouter API Key`. */
  readonly plans?: readonly string[];
}

/**
 * Whether a connection serves Dari's model `id`, and the one harness it runs on if only a Claude or
 * Muse plan serves it: by name, or as a model of a gateway it holds a key for.
 */
export function linkedModel(
  models: DariLinkModels | undefined,
  id: string,
): { only?: DariLinkOnly } | undefined {
  const named = models?.models.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (named) return named.only ? { only: named.only } : {};
  return models?.prefixes.some((prefix) => id.startsWith(prefix) && id.length > prefix.length)
    ? {}
    : undefined;
}
