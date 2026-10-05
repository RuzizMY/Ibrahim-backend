import { boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// K6_TESTING L0 — performance tests.
//
// Three tables, not thirteen. A test's scenario, load profile and thresholds are
// ONE document (`definition`), because they are edited together, versioned
// together and snapshotted together onto a run — a row per step would be a join
// for something nobody queries by step. Nothing here is named after k6: the
// definition is engine-independent and `engine` on the run says what executed it.

/**
 * A Docker daemon a load generator can run on, other than the platform's own.
 * The platform's build host needs no row — `runner_id IS NULL` means "the Docker
 * host this deployment already uses".
 */
export const loadTestRunners = dbSchema.table(
  'load_test_runners',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /**
     * `tcp` = the Docker API on host:port (TLS when a client cert is stored) · `ssh` = docker over ssh ·
     * `k8s` (L4) = a Job in `namespace` on a registered cluster — `host` is '' and `port` 0 for that kind
     */
    kind: text('kind').notNull(),
    host: text('host').notNull(),
    port: integer('port').notNull(),
    /** k8s only: the cluster registry row, and where in it the generator pod is created */
    clusterId: uuid('cluster_id'),
    namespace: text('namespace'),
    /** ssh only */
    username: text('username'),
    /** the workspace's choice when a test names no runner; at most one (partial unique index) */
    isDefault: boolean('is_default').notNull().default(false),
    /** what the last Test read off the daemon: version, cpus, memory. Null until tested. */
    info: jsonb('info'),
    lastStatus: text('last_status'),
    lastError: text('last_error'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex('load_test_runners_ws_name_idx').on(t.workspaceId, t.name)],
)

export const loadTests = dbSchema.table(
  'load_tests',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** `builder` = compiled from `definition.steps` · `script` = `script` is the scenario */
    mode: text('mode').notNull().default('builder'),
    /** target · environment · steps · load · thresholds · variables — see loadtests/schemas.ts */
    definition: jsonb('definition').notNull(),
    /** script mode only: the scenario, exactly as typed */
    script: text('script').notNull().default(''),
    /** where it runs; null follows the workspace default, then the platform's Docker host */
    runnerId: uuid('runner_id'),
    /**
     * L4: `[{ runnerId, weight }]` — several load generators sharing one run. Empty
     * means one generator, chosen by `runner_id` as before.
     */
    generators: jsonb('generators').notNull().default([]),
    /** bumped on every change to what would execute — a run records the one it ran */
    version: integer('version').notNull().default(1),
    /** L2: the run later runs are compared against; null = no baseline chosen */
    baselineRunId: uuid('baseline_run_id'),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex('load_tests_ws_name_idx').on(t.workspaceId, t.name),
    index('load_tests_ws_updated_idx').on(t.workspaceId, t.updatedAt),
  ],
)

export const loadTestRuns = dbSchema.table(
  'load_test_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    testId: uuid('test_id').notNull(),
    /** per-test sequence, so a run reads as "#12" */
    number: integer('number').notNull(),
    /** queued · validating · starting · running · stopping · completed · threshold_failed · failed · cancelled · timeout */
    status: text('status').notNull().default('queued'),
    trigger: text('trigger').notNull().default('manual'),
    testVersion: integer('test_version').notNull(),
    testName: text('test_name').notNull(),
    mode: text('mode').notNull(),
    /** what ran: the definition as it was, so editing the test never rewrites history */
    definition: jsonb('definition').notNull(),
    /** the compiled program handed to the engine */
    script: text('script').notNull().default(''),
    engine: text('engine').notNull().default('k6'),
    engineImage: text('engine_image'),
    runnerId: uuid('runner_id'),
    /** the runner's name when the run started — the row may be renamed or deleted later */
    runnerLabel: text('runner_label').notNull().default(''),
    /**
     * L4: one entry per load generator of a distributed run — what it was asked to
     * carry and how it ended. Empty on a run with one generator, where
     * `runner_id` / `runner_label` already say everything.
     */
    generators: jsonb('generators').notNull().default([]),
    /** the caps this run was held to: maxVus · maxDurationSeconds · maxRps · cpus · memoryMb */
    limits: jsonb('limits'),
    /** normalized result — see loadtests/engine.ts `RunSummary` */
    summary: jsonb('summary'),
    /** [{ label, expression, ok }] */
    thresholds: jsonb('thresholds'),
    /** [{ t, vus, rps, avgMs, p95Ms, errorRate, wP50Ms, wP95Ms, wP99Ms, codes }] sampled while it ran */
    series: jsonb('series').notNull().default([]),
    /** tail of the engine's output, secrets scrubbed */
    logs: jsonb('logs').notNull().default([]),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('load_test_runs_test_number_idx').on(t.testId, t.number),
    index('load_test_runs_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('load_test_runs_ws_status_idx').on(t.workspaceId, t.status),
  ],
)

/**
 * K6_TESTING L3 — hosts this workspace has approved as load test targets.
 * Hostname only, exact and lowercased: a wildcard would approve hosts nobody
 * looked at, and a port or a path is not what decides whose machine it is.
 */
export const loadTestTargets = dbSchema.table(
  'load_test_targets',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    host: text('host').notNull(),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('load_test_targets_ws_host_idx').on(t.workspaceId, t.host)],
)
