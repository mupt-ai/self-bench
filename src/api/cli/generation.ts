import { readFile } from "node:fs/promises";
import { requestJson } from "./api-client.js";
import { flag, type Values } from "./args.js";

/** How a generation runs; omitted flags take the app's defaults (managed models and sandbox). */
export const GENERATION = {
  model: { type: "string" },
  "verifier-model": { type: "string" },
  reasoning: { type: "string" },
  "model-credential": { type: "string" },
  sandbox: { type: "string" },
  "sandbox-credential": { type: "string" },
  harbor: { type: "string" },
  "harbor-credential": { type: "string" },
  generation: { type: "string" },
} as const;

/**
 * `{generation}` from `--generation JSON` or `--generation @FILE`, else from the flags. A
 * deployment that stores no credentials takes no settings, which generation-options says.
 */
export async function generation(
  values: Values,
  repository: string,
): Promise<{ generation?: Record<string, unknown> }> {
  const given = flag(values, "generation");
  if (given !== undefined) {
    const text = given.startsWith("@") ? await readFile(given.slice(1), "utf8") : given;
    return { generation: JSON.parse(text) as Record<string, unknown> };
  }
  const offered = await requestJson(`${repository}/generation-options?availability=true`);
  if (offered.available === false) return {};
  return { generation: generationFromFlags(values) };
}

/** The API resolves omitted models against the deployment's catalog and credential. */
export function generationFromFlags(values: Values): Record<string, unknown> {
  const model = flag(values, "model");
  const verifier = flag(values, "verifier-model") ?? model;
  const modelCredential = flag(values, "model-credential");
  const sandbox = flag(values, "sandbox") ?? "managed";
  const sandboxCredentialId = flag(values, "sandbox-credential");
  // As in the app, a workspace's own sandbox also verifies the tasks unless told otherwise.
  const own = sandbox !== "managed" && sandbox !== "docker";
  const harborEnvironment = flag(values, "harbor") ?? (own ? sandbox : undefined);
  const optional = {
    sandboxCredentialId,
    harborEnvironment,
    harborCredentialId:
      flag(values, "harbor-credential") ??
      (own && harborEnvironment === sandbox ? sandboxCredentialId : undefined),
  };
  return {
    ...(model !== undefined ? { authorModel: model } : {}),
    ...(verifier !== undefined ? { verifierModel: verifier } : {}),
    reasoning: flag(values, "reasoning") ?? "high",
    modelAccess: modelCredential ? "credential" : "managed",
    ...(modelCredential ? { modelCredentialId: modelCredential } : {}),
    sandbox,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}
