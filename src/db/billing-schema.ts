import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { orgs } from "./core-schema.js";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export interface BillingModelRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Integer rates frozen when usage was recorded, so later catalog changes cannot rewrite invoices. */
export const billingRateSnapshots = pgTable("billing_rate_snapshots", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
  configHash: text("config_hash").notNull().unique(),
  policyVersion: text("policy_version").notNull(),
  unitScale: integer("unit_scale").notNull(),
  markupBps: integer("markup_bps").notNull(),
  meterEventName: text("meter_event_name").notNull(),
  modelRates: jsonb("model_rates").$type<Record<string, BillingModelRates>>().notNull(),
  vcpuUnitsPerSecond: integer("vcpu_units_per_second").notNull(),
  gibUnitsPerSecond: integer("gib_units_per_second").notNull(),
});

/**
 * One metered generation stage's platform usage (model tokens, sandbox seconds, estimated
 * cost). Only managed resources are recorded: usage on an organization's own credentials is
 * billed by the provider, not by SelfBench. USD columns are estimates; billable units come
 * from the rate snapshot.
 */
export const generationUsage = pgTable(
  "generation_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: text("run_id").notNull(),
    orgId: bigint("org_id", { mode: "number" }).notNull(),
    stage: text("stage").notNull(),
    managed: boolean("managed").notNull(),
    managedModel: boolean("managed_model").notNull().default(false),
    managedSandbox: boolean("managed_sandbox").notNull().default(false),
    provider: text("provider"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    modelCostUsd: doublePrecision("model_cost_usd"),
    sandboxSeconds: integer("sandbox_seconds").notNull(),
    sandboxCostUsd: doublePrecision("sandbox_cost_usd"),
    /** A started sandbox is billed once, however often the activity that stops it retries. */
    sandboxId: text("sandbox_id"),
    /** Frozen integer rates used to compute billable units; estimates stay in the USD columns. */
    rateSnapshotId: bigint("rate_snapshot_id", { mode: "number" }).references(
      () => billingRateSnapshots.id,
    ),
    modelBillableUnits: bigint("model_billable_units", { mode: "number" }).notNull().default(0),
    sandboxBillableUnits: bigint("sandbox_billable_units", { mode: "number" }).notNull().default(0),
    recordedAt: timestamptz("recorded_at").notNull().defaultNow(),
  },
  (table) => [
    index("generation_usage_run_id").on(table.runId),
    uniqueIndex("generation_usage_sandbox_id").on(table.sandboxId),
  ],
);

/** Per-organization Stripe customer and subscription. Absent row means billing was never started. */
export const orgBilling = pgTable("org_billing", {
  orgId: bigint("org_id", { mode: "number" })
    .primaryKey()
    .references(() => orgs.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").unique(),
  stripeSubscriptionId: text("stripe_subscription_id"),
  status: text("status").notNull().default("none"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  currentPeriodEnd: timestamptz("current_period_end"),
  updatedAt: timestamptz("updated_at").notNull().defaultNow(),
});

/**
 * Usage handed back to an organization. Each refund is one negative meter event that cancels
 * the usage already sent to Stripe in the open billing period, so its invoice line nets out.
 */
export const billingRefunds = pgTable("billing_refunds", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: bigint("org_id", { mode: "number" })
    .notNull()
    .references(() => orgs.id, { onDelete: "restrict" }),
  /** Null for refunds recorded by an operator outside the app. */
  adminUserId: bigint("admin_user_id", { mode: "number" }),
  reason: text("reason").notNull(),
  /** Positive billable units handed back; the meter event carries the negative value. */
  units: bigint("units", { mode: "number" }).notNull(),
  unitScale: integer("unit_scale").notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
});

/**
 * Meter events to send to Stripe, delivered by the API. A usage event is written in the usage
 * transaction; a refund event is written with its refund.
 */
export const billingOutbox = pgTable(
  "billing_outbox",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    usageId: bigint("usage_id", { mode: "number" })
      .references(() => generationUsage.id)
      .unique(),
    refundId: bigint("refund_id", { mode: "number" })
      .references(() => billingRefunds.id)
      .unique(),
    orgId: bigint("org_id", { mode: "number" }).notNull(),
    identifier: text("identifier").notNull().unique(),
    eventName: text("event_name").notNull(),
    customerId: text("customer_id").notNull(),
    value: bigint("value", { mode: "number" }).notNull(),
    status: text("status", { enum: ["pending", "delivering", "sent", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
    sentAt: timestamptz("sent_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("billing_outbox_delivery").on(table.status, table.nextAttemptAt),
    check("billing_outbox_source", sql`num_nonnulls(${table.usageId}, ${table.refundId}) = 1`),
  ],
);

/**
 * Audit log of past invoice-credit grants. The app no longer grants credits; the definition stays
 * so migrations keep the table and its history.
 * @public
 */
export const billingCreditGrants = pgTable("billing_credit_grants", {
  requestId: text("request_id").primaryKey(),
  adminUserId: bigint("admin_user_id", { mode: "number" }).notNull(),
  targetOrgId: bigint("target_org_id", { mode: "number" })
    .notNull()
    .references(() => orgs.id, { onDelete: "restrict" }),
  amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(),
  stripeCustomerId: text("stripe_customer_id").notNull(),
  stripeTransactionId: text("stripe_transaction_id"),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
});

/** Stripe event ids already applied, so webhook retries do not double-apply subscription state. */
export const billingWebhookEvents = pgTable("billing_webhook_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  processedAt: timestamptz("processed_at").notNull().defaultNow(),
});
