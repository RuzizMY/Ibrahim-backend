import { index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

const dbSchema = pgSchema('ibrahim')

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/**
 * PLAN_7 T1 — desired state for one node's telemetry data plane.
 *
 * The agent (`backend-service/agent-go`) stays the control plane; Fluent Bit and the
 * OpenTelemetry Collector are child processes it supervises. This row is the contract
 * between the two: the plane writes `sources`/`otlp`/`resource` and bumps `version`,
 * the agent compares `desiredHash` on every heartbeat, applies, and reports back into
 * `reported`. No column on `infra_nodes` changes — this table points at it (§0).
 *
 * Telemetry itself never lands here: log lines and spans go to the `ibrahim-logs` /
 * `ibrahim-traces` datastreams, metric points to `ibrahim-metrics`.
 */
export const telemetryCollectorStatusEnum = dbSchema.enum('telemetry_collector_status', [
  /** written, not yet acknowledged by the host at this version */
  'pending',
  'applied',
  /** the host validated or started the rendered config and it failed — last-good is still running */
  'failed',
])

/**
 * PLAN_7 T5 — where this host's data plane runs. It decides what gets RENDERED, not
 * what the agent is: one binary supervises the same two collectors everywhere, but a
 * DaemonSet tails `/var/log/containers` and needs pod enrichment, a Docker host tails
 * the json-file driver, and Windows reads the Event Log.
 */
export const telemetryPlatformEnum = dbSchema.enum('telemetry_platform', [
  'linux',
  'kubernetes',
  'docker',
  'windows',
])

export const telemetryCollectors = dbSchema.table(
  'telemetry_collectors',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    /** reported by the agent at enrollment; drives the rendered inputs and filters (T5) */
    platform: telemetryPlatformEnum('platform').notNull().default('linux'),
    /**
     * T5: the `k8s_clusters` row (PLAN_5 K0) this DaemonSet belongs to, resolved from
     * the cluster name the chart was installed with. Null when the name matched no
     * registered cluster — the logs still carry `k8s.cluster.name`, they just do not
     * join to a cluster page, and the node drawer says so rather than pretending.
     */
    clusterId: uuid('cluster_id'),
    /** [{ id, kind: file|journald|docker|windows_event, path, format, serviceName, environment, appId, multiline }] */
    sources: jsonb('sources').notNull().default([]),
    /** { enabled, grpcPort, httpPort } — the host's OTLP receive endpoint for local apps */
    otlp: jsonb('otlp').notNull().default({}),
    /** static resource attributes stamped on everything this host ships */
    resource: jsonb('resource').notNull().default({}),
    /** bumped on every write; the agent only re-applies when the hash changes */
    version: integer('version').notNull().default(1),
    /** sha256 over the rendered config bundle — the agent's idempotency key */
    desiredHash: text('desired_hash').notNull().default(''),
    appliedVersion: integer('applied_version'),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    status: telemetryCollectorStatusEnum('status').notNull().default('pending'),
    lastError: text('last_error'),
    /**
     * Latest per-collector health straight off the heartbeat:
     * [{ name, running, pid, restarts, configVersion, bufferBytes, recordsShipped,
     *    recordsDropped, lastError }]. Lives here rather than on `infra_nodes` so a
     * shipped table keeps its columns (§0 "no ALTER on shipped tables").
     */
    reported: jsonb('reported').notNull().default([]),
    reportedAt: timestamp('reported_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // one desired state per node — the agent asks for "my config", not "a config"
    uniqueIndex('telemetry_collectors_node_idx').on(t.nodeId),
    index('telemetry_collectors_ws_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * PLAN_7 T4 — the rollup of what has actually been OBSERVED, as opposed to what an
 * operator registered by hand (`monitored_services`).
 *
 * One row per `(service.name, environment)` pair seen on any signal. Written by the
 * discovery flush (`modules/telemetry/discovery.ts`) draining a Redis window every
 * 30s — never one write per document (PLAN_7 §44) — and read by `/observe`'s
 * Detected section. Promotion sets `monitoredServiceId`; the row stays, so a
 * promoted service still reports which signals are actually arriving.
 */
export const telemetryServices = dbSchema.table(
  'telemetry_services',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** `service.name` verbatim off the document — free text, not a slug */
    name: text('name').notNull(),
    /** normalized at ingest (`prod`→`production`) but still free text (§T4) */
    environment: text('environment').notNull(),
    /** { logs, metrics, traces } → last-seen ISO timestamp; a missing key means never seen */
    signals: jsonb('signals').notNull().default({}),
    /** enrolled hosts this service has been seen on; capped, newest kept */
    nodeIds: jsonb('node_ids').notNull().default([]),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    /** set once promoted — points at the `monitored_services` row driving the shipped UI */
    monitoredServiceId: uuid('monitored_service_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // the identity of a detected service IS (name, environment) — the upsert key
    uniqueIndex('telemetry_services_ws_name_env_idx').on(t.workspaceId, t.name, t.environment),
    index('telemetry_services_ws_seen_idx').on(t.workspaceId, t.lastSeenAt),
  ],
)
