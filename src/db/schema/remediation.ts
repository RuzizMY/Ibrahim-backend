import { boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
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
 * PLAN_2 P4 — remediation. The tables that turn a condition into a signed node
 * command. Every automated actuation path in the platform passes a guard chain
 * built from these rows:
 *
 *   kill-switch → policy enabled → maintenance window → cooldown →
 *   rate window → per-node lock → blast radius → dry-run
 *
 * Commands themselves still live in `infra_commands`; an execution only records
 * the ids it issued, so "what did the robot do to this host" is one join away.
 */

// ---- workspace-level kill-switch (§2.6) -----------------------------------------------

/**
 * One row per workspace, created lazily on first read. `killSwitch` halts ALL
 * automated actuation (policies, rule-triggered workflows, scheduled commands)
 * while leaving observability and human-issued commands alive — the invariant is
 * "stop the robots", not "stop the operators".
 */
export const remediationSettings = dbSchema.table('remediation_settings', {
  workspaceId: uuid('workspace_id').primaryKey(),
  killSwitch: boolean('kill_switch').notNull().default(false),
  /** who flipped it, and when — surfaced in the topbar banner */
  killSwitchBy: uuid('kill_switch_by'),
  killSwitchAt: timestamp('kill_switch_at', { withTimezone: true, mode: 'string' }),
  killSwitchReason: text('kill_switch_reason'),
  updatedAt: updatedAt(),
})

// ---- policies -------------------------------------------------------------------------

export const remediationPolicies = dbSchema.table(
  'remediation_policies',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    /**
     * Shadow mode. Defaults TRUE deliberately (§6.5): a new policy produces the
     * execution log it *would* have written and issues zero commands until an
     * operator has read a few runs and turned it off.
     */
    dryRun: boolean('dry_run').notNull().default(true),
    /** { kind: 'alert' | 'metric' | 'schedule' | 'manual', ... } — validated by triggerSchema */
    trigger: jsonb('trigger').notNull(),
    /** { kind: 'node' | 'roleTag' | 'all', ... } — which hosts this policy may touch */
    target: jsonb('target').notNull(),
    /** ordered step list — command | wait | verify | notify */
    steps: jsonb('steps').notNull().default([]),
    /** steps run when a step with onFailure:'escalate' fails; null disables escalation */
    escalation: jsonb('escalation'),
    /** guards (§2.7) */
    cooldownSeconds: integer('cooldown_seconds').notNull().default(300),
    maxPerWindow: integer('max_per_window').notNull().default(3),
    windowSeconds: integer('window_seconds').notNull().default(3600),
    /** blast radius: most nodes one trigger may fan out to */
    maxNodes: integer('max_nodes').notNull().default(1),
    lastTriggeredAt: timestamp('last_triggered_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('remediation_policies_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

export const remediationExecutionStatusEnum = dbSchema.enum('remediation_execution_status', [
  'running',
  'succeeded',
  'failed',
  /** a guard refused before any step ran — `skipReason` says which one */
  'skipped',
  /** primary steps failed and the escalation branch ran */
  'escalated',
])

export const remediationExecutions = dbSchema.table(
  'remediation_executions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    policyId: uuid('policy_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    status: remediationExecutionStatusEnum('status').notNull().default('running'),
    /** true when this run issued nothing — the shadow log (§2.8) */
    dryRun: boolean('dry_run').notNull().default(false),
    /** what set it off: { kind, alertId?, ruleId?, value?, actorId? } */
    trigger: jsonb('trigger').notNull().default({}),
    /** per-step record: { index, type, status, detail, startedAt, finishedAt } */
    steps: jsonb('steps').notNull().default([]),
    /** ids in infra_commands, in issue order — empty on a dry run */
    commandIds: jsonb('command_ids').notNull().default([]),
    skipReason: text('skip_reason'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [
    index('remediation_executions_ws_started_idx').on(t.workspaceId, t.startedAt),
    index('remediation_executions_policy_started_idx').on(t.policyId, t.startedAt),
    index('remediation_executions_node_started_idx').on(t.nodeId, t.startedAt),
  ],
)

// ---- maintenance / blackout windows (§2.7) --------------------------------------------

/**
 * Recurring blackout. While a window is open, automated actuation whose target
 * falls in `scope` is skipped (logged as `skipped`, never silently dropped).
 * Human-issued commands are unaffected — a maintenance window is not a lock.
 */
export const maintenanceWindows = dbSchema.table(
  'maintenance_windows',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** { kind: 'all' } | { kind: 'node', nodeIds } | { kind: 'roleTag', tags } */
    scope: jsonb('scope').notNull().default({ kind: 'all' }),
    cron: text('cron').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    durationSeconds: integer('duration_seconds').notNull(),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('maintenance_windows_ws_name_idx').on(t.workspaceId, t.name)],
)
