import { boolean, index, integer, jsonb, pgSchema, real, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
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
 * PLAN_2 P5 — service priority & load shedding.
 *
 * The controller answers one question on a timer: "this host is under sustained
 * pressure — what is the least important thing I can stop, and is anything more
 * important depending on it?" The tier alone cannot answer the second half, which
 * is why `dependsOn` is part of the model rather than a later nicety (§P5: the
 * dependency graph is mandatory).
 *
 * Shedding is actuation, so it goes through `issueCommand` like everything else:
 * signed envelope, per-node allowlist, kill-switch, audit. Nothing here bypasses
 * the P0 choke point.
 */

export const servicePriorityTierEnum = dbSchema.enum('service_priority_tier', ['critical', 'high', 'medium', 'low'])

/** How the service is actuated on the host — decides which command action is sent. */
export const servicePriorityKindEnum = dbSchema.enum('service_priority_kind', ['systemd', 'docker', 'pm2'])

export const servicePriority = dbSchema.table(
  'service_priority',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    /** systemd unit, container name, or pm2 process — matches the command params */
    service: text('service').notNull(),
    kind: servicePriorityKindEnum('kind').notNull().default('systemd'),
    tier: servicePriorityTierEnum('tier').notNull().default('medium'),
    /**
     * Services ON THIS NODE that this one needs in order to work. The controller
     * reads it the other way round: a service is not sheddable while a
     * higher-tier service that depends on it is still running.
     */
    dependsOn: jsonb('depends_on').notNull().default([]),
    description: text('description').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // one priority row per service per node — the graph must not have two truths
    uniqueIndex('service_priority_node_service_idx').on(t.nodeId, t.service),
    index('service_priority_ws_idx').on(t.workspaceId, t.nodeId),
  ],
)

/**
 * Per-node controller configuration. Shedding is **off** and **shadow** by
 * default for the same reason a remediation policy is (§6.5): an operator opts
 * into a robot that stops services, it is never inherited from a default.
 *
 * `shedThreshold` and `restoreThreshold` are deliberately two numbers, not one:
 * a single threshold with a settle timer still oscillates around the boundary.
 */
export const sheddingSettings = dbSchema.table(
  'shedding_settings',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** shadow mode: the controller records what it would have stopped and stops nothing */
    dryRun: boolean('dry_run').notNull().default(true),
    /** which agent metric drives pressure — cpu | memory | disk */
    metric: text('metric').notNull().default('memory'),
    /** shed while value >= this for `sustainSeconds` */
    shedThreshold: real('shed_threshold').notNull().default(85),
    /** restore once value <= this for `settleSeconds` — must be below shedThreshold */
    restoreThreshold: real('restore_threshold').notNull().default(65),
    sustainSeconds: integer('sustain_seconds').notNull().default(300),
    settleSeconds: integer('settle_seconds').notNull().default(600),
    /** minimum gap between two controller actions on this node (anti-oscillation) */
    minDwellSeconds: integer('min_dwell_seconds').notNull().default(120),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('shedding_settings_node_idx').on(t.nodeId)],
)

/**
 * Controller state per node. `shed` is a STACK, not a set: restore order is
 * exactly the reverse of shed order, which is what keeps a service from coming
 * back before the thing it depends on does.
 */
export const sheddingState = dbSchema.table(
  'shedding_state',
  {
    nodeId: uuid('node_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    /** [{ service, kind, tier, at, commandId, dryRun }] in shed order — pop to restore */
    shed: jsonb('shed').notNull().default([]),
    /** first tick at which the value crossed shedThreshold; null while healthy */
    pressureSince: timestamp('pressure_since', { withTimezone: true, mode: 'string' }),
    /** first tick at which the value dropped under restoreThreshold */
    recoveredSince: timestamp('recovered_since', { withTimezone: true, mode: 'string' }),
    /** last shed OR restore — the dwell clock, so both directions share one timer */
    lastActionAt: timestamp('last_action_at', { withTimezone: true, mode: 'string' }),
    lastValue: real('last_value'),
    lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true, mode: 'string' }),
    updatedAt: updatedAt(),
  },
  (t) => [index('shedding_state_ws_idx').on(t.workspaceId)],
)

export const sheddingEventActionEnum = dbSchema.enum('shedding_event_action', [
  'shed',
  'restore',
  /** the controller wanted to act and a guard refused — reason says which */
  'skipped',
])

/**
 * Append-only controller log. A `skipped` row is written only when there WAS a
 * candidate and something refused it; a quiet tick writes nothing, or the table
 * would be 99% "nothing happened" and useless at 3am.
 */
export const sheddingEvents = dbSchema.table(
  'shedding_events',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    action: sheddingEventActionEnum('action').notNull(),
    service: text('service'),
    tier: servicePriorityTierEnum('tier'),
    /** metric value that drove the decision */
    value: real('value'),
    reason: text('reason').notNull().default(''),
    /** null on a shadow action or a skip — there is no command to point at */
    commandId: uuid('command_id'),
    dryRun: boolean('dry_run').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index('shedding_events_node_created_idx').on(t.nodeId, t.createdAt),
    index('shedding_events_created_idx').on(t.createdAt),
  ],
)
