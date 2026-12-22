import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { applications } from '../../db/schema/applications.js'
import { deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { supportCases } from '../../db/schema/support.js'
import { workflowRuns, workflows } from '../../db/schema/workflows.js'
import { OPEN_STATUSES } from '../support/schemas.js'

/**
 * The calendar is a READ over four modules that already own their rows —
 * deployments, support cases, alert instances and workflow runs — placed on one
 * time axis.
 * There is no calendar table: an entry IS the row it points at, so it can
 * never drift from it, and nothing here writes.
 *
 * Five entry kinds, because a case contributes two different moments:
 *   - `deployment`  startedAt (else createdAt) → finishedAt; still running ⇒ end null
 *   - `case`        the moment it was opened
 *   - `case_due`    the SLA resolution deadline of a case still open — the only
 *                   entries that sit in the FUTURE, which is what makes a calendar
 *                   worth opening rather than a feed
 *   - `alert`       triggeredAt → resolvedAt; still firing ⇒ end null
 *   - `workflow_run` startedAt (else createdAt) → finishedAt; still queued or running ⇒
 *                   end null. A subworkflow's own run is left out: it is a step of
 *                   its parent, which is already on the axis.
 *
 * Each kind is capped and says so (`truncated`), because a week drawn from the
 * first N rows with nothing saying "there are more" reads as a quiet week.
 */

export const CALENDAR_KINDS = ['deployment', 'case', 'case_due', 'alert', 'workflow_run'] as const
export type CalendarKind = (typeof CALENDAR_KINDS)[number]

/** Rows read per kind per window. A month of a busy workspace fits; past it we say so. */
export const CALENDAR_KIND_LIMIT = 500

export interface CalendarEntry {
  /** `<kind>:<row id>` — unique across kinds, since one case yields two entries */
  id: string
  kind: CalendarKind
  /** id of the row the entry is (deployment · case · alert) */
  refId: string
  title: string
  start: string
  /** null while it is still happening (a running deployment, a firing alert) and for point entries */
  end: string | null
  /** the source row's own status word, unchanged */
  status: string
  /** the member this entry belongs to, for "mine" filtering: deployer · assignee · acknowledger */
  ownerId: string | null
  meta: Record<string, string | number | boolean | null>
}

export interface CalendarKindSummary {
  /** false when the caller's token was not granted the kind's read scope — the kind is omitted, not empty */
  allowed: boolean
  count: number
  truncated: boolean
}

export interface CalendarResponse {
  from: string
  to: string
  entries: CalendarEntry[]
  kinds: Record<CalendarKind, CalendarKindSummary>
}

interface Window {
  workspaceId: string
  from: string
  to: string
}

const capped = <T>(rows: T[]): { rows: T[]; truncated: boolean } =>
  rows.length > CALENDAR_KIND_LIMIT
    ? { rows: rows.slice(0, CALENDAR_KIND_LIMIT), truncated: true }
    : { rows, truncated: false }

async function deploymentEntries(w: Window): Promise<{ entries: CalendarEntry[]; truncated: boolean }> {
  // created_at is the indexed column; a deployment starts within seconds of being created
  const found = await db
    .select({
      d: deployments,
      serviceName: servicesDeploy.name,
      applicationId: applications.id,
      applicationName: applications.name,
    })
    .from(deployments)
    .leftJoin(servicesDeploy, eq(servicesDeploy.id, deployments.serviceId))
    .leftJoin(
      applications,
      and(eq(applications.serviceId, deployments.serviceId), eq(applications.workspaceId, deployments.workspaceId)),
    )
    .where(
      and(
        eq(deployments.workspaceId, w.workspaceId),
        gte(deployments.createdAt, w.from),
        lt(deployments.createdAt, w.to),
      ),
    )
    .orderBy(desc(deployments.createdAt))
    .limit(CALENDAR_KIND_LIMIT + 1)
  const { rows, truncated } = capped(found)
  const entries = rows.map(({ d, serviceName, applicationId, applicationName }): CalendarEntry => {
    const trigger = (d.triggeredBy ?? {}) as { kind?: string; userId?: string }
    return {
      id: `deployment:${d.id}`,
      kind: 'deployment',
      refId: d.id,
      title: `${applicationName ?? serviceName ?? 'service'} ${d.version}`,
      start: d.startedAt ?? d.createdAt,
      end: d.finishedAt,
      status: d.status,
      ownerId: d.createdBy ?? trigger.userId ?? null,
      meta: {
        environment: d.environment,
        version: d.version,
        commitSha: d.commitSha || null,
        strategy: d.strategy,
        trigger: trigger.kind ?? null,
        serviceId: d.serviceId,
        serviceName: serviceName ?? null,
        applicationId: applicationId ?? null,
        applicationName: applicationName ?? null,
        error: d.error,
      },
    }
  })
  return { entries, truncated }
}

const caseMeta = (c: typeof supportCases.$inferSelect): CalendarEntry['meta'] => ({
  number: c.number,
  type: c.type,
  priority: c.priority,
  severity: c.severity,
  channel: c.channel,
  applicationId: c.applicationId,
  resolutionDueAt: c.resolutionDueAt,
  resolvedAt: c.resolvedAt,
  breached: c.resolutionBreachedAt != null,
})

async function caseEntries(w: Window): Promise<{ entries: CalendarEntry[]; truncated: boolean }> {
  const found = await db
    .select()
    .from(supportCases)
    .where(
      and(
        eq(supportCases.workspaceId, w.workspaceId),
        gte(supportCases.createdAt, w.from),
        lt(supportCases.createdAt, w.to),
      ),
    )
    .orderBy(desc(supportCases.createdAt))
    .limit(CALENDAR_KIND_LIMIT + 1)
  const { rows, truncated } = capped(found)
  return {
    truncated,
    entries: rows.map((c) => ({
      id: `case:${c.id}`,
      kind: 'case',
      refId: c.id,
      title: c.title,
      start: c.createdAt,
      end: null,
      status: c.status,
      ownerId: c.assigneeId,
      meta: caseMeta(c),
    })),
  }
}

async function caseDueEntries(w: Window): Promise<{ entries: CalendarEntry[]; truncated: boolean }> {
  // a deadline only means something while the case can still miss it
  const found = await db
    .select()
    .from(supportCases)
    .where(
      and(
        eq(supportCases.workspaceId, w.workspaceId),
        inArray(supportCases.status, OPEN_STATUSES as string[]),
        isNotNull(supportCases.resolutionDueAt),
        gte(supportCases.resolutionDueAt, w.from),
        lt(supportCases.resolutionDueAt, w.to),
      ),
    )
    .orderBy(supportCases.resolutionDueAt)
    .limit(CALENDAR_KIND_LIMIT + 1)
  const { rows, truncated } = capped(found)
  return {
    truncated,
    entries: rows.map((c) => ({
      id: `case_due:${c.id}`,
      kind: 'case_due',
      refId: c.id,
      title: c.title,
      start: c.resolutionDueAt!,
      end: null,
      status: c.status,
      ownerId: c.assigneeId,
      meta: caseMeta(c),
    })),
  }
}

async function alertEntries(w: Window): Promise<{ entries: CalendarEntry[]; truncated: boolean }> {
  // overlap, not "triggered inside": an alert firing since last week is part of this week
  const found = await db
    .select({ a: alerts, ruleName: alertRules.name })
    .from(alerts)
    .leftJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(
      and(
        eq(alerts.workspaceId, w.workspaceId),
        lt(alerts.triggeredAt, w.to),
        or(isNull(alerts.resolvedAt), gte(alerts.resolvedAt, w.from)),
      ),
    )
    .orderBy(desc(alerts.triggeredAt))
    .limit(CALENDAR_KIND_LIMIT + 1)
  const { rows, truncated } = capped(found)
  return {
    truncated,
    entries: rows.map(({ a, ruleName }) => ({
      id: `alert:${a.id}`,
      kind: 'alert',
      refId: a.id,
      title: ruleName ?? 'Alert',
      start: a.triggeredAt,
      end: a.resolvedAt,
      status: a.status,
      ownerId: a.acknowledgedBy,
      meta: {
        ruleId: a.ruleId,
        severity: a.severity,
        value: a.value,
        threshold: a.threshold,
        acknowledgedAt: a.acknowledgedAt,
        silencedUntil: a.silencedUntil,
      },
    })),
  }
}

async function workflowRunEntries(w: Window): Promise<{ entries: CalendarEntry[]; truncated: boolean }> {
  // created_at is the indexed column, the same choice as deployments: a run starts when a worker takes it
  const found = await db
    .select({ r: workflowRuns, workflowName: workflows.name })
    .from(workflowRuns)
    .leftJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(
      and(
        eq(workflowRuns.workspaceId, w.workspaceId),
        isNull(workflowRuns.parentRunId),
        gte(workflowRuns.createdAt, w.from),
        lt(workflowRuns.createdAt, w.to),
      ),
    )
    .orderBy(desc(workflowRuns.createdAt))
    .limit(CALENDAR_KIND_LIMIT + 1)
  const { rows, truncated } = capped(found)
  return {
    truncated,
    entries: rows.map(({ r, workflowName }) => ({
      id: `workflow_run:${r.id}`,
      kind: 'workflow_run',
      refId: r.id,
      title: workflowName ?? 'Workflow run',
      start: r.startedAt ?? r.createdAt,
      end: r.finishedAt,
      status: r.status,
      // a run has no person on it: schedules and webhooks start most of them
      ownerId: null,
      meta: {
        workflowId: r.workflowId,
        trigger: r.trigger,
        durationMs: r.durationMs,
        backfill: r.backfillId != null,
        slaBreached: r.slaBreached,
        error: r.error,
      },
    })),
  }
}

const LOADERS: Record<CalendarKind, (w: Window) => Promise<{ entries: CalendarEntry[]; truncated: boolean }>> = {
  deployment: deploymentEntries,
  case: caseEntries,
  case_due: caseDueEntries,
  alert: alertEntries,
  workflow_run: workflowRunEntries,
}

export async function loadCalendar(
  w: Window,
  kinds: CalendarKind[],
  allowed: (kind: CalendarKind) => boolean,
): Promise<CalendarResponse> {
  const summary = {} as Record<CalendarKind, CalendarKindSummary>
  const results = await Promise.all(
    CALENDAR_KINDS.map(async (kind) => {
      const ok = allowed(kind)
      if (!ok || !kinds.includes(kind)) {
        summary[kind] = { allowed: ok, count: 0, truncated: false }
        return []
      }
      const { entries, truncated } = await LOADERS[kind](w)
      summary[kind] = { allowed: true, count: entries.length, truncated }
      return entries
    }),
  )
  const entries = results.flat().sort((a, b) => a.start.localeCompare(b.start))
  return { from: w.from, to: w.to, entries, kinds: summary }
}
