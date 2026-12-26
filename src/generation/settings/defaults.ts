import type { GenerationSelection } from "../../contracts/generation.js";
import { findModel } from "../../contracts/models.js";
import type { CatalogModel } from "../../gateway/catalog.js";
import { type GenerationCredential, generationCredentialRuns, managedRuns } from "./models.js";

// Prefer the current flagships in the pinned Dari catalog, then its general/default and Claude
// recommendations. The older curated models keep offline and limited grants usable. Don't
// infer quality or compatibility from version strings or the order of a provider response.
const recommendations = [
  "gpt-6.3-astra",
  "claude-fable-5-2",
  "gpt-6.2-sol",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "claude-fable-5-1",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "glm-5.3",
  "gpt-6-luna",
  "claude-haiku-5-5",
];

/** First recommended ID that the selected connection and harness can actually run. */
export function recommendedGenerationModel(supports: (id: string) => boolean): string | undefined {
  return recommendations.find(supports);
}

type Models = Pick<GenerationSelection, "authorModel" | "verifierModel">;

/** Resolve only omitted roles, using one connection. Explicit IDs are never substituted. */
export function defaultGenerationModels(
  { authorModel, verifierModel }: Models,
  models: readonly CatalogModel[],
  credential?: GenerationCredential,
): { authorModel: string; verifierModel: string } | undefined {
  if (authorModel !== undefined && verifierModel !== undefined)
    return { authorModel, verifierModel };
  const offered = new Map(models.map((model) => [model.id, model]));
  const supports = (id: string) => {
    const model = offered.get(findModel(id)?.id ?? id);
    return (
      !!model && (credential ? generationCredentialRuns(model, credential) : managedRuns(model))
    );
  };
  const explicit = authorModel ?? verifierModel;
  if (explicit !== undefined && !supports(explicit)) return undefined;
  const preferred = recommendedGenerationModel(supports);
  const recommended = preferred ? (findModel(preferred)?.id ?? preferred) : explicit;
  return recommended === undefined
    ? undefined
    : { authorModel: authorModel ?? recommended, verifierModel: verifierModel ?? recommended };
}
