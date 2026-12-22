import { proxyActivities } from "@temporalio/workflow";
import type { suggestionActivities } from "../../generation/suggestions/activities.js";
import type { Attempt } from "../../generation/suggestions/store.js";
import { record, task } from "../shared/activity-options.js";
import { whenSandboxFree } from "../shared/sandbox-capacity.js";

type Activities = ReturnType<typeof suggestionActivities>;

const work = proxyActivities<Activities>(task({ timeout: "16 minutes", attempts: 1 }));
const state = proxyActivities<Activities>(record());

// Neither docs nor model output enter workflow history. Only a capacity refusal
// (before a model call) is safe to retry without a person's approval.
export async function selfBenchDocsSuggestionsWorkflow(key: Attempt) {
  try {
    await whenSandboxFree(() => work.suggestDocs(key));
  } catch {
    await state.failDocsSuggestions(key);
  }
}
