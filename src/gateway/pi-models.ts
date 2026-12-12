import { z } from "zod";
import { isGateway, piModelOverrides, piModels } from "./registry.js";

/**
 * Pi's models.json for a gateway model, as JSON: the whole entry for a Pi whose catalog lacks the
 * model, and only its thinking overrides for one that lists it.
 */
export const piModelsSchema = z
  .object({ models: z.string().min(1), overrides: z.string().min(1).optional() })
  .strict();
export type PiModelsFiles = z.infer<typeof piModelsSchema>;

/** Pi's models.json for the gateway's model `id`, when its listing describes the model to Pi. */
export function piModelsFiles(provider: string, id: string): PiModelsFiles | undefined {
  if (!isGateway(provider)) return undefined;
  const models = piModels(provider, id);
  if (!models) return undefined;
  const overrides = piModelOverrides(provider, id);
  return {
    models: JSON.stringify(models),
    ...(overrides ? { overrides: JSON.stringify(overrides) } : {}),
  };
}
