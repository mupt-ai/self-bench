import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { GenerationBatch } from "../generation/batches/types.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
/** Each batch's record, which its selfBenchBatchWorkflow writes and the batch page reads. */
export const generationBatches = pgTable(
  "generation_batches",
  {
    runId: text("run_id").primaryKey(),
    state: jsonb("state").$type<GenerationBatch>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("generation_batches_active")
      .on(table.runId)
      .where(
        sql`${table.state}->>'phase' in ('preparing','discovering','authoring','exporting','cancelling')`,
      ),
  ],
);
