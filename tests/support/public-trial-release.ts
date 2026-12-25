import type { ReleaseLine } from "../../src/db/releases.js";
import type { PublishedLine, ReleaseSetting } from "../../src/public/release-types.js";

export const PUBLIC_TRIAL_LINE: ReleaseLine = { orgId: 7, githubRepoId: 70107786 };

const setting = (id: string, graded = 2): ReleaseSetting => ({
  id,
  model: { catalogId: id, name: id, label: id },
  harness: "codex",
  reasoningLevel: "high",
  provider: "openai",
  custom: false,
  tasks: 2,
  graded,
  errors: 2 - graded,
  passed: 1,
  accuracy: 50,
  costPerTaskUsd: 1,
  totalCostUsd: graded,
  onFrontier: false,
});

export const trialReleaseLine = (releaseId: string, trialsPublished: boolean): PublishedLine => ({
  release: {
    schemaVersion: 1,
    releaseId,
    releasedAt: "2026-10-01T00:00:00Z",
    repository: { id: PUBLIC_TRIAL_LINE.githubRepoId, fullName: "vercel/next.js" },
    publisher: { login: "mupt-ai", kind: "org" },
    tasks: 2,
    settings: [
      setting("sol|codex|high"),
      setting("custom/qwen|pi|default"),
      setting("partial|codex|high", 1),
    ],
    frontier: [],
    tasksPublished: true,
    ...(trialsPublished ? { trialsPublished: true as const } : {}),
  },
  endorsed: false,
});
