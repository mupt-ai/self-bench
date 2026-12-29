import { bigint, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { ResourceLimits } from "../contracts/resources.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * Organization model and sandbox credentials. `secret` is the sealed JSON of the credential's
 * value (plus the Modal token ID or Vercel team/project); only the worker and create path open it.
 * `max_sandboxes`, `max_builds` and `max_total_memory_mb` limit concurrent work;
 * `resource_limits` is the most one of its
 * sandboxes may use (ResourceLimits); `models` are a custom endpoint's model IDs. `key_last4` and
 * `key_fingerprint` name a model API key without opening it (verifyKey in
 * @mupt-ai/dari-gateway/keys).
 */
export const credentials = pgTable(
  "credentials",
  {
    id: uuid("id").primaryKey(),
    orgId: bigint("org_id", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    auth: text("auth").notNull(),
    endpoint: text("endpoint"),
    maxSandboxes: integer("max_sandboxes"),
    maxBuilds: integer("max_builds"),
    maxTotalMemoryMb: integer("max_total_memory_mb"),
    resourceLimits: jsonb("resource_limits").$type<ResourceLimits>(),
    models: text("models").array(),
    secret: text("secret"),
    keyLast4: text("key_last4"),
    keyFingerprint: text("key_fingerprint"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    deletedAt: timestamptz("deleted_at"),
  },
  (table) => [index("credentials_org").on(table.orgId)],
);
