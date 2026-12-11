const PREFIXES: Readonly<Record<string, string>> = {
  openai: "sk-",
  anthropic: "sk-ant-",
  openrouter: "sk-or-",
};

/**
 * A made-up key in a provider's shape (an OpenAI key starts `sk-`), which the credentials API
 * saves when the provider gives no answer on it, as the evaluation fixture's fetch never does.
 */
export function testKey(kind: string, name = "fake"): string {
  return `${PREFIXES[kind] ?? ""}${name}-${kind}-key-for-tests`;
}
