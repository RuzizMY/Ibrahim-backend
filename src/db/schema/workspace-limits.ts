import { bigint, doublePrecision, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

/**
 * DATADOG_IMPLT_2 O2 — per-workspace limits (MULTI_TENANT T1.6's table, telemetry
 * columns only for now).
 *
 * Every column is nullable and `null` resolves to the deployment's TELEMETRY_DEFAULT_*
 * env value (the assistant tool-limits precedent, migration 0054); `0` means unlimited.
 * A workspace with no row therefore behaves exactly as the env says.
 *
 * There is deliberately no tenant-facing write route: a workspace admin able to raise
 * their own quota would make the quota decorative. Operators set a row directly.
 */
export const workspaceLimits = dbSchema.table(
  'workspace_limits',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /** decoded bytes across logs + traces + metrics per UTC day */
    telemetryBytesPerDay: bigint('telemetry_bytes_per_day', { mode: 'number' }),
    /** sustained records per second, per signal (token bucket with a burst) */
    telemetryRecordsPerSecond: integer('telemetry_records_per_second'),
    /** soft limit: an estimate past this warns, it never drops */
    metricSeriesPerDay: integer('metric_series_per_day'),
    /** read by O3b retention routing; stored here so the row has one home */
    logRetentionTier: text('log_retention_tier'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex('workspace_limits_ws_idx').on(t.workspaceId)],
)

/**
 * DATADOG_IMPLT_2 O2 — the hard cardinality control. A label matching `labelKey` on a
 * metric whose name matches the `metricPattern` glob is stripped at ingest, before the
 * point is counted or stored. Added by a human from the cardinality table's proposal;
 * nothing is ever dropped automatically (D14).
 */
export const telemetryDropLabels = dbSchema.table(
  'telemetry_drop_labels',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /** `*` and `?` glob over the metric name, e.g. `http.server.*` */
    metricPattern: text('metric_pattern').notNull(),
    labelKey: text('label_key').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('telemetry_drop_labels_rule_idx').on(t.workspaceId, t.metricPattern, t.labelKey)],
)

/**
 * DATADOG_IMPLT_2 O3c — server-side trace sampling for DIRECT OTLP (spans sent with a
 * workspace token, not through an agent — an agent's traces are sampled by its own
 * collector, and sampling them twice would multiply the rates).
 *
 * A trace is kept when `hash(trace_id)` falls under `trace_percent`, so every span of a
 * kept trace is kept on every ingest process; a span with `status: error` is always kept.
 * No row = keep everything. Unlike `workspace_limits` this is the workspace's own choice
 * about its own data, so its admins write it (audited).
 */
export const telemetrySampling = dbSchema.table(
  'telemetry_sampling',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    tracePercent: doublePrecision('trace_percent').notNull(),
    updatedBy: uuid('updated_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex('telemetry_sampling_ws_idx').on(t.workspaceId)],
)
