import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { loadSource } from '../data-sources/service.js'
import { validateIncidentTrackers } from '../trackers/incident.js'
import { SQL_SOURCE_TYPES } from '../data-sources/registry.js'
import { loadService } from '../observe/service.js'
import { loadSlo } from '../slos/service.js'
import { syncAlertSchedule } from './scheduling.js'
import type { AlertRuleRow } from './service.js'
import { OWN_STORE_QUERY_KINDS } from './schemas.js'
import type { AlertChannel, AlertCondition, AlertEscalation, CreateAlertRuleInput } from './schemas.js'
import { loadProject } from '../pipelines/service.js'

/**
 * Alert-rule creation, lifted out of the route so it has exactly one
 * implementation (PLAN_9 N6).
 *
 * The assistant can propose a rule, but an approved proposal executes *this*
 * function with the approver's identity — which means the reference checks and
 * the role gate below run for it exactly as they run for the UI. There is no
 * second, looser path into `alert_rules`.
 */

export interface ActorContext {
  workspaceId: string
  userId: string
  ip?: string
}

/** A rule that names a source it may not use, or a metric nothing emits, never fires. */
export async function validateRefs(
  workspaceId: string,
  condition: AlertCondition,
  channels: AlertChannel[],
  escalation: AlertEscalation | null,
  /** the rule being edited, so a composite cannot be made to include itself */
  ruleId: string | null = null,
): Promise<void> {
  await validateComposite(workspaceId, condition, ruleId)
  // TRACKER_SYNC §6.3 — each must be a tracker connector here, with somewhere to put the record
  if (condition.incidentTrackers?.length) await validateIncidentTrackers(workspaceId, condition.incidentTrackers)
  const wanted: Record<string, string[]> = {
    es: ['elasticsearch'],
    sql: SQL_SOURCE_TYPES,
    http: ['bearer'],
  }
  if (condition.query.kind === 'metric') {
    // no data source — the metric store is ours; the service must exist in this
    // workspace and actually map the metric being alerted on
    const service = await loadService(workspaceId, condition.query.serviceId)
    const mapping = ((service.scrape as { mapping?: Record<string, unknown> }).mapping ?? {}) as Record<string, unknown>
    if (!(condition.query.metric in mapping)) {
      throw errors.badRequest(
        'unknown_metric',
        `service "${service.name}" does not map a metric named "${condition.query.metric}"`,
      )
    }
  } else if (condition.query.kind === 'ci' && condition.query.projectId) {
    // a pipeline in another workspace is indistinguishable from one that does not exist
    await loadProject(workspaceId, condition.query.projectId)
  } else if (condition.query.kind === 'slo') {
    // an SLO in another workspace is indistinguishable from one that does not exist
    await loadSlo(workspaceId, condition.query.sloId)
  } else if (!(OWN_STORE_QUERY_KINDS as readonly string[]).includes(condition.query.kind)) {
    if (!condition.sourceId) {
      throw errors.badRequest('missing_source', `a ${condition.query.kind} condition requires sourceId`)
    }
    const source = await loadSource(workspaceId, condition.sourceId)
    const allowed = wanted[condition.query.kind] ?? []
    if (!allowed.includes(source.type)) {
      throw errors.badRequest('wrong_source_type', `${condition.query.kind} condition requires a ${allowed.join(' or ')} source`)
    }
  }
  // O4 — teams, whatsapp and pagerduty join: each has a real sender now
  const CHANNEL_TYPES = ['telegram', 'slack', 'teams', 'whatsapp', 'email_smtp', 'resend', 'bearer', 'pagerduty']
  for (const channel of [...channels, ...(escalation?.channels ?? [])]) {
    const row = await loadSource(workspaceId, channel.sourceId)
    if (!CHANNEL_TYPES.includes(row.type)) {
      throw errors.badRequest('wrong_source_type', `channel source must be one of: ${CHANNEL_TYPES.join(', ')}`)
    }
  }
}

/**
 * O4 — a composite names rules in THIS workspace and never reaches itself. Checked with the
 * candidate condition standing in for the stored one, so an edit that would close a loop
 * (A includes B, B is edited to include A) is refused at the edit, not discovered by an
 * evaluator that can only say "never fires".
 */
async function validateComposite(workspaceId: string, condition: AlertCondition, ruleId: string | null): Promise<void> {
  if (condition.query.kind !== 'composite') return
  const self = ruleId ?? '(this rule)'
  if (ruleId && condition.query.ruleIds.includes(ruleId)) {
    throw errors.badRequest('composite_cycle', 'a composite rule cannot include itself')
  }
  const rows = await db
    .select({ id: alertRules.id, condition: alertRules.condition })
    .from(alertRules)
    .where(eq(alertRules.workspaceId, workspaceId))
  const graph = new Map<string, string[]>()
  for (const row of rows) {
    const query = (row.condition as AlertCondition).query
    graph.set(row.id, query.kind === 'composite' ? query.ruleIds : [])
  }
  for (const id of condition.query.ruleIds) {
    // a rule in another workspace is indistinguishable from one that does not exist
    if (!graph.has(id)) throw errors.badRequest('unknown_rule', `alert rule ${id} does not exist in this workspace`)
  }
  graph.set(self, condition.query.ruleIds)

  const visiting = new Set<string>()
  const done = new Set<string>()
  const reaches = (id: string): boolean => {
    if (id === self && visiting.size > 0) return true
    if (done.has(id) || visiting.has(id)) return false
    visiting.add(id)
    const hit = (graph.get(id) ?? []).some(reaches)
    visiting.delete(id)
    done.add(id)
    return hit
  }
  if (reaches(self)) throw errors.badRequest('composite_cycle', 'these rules would include each other, so none could ever be decided')
}

export async function createAlertRule(ctx: ActorContext, input: CreateAlertRuleInput): Promise<AlertRuleRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  await validateRefs(ctx.workspaceId, input.condition, input.channels, input.escalation)
  const [row] = await db
    .insert(alertRules)
    .values({
      workspaceId: ctx.workspaceId,
      name: input.name,
      description: input.description,
      severity: input.severity,
      enabled: input.enabled,
      condition: input.condition,
      channels: input.channels,
      escalation: input.escalation,
      labels: input.labels,
      autoResolve: input.autoResolve,
      createdBy: ctx.userId,
    })
    .returning()
  if (!row) throw errors.internal('alert rule insert failed')
  await syncAlertSchedule(row).catch(() => {}) // best-effort; reconcile repairs
  // the module's own audit row lives here, not in the route, so an assistant-approved
  // creation leaves the same trail a hand-made one does (PLAN_9 N6 acceptance)
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'alert_rule.create',
    resourceType: 'alert_rule',
    resourceId: row.id,
    metadata: { name: row.name, severity: row.severity },
    ip: ctx.ip,
  })
  return row
}
