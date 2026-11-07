import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { supportCaseLinks, supportCases } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { OPEN_STATUSES } from '../support/schemas.js'
import { defaultSlaPolicy, nextCaseNumber, recordCaseEvent, slaDueTimes } from '../support/service.js'
import { caseEventPayload, fireSupportWorkflows } from '../support/workflow-triggers.js'
import { createRecord, type Actor } from '../trackers/service.js'
import { formatMs, type JobHealthRow } from './analysis.js'

/**
 * docs/CI.md — a CI issue is a SUPPORT CASE, the way an incident is (D10).
 *
 * The case already has an owner, a timeline, tasks, SLA, workflows, AI
 * investigation and — the reason for this file — the tracker flow: Jira,
 * Notion and ClickUp all take a case. So "send flaky job X to Jira" is "open a
 * case for job X, then the shipped send-case-to-tracker", and the tracker
 * module never learns what a pipeline is.
 *
 * One OPEN case per (pipeline, job): asking again returns the open one. A
 * resolved or closed case is finished — the next ask opens a fresh one.
 */

export interface CiCaseRef {
  id: string
  number: number
  status: string
}

const keyOf = (projectId: string, jobId: string) => `${projectId}\u0000${jobId}`

/** open CI cases by (project, job), for the jobs table */
export async function openCiCases(workspaceId: string, projectIds: string[]): Promise<Map<string, CiCaseRef>> {
  const out = new Map<string, CiCaseRef>()
  if (projectIds.length === 0) return out
  const rows = await db
    .select({ id: supportCases.id, number: supportCases.number, status: supportCases.status, metadata: supportCases.metadata })
    .from(supportCases)
    .where(
      and(
        eq(supportCases.workspaceId, workspaceId),
        inArray(supportCases.status, OPEN_STATUSES),
        sql`${supportCases.metadata}->>'source' = 'ci'`,
        inArray(sql<string>`${supportCases.metadata}->'ci'->>'projectId'`, projectIds),
      ),
    )
  for (const r of rows) {
    const ci = (r.metadata as { ci?: { projectId?: string; jobId?: string } }).ci
    if (ci?.projectId && ci.jobId) out.set(keyOf(ci.projectId, ci.jobId), { id: r.id, number: r.number, status: r.status })
  }
  return out
}

export interface OpenJobCaseInput {
  workspaceId: string
  projectId: string
  projectName: string
  applicationId: string | null
  /** the job's health over the window the person was looking at; null when it did not run there */
  health: JobHealthRow | null
  jobId: string
  windowDays: number
  note: string
  actor: Actor
  /** also create a tracker record for the case */
  tracker: { connectorId: string; target?: unknown } | null
}

const VERDICT: Record<string, string> = {
  broken: 'is broken',
  flaky: 'is flaky',
  degraded: 'is degraded',
  possible_flake: 'may be flaky',
  healthy: 'needs a look',
  insufficient: 'needs a look',
}

/** Pure — the case text, from the same verdict the jobs table shows. Exported for tests. */
export function jobCaseText(input: Pick<OpenJobCaseInput, 'projectName' | 'jobId' | 'health' | 'windowDays' | 'note'>) {
  const h = input.health
  const name = h?.jobName || input.jobId
  const title = `CI: ${name} ${VERDICT[h?.health ?? 'healthy']} (${input.projectName})`
  const facts: string[] = []
  if (h) {
    facts.push(`Health over the last ${input.windowDays} days: ${h.health.replace('_', ' ')}.`)
    facts.push(...h.reasons.map((r) => `- ${r}`))
    facts.push(
      `${h.executions} executions, ${h.failures} failed` +
        (h.failureRate !== null ? ` (${Math.round(h.failureRate * 100)}%)` : '') +
        (h.flakyEvents ? `, ${h.flakyEvents} flaky` : '') +
        (h.medianDurationMs !== null ? `, median ${formatMs(h.medianDurationMs)}` : '') +
        '.',
    )
    if (h.branches.length) facts.push(`Branches: ${h.branches.join(', ')}.`)
  } else {
    facts.push(`No finished execution of this job in the last ${input.windowDays} days.`)
  }
  const description = [input.note.trim(), `Opened from CI health for job "${name}" in pipeline "${input.projectName}".`, '', ...facts]
    .filter((l, i) => l !== '' || i > 0)
    .join('\n')
  const priority = h?.health === 'broken' ? ('P2' as const) : ('P3' as const)
  const severity = h?.health === 'broken' ? ('high' as const) : ('medium' as const)
  return { title: title.slice(0, 300), description, priority, severity }
}

export async function openJobCase(
  redis: Redis,
  input: OpenJobCaseInput,
): Promise<{ case: CiCaseRef; created: boolean; tracker: { link: unknown; reused: boolean } | null; trackerError: string | null }> {
  const existing = (await openCiCases(input.workspaceId, [input.projectId])).get(keyOf(input.projectId, input.jobId))
  let ref: CiCaseRef
  let created = false
  if (existing) {
    ref = existing
  } else {
    const text = jobCaseText(input)
    const policy = await defaultSlaPolicy(input.workspaceId)
    const number = await nextCaseNumber(input.workspaceId)
    const [row] = await db
      .insert(supportCases)
      .values({
        workspaceId: input.workspaceId,
        number,
        title: text.title,
        description: text.description,
        type: 'bug',
        status: 'new',
        priority: text.priority,
        severity: text.severity,
        channel: 'manual',
        slaPolicyId: policy?.id ?? null,
        ...slaDueTimes(policy, text.priority, new Date().toISOString()),
        metadata: {
          source: 'ci',
          ci: { projectId: input.projectId, jobId: input.jobId, health: input.health?.health ?? null, lastRunId: input.health?.lastRunId ?? null },
        },
        createdBy: input.actor.id,
      })
      .returning()
    if (!row) throw errors.internal('ci case insert failed')
    await recordCaseEvent({
      workspaceId: input.workspaceId,
      caseId: row.id,
      type: 'case.created',
      actorId: input.actor.id,
      actorName: input.actor.name,
      message: `Opened from CI health for job "${input.jobId}"`,
      data: { priority: row.priority, type: row.type, status: row.status },
    })
    if (input.applicationId) {
      await db
        .insert(supportCaseLinks)
        .values({
          workspaceId: input.workspaceId,
          caseId: row.id,
          kind: 'related',
          targetType: 'application',
          targetId: input.applicationId,
          note: `Pipeline job "${input.jobId}"`,
          data: { projectId: input.projectId, jobId: input.jobId },
          createdBy: input.actor.id,
        })
        .onConflictDoNothing()
    }
    await fireSupportWorkflows(redis, input.workspaceId, caseEventPayload('case.created', row))
    ref = { id: row.id, number: row.number, status: row.status }
    created = true
  }

  // The case stands on its own; a tracker refusal (no default target, a token
  // Jira rejects) is reported beside it rather than costing the case.
  let tracker: { link: unknown; reused: boolean } | null = null
  let trackerError: string | null = null
  if (input.tracker) {
    try {
      tracker = await createRecord(redis, {
        workspaceId: input.workspaceId,
        caseId: ref.id,
        connectorId: input.tracker.connectorId,
        target: input.tracker.target,
        actor: input.actor,
      })
    } catch (err) {
      trackerError = err instanceof Error ? err.message : String(err)
    }
  }
  return { case: ref, created, tracker, trackerError }
}
