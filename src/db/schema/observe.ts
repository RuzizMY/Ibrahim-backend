import { boolean, doublePrecision, index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §11.2 observe / service-monitoring table (plan 15). scrape / slo are jsonb —
// shapes validated by zod at the route layer. Scraped metric points live in the
// `ibrahim-metrics` ES datastream, never in Postgres. computed_status /
// last_scrape_* are written by the scraper worker on every interval.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/**
 * PLAN_7 T4 widened this from `['production', 'staging']`. Telemetry environments are
 * free text out of the collector config, so promoting a detected `development` service
 * used to fail on insert. `ADD VALUE` is additive: every shipped row and filter keeps
 * working, and anything the ingest normalizer does not recognise lands on `other`
 * rather than being silently mislabelled as staging (PLAN_7_IMPLT D8).
 */
export const observeEnvEnum = dbSchema.enum('observe_env', ['production', 'staging', 'development', 'other'])

export const observeStatusEnum = dbSchema.enum('observe_status', ['healthy', 'degraded', 'critical'])

export const observeScrapeStatusEnum = dbSchema.enum('observe_scrape_status', ['ok', 'failing'])

export const monitoredServices = dbSchema.table(
  'monitored_services',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    env: observeEnvEnum('env').notNull(),
    team: text('team'),
    /** { type: "prometheus" | "promql", url, intervalSeconds, auth?, mapping } | { type: "elasticsearch", sourceId, index, timeField, intervalSeconds, mapping }.
     * `auth` records the scheme only — token/password live in the vault under (ownerType 'monitored_service', serviceId). */
    scrape: jsonb('scrape').notNull(),
    /** { p95LatencyMs, errorRatePct, uptimePct } */
    slo: jsonb('slo').notNull(),
    /** §11.3 user-built panel layout: { panels: [{ id, title, type, series, layout, ... }],
     * defaultRange, refreshSeconds, templateId }. Panels reference keys in scrape.mapping. */
    dashboard: jsonb('dashboard').notNull().default({ panels: [], defaultRange: '1h', refreshSeconds: null, templateId: null }),
    retentionDays: integer('retention_days').notNull().default(30),
    enabled: boolean('enabled').notNull().default(true),
    /** computed by the scraper each interval — cheap source for the §19 overview count */
    computedStatus: observeStatusEnum('computed_status').notNull().default('healthy'),
    lastScrapeStatus: observeScrapeStatusEnum('last_scrape_status'),
    lastScrapeAt: timestamp('last_scrape_at', { withTimezone: true, mode: 'string' }),
    lastScrapeError: text('last_scrape_error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('monitored_services_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('monitored_services_ws_slug_idx').on(t.workspaceId, t.slug),
  ],
)

/**
 * P4 — an SLO as an object of its own, with an error budget, rather than the three
 * thresholds in `monitored_services.slo`. Those thresholds say whether the last hour
 * looked healthy; this says how much unreliability is left to spend over a rolling
 * window, and how fast it is being spent. The SLI reads the service's own metric
 * points in `ibrahim-metrics`, so an SLO always belongs to one monitored service.
 *
 * `sli` is jsonb, validated by zod in `modules/slos/schemas.ts`:
 *   { type: 'ratio', bad, total }            — event-based: bad events / all events
 *   { type: 'latency', metric, thresholdMs } — time-slice: samples over the threshold / all samples
 * Burn-rate alerts are ordinary alert rules with a `slo` condition (alerts/schemas.ts).
 */
export const slos = dbSchema.table(
  'slos',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    sli: jsonb('sli').notNull(),
    /** target share of good events, e.g. 99.9 */
    objectivePct: doublePrecision('objective_pct').notNull(),
    /** rolling window the budget is counted over */
    windowDays: integer('window_days').notNull().default(30),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('slos_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('slos_service_idx').on(t.serviceId),
    uniqueIndex('slos_ws_name_idx').on(t.workspaceId, t.name),
  ],
)
