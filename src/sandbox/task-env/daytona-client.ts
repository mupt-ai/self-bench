import { Daytona, DaytonaRateLimitError } from "@daytonaio/sdk";

export function defaultDaytonaClient(env: NodeJS.ProcessEnv): Daytona {
  const apiKey = env.DAYTONA_API_KEY?.trim();
  const apiUrl = env.DAYTONA_API_URL?.trim();
  const target = env.DAYTONA_TARGET?.trim();
  return new Daytona({
    ...(apiKey ? { apiKey } : {}),
    ...(apiUrl ? { apiUrl } : {}),
    ...(target ? { target } : {}),
  });
}

/** Daytona refuses a sandbox past the account's totals, and throttles; either way a slot may free. */
export const outOfRoom = (error: unknown) =>
  error instanceof DaytonaRateLimitError ||
  (error instanceof Error && /total .*(limit exceeded|quota)/i.test(error.message));
