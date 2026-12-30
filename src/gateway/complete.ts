import { createGateway } from "@mupt-ai/dari-gateway";
import { z } from "zod";
import { type SelfBenchGatewayDeps, selfBenchOptions } from "./platform.js";
import { signTrialKey, type TrialKey } from "./trial-key.js";

/**
 * The provider refused the saved key a person chose: it is invalid, lacks access, or is out of
 * credit. That is theirs to fix, not a SelfBench failure (activity-errors.ts).
 */
export class ModelKeyRejectedError extends Error {
  override name = "ModelKeyRejectedError";
}

const completion = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).nonempty(),
});
const failure = z.object({
  error: z.object({ message: z.string(), code: z.unknown(), type: z.unknown() }).partial(),
});

/**
 * One prompt answered by the grant's model, through SelfBench's gateway in this process: for our
 * own calls, which need no agent. The gateway says only that a provider failed, so the provider's
 * own response tells a refused key (`ModelKeyRejectedError`) from any other failure.
 */
export async function completeModel(
  deps: SelfBenchGatewayDeps,
  grant: TrialKey & { readonly model: string },
  call: {
    readonly system?: string;
    readonly prompt: string;
    /** The model's own limit by default. */
    readonly maxTokens?: number | undefined;
    /** How often a failed call is sent again; the gateway's default otherwise. */
    readonly retries?: number;
    readonly signal: AbortSignal;
  },
): Promise<string> {
  let refusal: string | undefined;
  const gateway = createGateway({
    ...selfBenchOptions(deps),
    ...(call.retries === undefined ? {} : { primaryRetries: call.retries }),
    async providerFetch(input, init) {
      const response = await fetch(input, init);
      refusal = await keyRefusal(response);
      return response;
    },
  });
  const response = await gateway.fetch(
    new Request("https://gateway.invalid/v1/chat/completions", {
      method: "POST",
      signal: call.signal,
      headers: {
        authorization: `Bearer ${signTrialKey(grant, deps.secret)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: `dari/model/${grant.model}`,
        messages: [
          ...(call.system ? [{ role: "system", content: call.system }] : []),
          { role: "user", content: call.prompt },
        ],
        ...(call.maxTokens === undefined ? {} : { max_tokens: call.maxTokens }),
        stream: false,
      }),
    }),
  );
  // Usage may be reported only when the body is drained, including on non-OK responses.
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) {
    const answer = completion.safeParse(body).data?.choices[0]?.message.content;
    if (answer === undefined)
      throw new Error("The model gave no answer. Try again in a few minutes.");
    return answer;
  }
  if (refusal !== undefined) throw new ModelKeyRejectedError(refusal);
  throw new Error(
    failure.safeParse(body).data?.error.message ?? `Model request failed (${response.status}).`,
  );
}

/** Why a provider's response refuses the key, in its own words; undefined when it does not. */
async function keyRefusal(response: Response): Promise<string | undefined> {
  if (![401, 402, 403, 429].includes(response.status)) return undefined;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  const error = failure.safeParse(body).data?.error;
  // OpenAI answers a key out of credit as it does a rate limit, apart from the code.
  if (response.status === 429 && ![error?.code, error?.type].includes("insufficient_quota"))
    return undefined;
  return error?.message ?? `The provider refused this API key (${response.status}).`;
}
