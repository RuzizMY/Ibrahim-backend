import { boolean, doublePrecision, index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §9.4 alert engine tables (plan 07). condition/channels/escalation/labels are
// jsonb — shapes validated by zod at the route layer (§9.1). eval_state is
// evaluator-owned (ok/pending tracking, open-alert pointer): routes never
// write it, so rule PATCHes and evaluator ticks cannot clobber each other.

export const alertSeverityEnum = dbSchema.enum('alert_severity', ['critical', 'warning', 'info'])

export const alertStatusEnum = dbSchema.enum('alert_status', ['active', 'acknowledged', 'resolved'])

// O4 — `warn`: a rule crossed its warning threshold. No alert row exists for it.
export const alertNotificationKindEnum = dbSchema.enum('alert_notification_kind', ['fire', 'escalate', 'resolve', 'warn'])

export const alertNotificationStatusEnum = dbSchema.enum('alert_notification_status', ['sent', 'failed'])

export const alertRules = dbSchema.table(
  'alert_rules',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    severity: alertSeverityEnum('severity').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** §9.1 condition: { sourceId, query, operator, threshold, forDuration, evaluateEvery } */
    condition: jsonb('condition').notNull(),
    /** [{ sourceId, template? }] — notification connector sources */
    channels: jsonb('channels').notNull().default([]),
    /** { afterMinutes, channels } | null — fires once if unacknowledged (§9.3) */
    escalation: jsonb('escalation'),
    labels: jsonb('labels').notNull().default({}),
    /** auto-resolve when the condition clears (§9.3) — configurable, default on */
    autoResolve: boolean('auto_resolve').notNull().default(true),
    /** evaluator-owned: { status: ok|pending|firing, pendingSince?, activeAlertId?, lastValue?, lastEvaluatedAt?, lastError? } */
    evalState: jsonb('eval_state').notNull().default({}),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [index('alert_rules_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

export const alerts = dbSchema.table(
  'alerts',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    ruleId: uuid('rule_id').notNull(),
    /** denormalized from the rule — workspace scoping without a join (§22.9) */
    workspaceId: uuid('workspace_id').notNull(),
    status: alertStatusEnum('status').notNull().default('active'),
    severity: alertSeverityEnum('severity').notNull(),
    value: doublePrecision('value').notNull(),
    threshold: doublePrecision('threshold').notNull(),
    triggeredAt: timestamp('triggered_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true, mode: 'string' }),
    acknowledgedBy: uuid('acknowledged_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'string' }),
    resolutionNote: text('resolution_note'),
    /** notifications suppressed until this passes; evaluation continues (§9.3) */
    silencedUntil: timestamp('silenced_until', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('alerts_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('alerts_rule_created_idx').on(t.ruleId, t.createdAt),
  ],
)

export const alertNotifications = dbSchema.table(
  'alert_notifications',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    /** null for a `warn` delivery — a warning never creates an alert (O4) */
    alertId: uuid('alert_id'),
    /** O4 — set on every row written since 0065, so a warn delivery still says which rule */
    ruleId: uuid('rule_id'),
    channelSourceId: uuid('channel_source_id').notNull(),
    kind: alertNotificationKindEnum('kind').notNull(),
    status: alertNotificationStatusEnum('status').notNull(),
    error: text('error'),
    /** 1-based delivery attempt — every attempt gets its own row (§9.3 retry) */
    attempt: integer('attempt').notNull().default(1),
    attemptedAt: timestamp('attempted_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('alert_notifications_alert_idx').on(t.alertId, t.attemptedAt)],
)

/**
 * DATADOG_IMPLT_2 O4 — every change of a rule's evaluation status, append-only.
 *
 * Written by the evaluator right after the state write, best-effort: the state row is the
 * source of truth for what the rule IS; this is the record of how it got there. `alertId`
 * is set where an alert instance was involved (fired, resolved). Routes only read it.
 */
export const alertTransitions = dbSchema.table(
  'alert_transitions',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    ruleId: uuid('rule_id').notNull(),
    alertId: uuid('alert_id'),
    /** 'ok' | 'warning' | 'pending' | 'firing' */
    from: text('from').notNull(),
    to: text('to').notNull(),
    /** null when a person resolved it and nothing was measured */
    value: doublePrecision('value'),
    threshold: doublePrecision('threshold'),
    at: timestamp('at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('alert_transitions_rule_at_idx').on(t.ruleId, t.at)],
)
