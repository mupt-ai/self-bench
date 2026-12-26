import { type GenerationSettings, generationSettingsSchema } from "../../contracts/generation.js";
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
    ? generationSettingsSchema.parse(selected.generation)
    : undefined;
  if (writing && !writer) throw new Error("This workspace does not offer generation settings.");
  return writer;
}

/** The comparison chooses only an execution sandbox; its model comes from evaluation options. */
export async function docsSandbox(values: Values, source: string, writer?: GenerationSettings) {
  const offered = writer
    ? undefined
    : ((await requestJson(`${source}/generation-options`)) as {
        managed?: { sandbox?: boolean };
        sandboxes?: string[];
        vercelImage?: string;
      });
  const choice =
    writer?.sandbox ??
    flag(values, "sandbox") ??
    (offered?.managed?.sandbox
      ? "managed"
      : offered?.sandboxes?.includes("docker")
        ? "docker"
        : offered?.sandboxes?.[0]);
  if (!choice || !["managed", "docker", "modal", "vercel", "e2b", "daytona"].includes(choice))
    throw new Error("Choose a sandbox with --sandbox.");
  const sandbox = choice as Plan["sandbox"];
  const sandboxCredentialId =
    writer?.sandboxCredentialId ??
    flag(values, "sandbox-credential") ??
    (sandbox === "docker" ? "local-docker" : sandbox === "managed" ? "managed-sandbox" : "");
  if (!sandboxCredentialId)
    throw new Error("Choose a sandbox credential with --sandbox-credential.");
  const sandboxImage =
    sandbox === "vercel" ? (writer?.sandboxImage ?? offered?.vercelImage) : undefined;
  if (sandbox === "vercel" && !sandboxImage)
    throw new Error("This workspace does not offer a digest-pinned Vercel runtime image.");
  return { sandbox, sandboxCredentialId, ...(sandboxImage ? { sandboxImage } : {}) };
}
