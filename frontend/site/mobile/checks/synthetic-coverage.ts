import type { PublicRepoPage } from "../../../shared/lib/results-contract";
import { page, setting } from "../../test-fixture";
import { anthropic, openai } from "./synthetic-models";

export function syntheticCoveragePages(): PublicRepoPage[] {
  return [
    // A legacy release with incomplete coverage. The clean row's two failures are graded.
    page({
      releaseId: "synthetic-coverage",
      repository: {
        id: 1006,
        fullName: "example-org/coverage",
        description: "Synthetic evaluation results.",
      },
      tasks: 10,
      settings: [
        setting({
          id: "partial",
          model: openai("partial", "Partial Model"),
          attempted: 10,
          graded: 9,
          errors: 1,
          passed: 9,
          accuracy: 90,
          costPerTaskUsd: 0.5,
        }),
        setting({
          id: "complete",
          model: anthropic("complete", "Complete Model"),
          graded: 10,
          passed: 8,
          accuracy: 80,
          onFrontier: false,
        }),
      ],
    }),
    page({
      releaseId: "synthetic-no-complete-results",
      repository: { id: 1007, fullName: "example-org/awaiting-results" },
      settings: [setting({ id: "partial", attempted: 10, graded: 9, errors: 1 })],
    }),
  ];
}
