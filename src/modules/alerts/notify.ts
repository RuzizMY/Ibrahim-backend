import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config, webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { alertNotifications, alertRules, alerts } from '../../db/schema/alerts.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { emitEvent } from '../../events/index.js'
import { newId } from '../../lib/ids.js'
import { webhookHeaders } from '../../lib/webhook-signing.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { sendPagerDutyEvent } from '../data-sources/pagerduty.js'
import { sendNotification } from '../data-sources/senders.js'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import { queryProxy } from '../query-proxy/service.js'
import { dispatchAction, renderAction } from '../workflows/actions.js'
import { lookupPath, type TemplateContext } from '../workflows/templates.js'
import type { AlertChannel } from './schemas.js'
import { isSilenced, type AlertRow, type AlertRuleRow } from './service.js'

const log = pino({ name: 'alert-notify', level: config.LOG_LEVEL })

/** Links in a notification are clicked by a person, so they point at the web app, not the API. */
const webLink = (path: string) => `${webUrl()}${path}`

/**
 * Notification fan-out (plan 07 task 4): one `notifications` job per channel,
 * delivered through the same connectors as workflow actions. Retry 3 attempts
 * with exponential backoff via delayed re-enqueue; EVERY attempt lands as an
 * alert_notifications row + event-store doc (§9.3). The processor never throws
 * — queue-level retries stay off, failures end in rows (NFR 7.3).
 */

export const MAX_NOTIFY_ATTEMPTS = 3
const BACKOFF_BASE_MS = 1_000

/** `warn` (O4): the rule crossed its warning threshold — there is no alert instance */
export type NotificationKind = 'fire' | 'escalate' | 'resolve' | 'warn'

/** Default message: rule name, severity, value vs threshold, link (plan 07 task 4). */
const DEFAULT_TEMPLATE =
  '[{{severity}}] {{rule.name}} {{verb}}: value {{value}} (threshold {{operator}} {{threshold}})\n{{link}}'

/** Metric conditions know the service and the metric, so the default says so. */
const DEFAULT_METRIC_TEMPLATE =
  '[{{severity}}] {{rule.name}} {{verb}}\n{{service.name}} · {{metric.key}} ({{metric.agg}} over {{metric.window}}) = {{value}}\nthreshold {{operator}} {{threshold}}\n{{link}}'

const VAR_RE = /\{\{\s*([\w.$-]+)\s*\}\}/g

/** What `renderAlertMessage` needs off a rule — a preview has no stored row. */
export type TemplateRule = Pick<AlertRuleRow, 'id' | 'name' | 'description' | 'labels' | 'condition'> & {
  severity?: AlertRuleRow['severity']
}
export type TemplateAlert = Pick<
  AlertRow,
  'id' | 'status' | 'severity' | 'value' | 'threshold' | 'triggeredAt' | 'resolvedAt'
>

/** The monitored service a metric condition points at, when it resolves. */
export interface TemplateService {
  id: string
  slug: string
  name: string
  env: string
  team: string | null
  status: string
}

const stringifyVar = (v: unknown): string => {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/**
 * Everything a channel template can reference. Kept in one place because the
 * UI lists the same variables — see the alert-rule editor's parameter palette.
 */
export function buildAlertScope(
  rule: TemplateRule,
  alert: TemplateAlert,
  kind: NotificationKind,
  service?: TemplateService | null,
): Record<string, unknown> {
  const condition = rule.condition as {
    operator?: string
    forDuration?: string
    evaluateEvery?: string
    query?: {
      kind?: string
      metric?: string
      agg?: string
      window?: string
      serviceId?: string
      // logs / traces conditions (PLAN_7 × alerts)
      q?: string
      field?: string
      check?: string
      service?: string
      operation?: string
    }
  }
  const query = condition.query ?? {}
  return {
    kind,
    verb: kind === 'resolve' ? 'resolved' : kind === 'escalate' ? 'escalated' : kind === 'warn' ? 'warning' : 'firing',
    severity: alert.severity,
    value: alert.value,
    threshold: alert.threshold,
    operator: condition.operator ?? '',
    // a warning has no alert instance to link to
    link: webLink(alert.id ? `/alerts?alert=${alert.id}` : '/alerts'),
    time: alert.status === 'resolved' ? (alert.resolvedAt ?? alert.triggeredAt) : alert.triggeredAt,
    rule: {
      id: rule.id,
      name: rule.name,
      description: rule.description,
      labels: rule.labels,
      for: condition.forDuration ?? '0s',
      every: condition.evaluateEvery ?? '',
    },
    condition: {
      kind: query.kind ?? '',
      operator: condition.operator ?? '',
      threshold: alert.threshold,
      for: condition.forDuration ?? '0s',
      every: condition.evaluateEvery ?? '',
      window: query.window ?? '',
      check: query.check ?? '',
    },
    // what a logs/traces rule was watching. Empty strings elsewhere, same rule as
    // `metric` below: an unresolved "{{telemetry.query}}" must never reach a channel
    telemetry: {
      query: query.q ?? '',
      field: query.field ?? '',
      check: query.check ?? '',
      service: query.service ?? '',
      operation: query.operation ?? '',
      window: query.window ?? '',
      link: webLink(query.kind === 'traces' ? '/traces' : '/logs'),
    },
    // empty strings on a non-metric rule rather than "{{metric.key}}" leaking through
    metric: {
      key: query.metric ?? '',
      agg: query.agg ?? '',
      window: query.window ?? '',
    },
    service: service
      ? { ...service, link: webLink(`/observe/${service.id}`) }
      : { id: '', slug: '', name: '', env: '', team: '', status: '', link: '' },
    alert: {
      id: alert.id,
      status: alert.status,
      severity: alert.severity,
      value: alert.value,
      threshold: alert.threshold,
      triggeredAt: alert.triggeredAt,
      resolvedAt: alert.resolvedAt,
    },
    labels: rule.labels,
  }
}

/** The template used when a channel does not override it. */
export function defaultTemplateFor(rule: Pick<TemplateRule, 'condition'>): string {
  const kind = (rule.condition as { query?: { kind?: string } }).query?.kind
  return kind === 'metric' ? DEFAULT_METRIC_TEMPLATE : DEFAULT_TEMPLATE
}

/** Same {{path}} syntax as workflow templates, alert-shaped scope. */
export function renderAlertMessage(
  template: string,
  rule: TemplateRule,
  alert: TemplateAlert,
  kind: NotificationKind,
  service?: TemplateService | null,
): string {
  const scope = buildAlertScope(rule, alert, kind, service)
  return template.replace(VAR_RE, (_m, path: string) => stringifyVar(lookupPath(scope, path)))
}

/** Service behind a metric condition — correlation metadata, never fatal. */
export async function serviceForRule(rule: Pick<TemplateRule, 'condition'>): Promise<TemplateService | null> {
  const query = (rule.condition as { query?: { kind?: string; serviceId?: string } }).query
  if (query?.kind !== 'metric' || !query.serviceId) return null
  const [row] = await db
    .select({
      id: monitoredServices.id,
      slug: monitoredServices.slug,
      name: monitoredServices.name,
      env: monitoredServices.env,
      team: monitoredServices.team,
      status: monitoredServices.computedStatus,
    })
    .from(monitoredServices)
    .where(eq(monitoredServices.id, query.serviceId))
    .limit(1)
    .catch(() => [])
  return row ?? null
}

/** Enqueue one delivery job per channel. Silenced alerts get zero notifications (§9.3). */
export async function enqueueAlertNotifications(
  rule: AlertRuleRow,
  alert: AlertRow,
  kind: NotificationKind,
  channels: AlertChannel[],
): Promise<void> {
  if (isSilenced(alert)) return
  const queue = getQueue('notifications')
  for (const channel of channels) {
    await queue.add('alert-notification', {
      meta: { workspaceId: rule.workspaceId, enqueuedAt: new Date().toISOString() },
      channelSourceId: channel.sourceId,
      alertId: alert.id,
      ruleId: rule.id,
      kind,
      template: channel.template ?? null,
      attempt: 1,
    })
  }
}

/**
 * O4 — the warning stage notifies through the rule's own channels. There is no alert to
 * silence or escalate, so the job carries the value and warning threshold itself.
 */
export async function enqueueWarnNotifications(rule: AlertRuleRow, value: number, threshold: number): Promise<void> {
  const queue = getQueue('notifications')
  for (const channel of (rule.channels ?? []) as AlertChannel[]) {
    await queue.add('alert-notification', {
      meta: { workspaceId: rule.workspaceId, enqueuedAt: new Date().toISOString() },
      channelSourceId: channel.sourceId,
      alertId: null,
      ruleId: rule.id,
      kind: 'warn',
      template: channel.template ?? null,
      attempt: 1,
      value,
      threshold,
    })
  }
}

/** What a delivery needs to know about the thing being announced — an alert, or a warning. */
type Deliverable = TemplateAlert & { ruleId: string }

const PD_SEVERITY: Record<string, 'critical' | 'warning' | 'info'> = { critical: 'critical', warning: 'warning', info: 'info' }

/**
 * Deliver through the connector's own sender, keyed by its type. Returns `skipped` when
 * the channel has nothing meaningful to do with this kind (a warning on PagerDuty).
 */
async function deliver(
  workspaceId: string,
  sourceId: string,
  message: string,
  alert: Deliverable,
  kind: NotificationKind,
  rule: AlertRuleRow,
  deliveryId: string,
): Promise<'sent' | 'skipped'> {
  const source = await loadSource(workspaceId, sourceId)
  // dispatchAction renders templates itself — pass the pre-rendered message
  // through a var-free action + empty context so it goes out verbatim
  const emptyTpl: TemplateContext = {
    run: { id: alert.id || rule.id, trigger: 'alert', startedAt: alert.triggeredAt },
    workflow: { id: alert.ruleId, name: '', slug: '' },
    rows: [],
    output: null,
    ctx: null,
    tasks: {},
  }
  const status = kind === 'warn' ? 'warning' : alert.status
  switch (source.type) {
    case 'telegram': {
      const action = { type: 'telegram' as const, sourceId, template: message }
      await dispatchAction(workspaceId, action, renderAction(action, emptyTpl), emptyTpl)
      return 'sent'
    }
    case 'bearer': {
      // webhook-style connector: POST the alert payload to the source's baseUrl.
      // Serialized here, not by the proxy, so the signed bytes are the sent bytes.
      const rawBody = JSON.stringify({
        alertId: alert.id || null,
        ruleId: alert.ruleId,
        kind,
        status,
        severity: alert.severity,
        value: alert.value,
        threshold: alert.threshold,
        message,
      })
      const secrets = await loadSourceSecrets(source.id)
      const res = await queryProxy.http.request(workspaceId, sourceId, {
        method: 'POST',
        path: '/',
        headers: {
          'Content-Type': 'application/json',
          ...webhookHeaders({ rawBody, event: `alert.${kind}`, deliveryId, secret: secrets.signingSecret }),
        },
        body: rawBody,
      })
      if (res.status >= 400) throw new Error(`webhook channel failed: HTTP ${res.status}`)
      return 'sent'
    }
    // O4 — slack, teams and whatsapp always had a sender in `senders.ts` (PLAN_10 Phase 3);
    // alert delivery was the one caller that still threw the plan-17 stub
    case 'email_smtp':
    case 'resend':
    case 'slack':
    case 'teams':
    case 'whatsapp': {
      const secrets = await loadSourceSecrets(source.id)
      await sendNotification(source.type, source.config as Record<string, string>, secrets, {
        subject: `[${alert.severity}] ${rule.name} ${status}`,
        text: message,
      })
      return 'sent'
    }
    case 'pagerduty': {
      // PagerDuty pages people. A warning is the stage BEFORE anyone should be woken, so it
      // is not sent — and it is recorded as skipped, not as a delivery that happened.
      if (kind === 'warn' || !alert.id) return 'skipped'
      const secrets = await loadSourceSecrets(source.id)
      await sendPagerDutyEvent(secrets, {
        // escalate re-triggers the same dedup_key: PagerDuty updates, it never duplicates
        action: kind === 'resolve' ? 'resolve' : 'trigger',
        dedupKey: alert.id,
        summary: message.split('\n')[0] || `${rule.name} ${status}`,
        severity: PD_SEVERITY[alert.severity] ?? 'warning',
        source: `ibrahim · ${rule.name}`,
        link: webLink(`/alerts?alert=${alert.id}`),
        details: { ruleId: rule.id, alertId: alert.id, value: alert.value, threshold: alert.threshold, message },
      })
      return 'sent'
    }
    default:
      throw new Error(`source type "${source.type}" cannot deliver alert notifications`)
  }
}

export async function processAlertNotification(
  job: Pick<Job<QueuePayloads['notifications']>, 'data'>,
): Promise<void> {
  const { channelSourceId, alertId, ruleId, kind, template, attempt } = job.data
  const deliveryId = job.data.deliveryId ?? newId()
  try {
    const [rule] = await db.select().from(alertRules).where(eq(alertRules.id, ruleId)).limit(1)
    if (!rule) return // deleted since enqueue

    let subject: Deliverable
    if (kind === 'warn') {
      // O4 — nothing stored to load: the job carries what the evaluator measured
      subject = {
        id: '',
        ruleId: rule.id,
        status: 'active',
        severity: rule.severity,
        value: job.data.value ?? 0,
        threshold: job.data.threshold ?? 0,
        triggeredAt: job.data.meta.enqueuedAt,
        resolvedAt: null,
      }
    } else {
      const [alert] = alertId ? await db.select().from(alerts).where(eq(alerts.id, alertId)).limit(1) : []
      if (!alert) return // deleted since enqueue
      if (isSilenced(alert)) return // silenced between enqueue and delivery (§9.3)
      subject = alert
    }

    const service = await serviceForRule(rule)
    const message = renderAlertMessage(template ?? defaultTemplateFor(rule), rule, subject, kind, service)
    try {
      const outcome = await deliver(rule.workspaceId, channelSourceId, message, subject, kind, rule, deliveryId)
      if (outcome === 'skipped') {
        emitEvent({
          workspaceId: rule.workspaceId,
          kind: 'alert.notification.skipped',
          resourceType: 'alert_rule',
          resourceId: rule.id,
          payload: { channelSourceId, notificationKind: kind, alertId },
        })
        return
      }
      await recordAttempt(rule.workspaceId, rule.id, alertId, channelSourceId, kind, attempt, 'sent', null)
    } catch (err) {
      const errorMsg = (err as Error).message
      await recordAttempt(rule.workspaceId, rule.id, alertId, channelSourceId, kind, attempt, 'failed', errorMsg)
      if (attempt < MAX_NOTIFY_ATTEMPTS) {
        await getQueue('notifications').add(
          'alert-notification',
          { ...job.data, deliveryId, attempt: attempt + 1 },
          { delay: BACKOFF_BASE_MS * 2 ** (attempt - 1) },
        )
      }
    }
  } catch (err) {
    // NFR 7.3 backstop — a notification must never crash the worker
    log.error({ err: (err as Error).message, alertId, ruleId, channelSourceId }, 'notification pipeline escaped')
  }
}

async function recordAttempt(
  workspaceId: string,
  ruleId: string,
  alertId: string | null,
  channelSourceId: string,
  kind: NotificationKind,
  attempt: number,
  status: 'sent' | 'failed',
  error: string | null,
): Promise<void> {
  await db.insert(alertNotifications).values({ alertId, ruleId, channelSourceId, kind, status, error, attempt })
  emitEvent({
    workspaceId,
    kind: `alert.notification.${status}`,
    resourceType: alertId ? 'alert' : 'alert_rule',
    resourceId: alertId ?? ruleId,
    payload: { channelSourceId, notificationKind: kind, attempt, error: error ?? undefined },
  })
}
