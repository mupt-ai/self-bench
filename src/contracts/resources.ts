import { z } from "zod";

/** The aggregate cap in MiB fits a PostgreSQL integer. */
export const MAX_TOTAL_MEMORY_MB = 2_147_483_647;

/**
 * What one sandbox may use: vCPUs, memory and disk (MiB). A sandbox credential saves the most its
 * account allows (its plan's per-sandbox limits), typed in or inferred from the provider with its
 * key (resource-inference.ts). A task asking for more is refused before any trial of it starts,
 * rather than failing partway through, after its image builds or its agent has spent.
 */
export const resourceLimitsSchema = z
  .object({
    cpus: z.number().positive().max(1024).optional(),
    memoryMb: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024)
      .optional(),
    storageMb: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024)
      .optional(),
  })
  .strict();

export type ResourceLimits = z.infer<typeof resourceLimitsSchema>;

/** What a task's `[environment]` asks for; an absent value takes the provider's default. */
export type ResourceRequest = ResourceLimits;
