import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { OPEN_STATUSES } from '../support/schemas.js'
import { loadCase, recordCaseEvent } from '../support/service.js'
import { para, t, type NeutralDoc } from './neutral-doc.js'
import { JOB_OPTS, PUSH_PRIORITY } from './outbound.js'
import { TrackerError } from './provider.js'
import { loadTracker } from './registry.js'
import { createRecord, TRACKER_TARGET_TYPE } from './service.js'

/**
 * TRACKER_SYNC.md §6.3 — alerts → incident → tracker.
 *
 * The record belongs to the INCIDENT, never to the alert:
 *   - the incident opens          → one record per configured tracker
 *   - the rule fires again        → one comment "fired again ×n", at most one per
 *                                   record per 15 minutes; the rest fold into the next count
 *   - the alert resolves          → a comment only. It does not end the incident, and
 *                                   it does not move the record: a person decides that
 *   - a closed incident re-fires  → a new case, so a new record
 *
 * The evaluator only enqueues. Everything here runs on the worker, so a slow or
 * rate-limited tracker can never hold an evaluation.
 */

const log = pino({ name: 'tracker-incident', level: config.LOG_LEVEL })

type IncidentJob = Extract<QueuePayloads['tracker-sync'], { kind: 'incident' }>

export const REFIRE_THROTTLE_S = 15 * 60
const OWN_COMMENT_TTL_S = 7 * 24 * 3600
const ACTOR = { id: null, name: 'Alerting' }

/** A rule's `incidentTrackers`, checked when the rule is written — never discovered at 3am. */
export async function validateIncidentTrackers(
  workspaceId: string,
  trackers: Array<{ connectorId: string; target?: Record<string, unknown> }>,
): Promise<void> {
  for (const entry of trackers) {
    const tr = await loadTracker(workspaceId, entry.connectorId)
    const target = entry.target ?? tr.provider.defaultTarget(tr.conn)
    if (!target) {
      throw errors.badRequest(
        'tracker_target_required',
        `"${tr.row.name}" has no default target — set one on the connector so an incident knows where its ${tr.provider.label} record goes`,
      )
    }
    const parsed = tr.provider.targetSchema.safeParse(target)
    if (!parsed.success) {
      throw errors.badRequest('tracker_target_invalid', `"${tr.row.name}": ${parsed.error.issues.map((i) => i.message).join('; ')}`)
    }
  }
}

/** Best-effort, like every fan-out beside it in the evaluator: it must never stop an alert. */
export async function enqueueIncidentTrackers(
  workspaceId: string,
  caseId: string,
  input: Pick<IncidentJob, 'event' | 'ruleName' | 'value' | 'threshold' | 'note' | 'trackers'>,
): Promise<void> {
  try {
    if (input.event === 'opened' && input.trackers.length === 0) return
    if (input.event !== 'opened') {
      // a re-fire or a resolve only matters where the incident has a record
      const [linked] = await db
        .select({ id: supportCaseLinks.id })
        .from(supportCaseLinks)
        .where(and(eq(supportCaseLinks.caseId, caseId), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE)))
        .limit(1)
      if (!linked) return
    }
    await getQueue('tracker-sync').add(
      'incident',
      { meta: { workspaceId, enqueuedAt: new Date().toISOString() }, kind: 'incident', caseId, ...input },
      { ...JOB_OPTS, priority: PUSH_PRIORITY },
    )
  } catch (err) {
    log.warn({ err: (err as Error).message, caseId, event: input.event }, 'incident tracker job could not be enqueued')
  }
}

const ownCommentKey = (connectorId: string, commentId: string) => `tracker:own:${connectorId}:${commentId}`

/**
 * A comment the engine wrote that is not a pushed note (a re-fire line, a workflow
 * comment). Remembered so it is never pulled back as an "internal note" — the
 * identity half of the echo guard for comments that have no note behind them.
 */
export const rememberOwnComment = (redis: Redis, connectorId: string, commentId: string) =>
  redis.set(ownCommentKey(connectorId, commentId), '1', 'EX', OWN_COMMENT_TTL_S)
export const isOwnComment = async (redis: Redis, connectorId: string, commentId: string) =>
  (await redis.exists(ownCommentKey(connectorId, commentId))) === 1

const transient = (err: unknown) => err instanceof TrackerError && (err.statusCode === 429 || err.statusCode === 502)
const line = (...parts: Parameters<typeof para>): NeutralDoc => ({ blocks: [para(...parts)] })

async function commentOnLinks(redis: Redis, workspaceId: string, caseId: string, build: (linkId: string) => Promise<NeutralDoc | null>): Promise<number> {
  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, caseId), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE)))
  let sent = 0
  for (const link of links) {
    const d = (link.data ?? {}) as Record<string, any>
    if (d.deleted === true || !d.connectorId || !d.remoteId) continue
    const doc = await build(link.id)
    if (!doc) continue
    try {
      const tr = await loadTracker(workspaceId, d.connectorId)
      const { commentId } = await tr.provider.addComment(tr.conn, d.remoteId, doc)
      await rememberOwnComment(redis, tr.row.id, commentId)
      sent++
    } catch (err) {
      if (transient(err) || !(err instanceof TrackerError)) throw err
      log.warn({ err: err.message, caseId, linkId: link.id }, 'incident comment not posted')
    }
  }
  return sent
}

export async function processIncident(redis: Redis, job: IncidentJob): Promise<Record<string, number>> {
  const workspaceId = job.meta.workspaceId
  const kase = await loadCase(workspaceId, job.caseId)

  if (job.event === 'opened') {
    let created = 0
    for (const entry of job.trackers) {
      try {
        // the same idempotent create a person's click runs: a retried job finds the record it made
        await createRecord(redis, { workspaceId, caseId: job.caseId, connectorId: entry.connectorId, target: entry.target, actor: ACTOR })
        created++
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode
        if (transient(err) || status === 409 || status === undefined || status >= 500) throw err
        // a refusal a person has to fix (a missing field, a removed connector) is said on the incident
        await recordCaseEvent({
          workspaceId,
          caseId: job.caseId,
          type: 'tracker.push_failed',
          actorName: ACTOR.name,
          message: `Could not open a tracker record for this incident: ${(err as Error).message}`,
          data: { connectorId: entry.connectorId },
        })
      }
    }
    return { created }
  }

  // comments are only for an incident somebody is still working
  if (!(OPEN_STATUSES as string[]).includes(kase.status)) return { commented: 0 }

  if (job.event === 'resolved') {
    const commented = await commentOnLinks(redis, workspaceId, job.caseId, async () =>
      line(t(`Alert "${job.ruleName}" resolved`, { bold: true }), t(`${job.note ? ` — ${job.note}` : ''}. The incident stays open until somebody resolves it in Ibrahim.`)),
    )
    return { commented }
  }

  // refired — counted always, said at most once per record per window
  const commented = await commentOnLinks(redis, workspaceId, job.caseId, async (linkId) => {
    const countKey = `tracker:refire:count:${linkId}`
    await redis.incr(countKey)
    await redis.expire(countKey, 24 * 3600)
    if (!(await redis.set(`tracker:refire:gate:${linkId}`, '1', 'EX', REFIRE_THROTTLE_S, 'NX'))) return null
    const n = Number(await redis.getdel(countKey)) || 1
    return line(t(`Alert "${job.ruleName}" fired again${n > 1 ? ` ×${n}` : ''}`, { bold: true }), t(` — value ${job.value}, threshold ${job.threshold}.`))
  })
  return { commented }
}
