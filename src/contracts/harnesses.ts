export const harnessIds = [
  "codex",
  "claude-code",
  "pi",
  "mini-swe-agent",
  "terminus-2",
  "muse-code",
] as const;
export type Harness = (typeof harnessIds)[number];

export const harnessLabels: Record<Harness, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  pi: "Pi",
  "mini-swe-agent": "Mini-SWE-Agent",
  "terminus-2": "Terminus 2",
  "muse-code": "Muse Code",
};

/**
 * A subagent model: the model a run's delegated agents call in place of the run's own, so one
 * model orchestrates and another does the delegated work. Claude Code takes it as its subagent
 * model override and Codex as its default subagent model (harbor_gateway.py), and both are told
 * to delegate. The other harnesses have no such setting in the Harbor adapters SelfBench runs.
 */
export const subagentSupport: Record<Harness, { configurable: boolean; description: string }> = {
  "claude-code": {
    configurable: true,
    description: "Configurable delegation model override.",
  },
  codex: {
    configurable: true,
    description: "Configurable default for delegated agents.",
  },
  pi: {
    configurable: false,
    description: "This adapter has no delegation extension.",
  },
  "mini-swe-agent": {
    configurable: false,
    description: "This adapter has no delegation model setting.",
  },
  "terminus-2": {
    configurable: false,
    description: "Summarization calls are not configurable delegated agents.",
  },
  "muse-code": {
    configurable: false,
    description: "This adapter has no verified delegation model override.",
  },
};
