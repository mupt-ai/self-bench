import type { GenerationSandbox } from "../../../../src/contracts/generation";

export function docsSandboxReady(
  options: {
    available: boolean;
    sandboxes: string[];
    vercelImage?: string;
    managed?: { sandbox: boolean };
    credentials?: { id: string; kind: string; auth: string }[];
  } | null,
  sandbox: GenerationSandbox,
  credentialId: string,
) {
  if (!options?.available) return false;
  if (sandbox === "managed")
    return !!options.managed?.sandbox && credentialId === "managed-sandbox";
  if (sandbox === "docker")
    return options.sandboxes.includes("docker") && credentialId === "local-docker";
  return (
    options.sandboxes.includes(sandbox) &&
    (sandbox !== "vercel" || !!options.vercelImage) &&
    (options.credentials ?? []).some(
      (credential) =>
        credential.kind === sandbox &&
        credential.auth === "api-key" &&
        credential.id === credentialId,
    )
  );
}
