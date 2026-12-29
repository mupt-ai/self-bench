import { type GenerationSelection, generationSelectionSchema } from "../../contracts/generation.js";
import type { Plan } from "../docs-checks.js";
import { requestJson } from "./api-client.js";
import { flag, type Values } from "./args.js";
import { generation } from "./generation.js";

/** Authoring and explicit older CLI options keep their original generation behavior. */
export async function docsGeneration(values: Values, source: string, writing: boolean) {
  const legacy =
    writing ||
    values.generation !== undefined ||
    values["author-model"] !== undefined ||
    values["verifier-model"] !== undefined ||
    values.reasoning !== undefined ||
    values["model-credential"] !== undefined ||
    values.harbor !== undefined ||
    values["harbor-credential"] !== undefined;
  const selected = legacy
    ? await generation(
        { ...values, model: writing ? values.model : values["author-model"] },
        source,
      )
    : undefined;
  const writer = selected?.generation
    ? generationSelectionSchema.parse(selected.generation)
    : undefined;
  if (writing && !writer) throw new Error("This workspace does not offer generation settings.");
  return writer;
}

export async function docsPlan(values: Values, target: string, writer?: GenerationSelection) {
  const query = new URLSearchParams();
  const choice = writer?.sandbox ?? flag(values, "sandbox");
  const id = writer?.sandboxCredentialId ?? flag(values, "sandbox-credential");
  if (choice) query.set("sandbox", choice);
  if (id) query.set("sandboxCredentialId", id);
  const { tasks, sandbox, sandboxCredentialId, sandboxImage } = (await requestJson(
    `${target}/docs-comparison${query.size ? `?${query}` : ""}`,
  )) as unknown as Pick<Plan, "tasks" | "sandbox" | "sandboxCredentialId" | "sandboxImage">;
  const image = writer?.sandboxImage ?? sandboxImage;
  if (sandbox === "vercel" && !image)
    throw new Error("This workspace does not offer a digest-pinned Vercel runtime image.");
  return { tasks, sandbox, sandboxCredentialId, ...(image ? { sandboxImage: image } : {}) };
}
