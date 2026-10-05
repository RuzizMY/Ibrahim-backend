import { and, eq, inArray, like, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { supportCaseLinks, supportCaseMessages, supportCases } from '../../db/schema/support.js'
import type { QueuePayloads } from '../../queue/types.js'
import { OPEN_STATUSES, type CaseStatus } from '../support/schemas.js'
import { loadCase, recordCaseEvent, type CaseRow } from '../support/service.js'
import { caseEventPayload, fireSupportWorkflows } from '../support/workflow-triggers.js'
import { isOwnComment, processIncident } from './incident.js'
import { inboundCaseStatus, outboundRef, parseSync, type SyncSettings } from './mapping.js'
import { TRACKER_CONNECTOR_TYPES, TrackerError, type PushResult, type RemoteRecord, type TrackerEvent } from './provider.js'
import { buildNoteDoc } from './record-builder.js'
import { loadTracker, type LoadedTracker } from './registry.js'
import { snapshotOf, TRACKER_TARGET_TYPE, trackerTargetId, type LinkRow } from './service.js'

/**
 * TRACKER_SYNC.md §7 — the sync rules, once, for every provider.
 *
 * Three entry points, all running on the worker:
 *   - `handleEvents`  — inbound. Fed by the webhook door AND by reconcile, which
 *     fabricates the same thin events, so the two paths cannot drift.
 *   - `processPush`   — outbound. A case status, priority or internal note going
 *     to every record linked to the case.
 *   - `reconcileConnector` — what changed since the last sweep.
 *
 * The echo guard (§7.4) is two independent checks, either of which suppresses an
 * event: the ACTOR is our connector account, or the IDENTITY of the change is one
 * we made (a comment id we pushed; a status equal to the one we just pushed).
 * A third property makes reconcile echo-free without either: a successful push
 * refreshes the snapshot, so the pushed status is no longer a change.
 */

const log = pino({ name: 'tracker-sync', level: config.LOG_LEVEL })

const EVENT_DEDUP_S = 24 * 3600
const BOT_CACHE_S = 6 * 3600
/** a status equal to the one we pushed, arriving within this window, is our own echo */
export const ECHO_WINDOW_MS = 60_000
const COMMENT_MAX = 20_000
/** records whose comments reconcile sweeps per tick when a comment does not touch the record */
const COMMENT_SWEEP_LIMIT = 50
const FIRST_RECONCILE_LOOKBACK_MS = 24 * 3600_000
const RECONCILE_OVERLAP_MS = 120_000

const data = (row: LinkRow) => (row.data ?? {}) as Record<string, any>
const nameOf = (t: LoadedTracker, d: Record<string, any>) => `${t.provider.label} ${d.key ?? d.title ?? 'record'}`

/** the account our own writes are authored by — cached, because it is asked on every event */
export async function botActorId(redis: Redis, t: LoadedTracker): Promise<string | null> {
  const key = `tracker:bot:${t.row.id}`
  const cached = await redis.get(key)
  if (cached !== null) return cached || null
  try {
    const id = await t.provider.whoami(t.conn)
    await redis.set(key, id, 'EX', BOT_CACHE_S)
    return id || null
  } catch (err) {
    log.warn({ err: (err as Error).message, connectorId: t.row.id }, 'could not read the connector account')
    return null
  }
}

async function linksFor(workspaceId: string, connectorId: string, remoteId: string): Promise<LinkRow[]> {
  return db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE),
        eq(supportCaseLinks.targetId, trackerTargetId(connectorId, remoteId)),
        eq(supportCaseLinks.workspaceId, workspaceId),
      ),
    )
}

export const setLinkData = (id: string, next: Record<string, unknown>) => db.update(supportCaseLinks).set({ data: next }).where(eq(supportCaseLinks.id, id))

/** A fresh snapshot that keeps what the link remembers about itself. */
export function mergeSnapshot(t: LoadedTracker, row: LinkRow, rec: RemoteRecord, extra: Record<string, unknown> = {}) {
  const prev = data(row)
  const snap = snapshotOf(t, rec, prev.origin === 'created' ? 'created' : 'linked')
  return {
    ...snap,
    at: prev.at ?? snap.at,
    lastPushedStatusId: prev.lastPushedStatusId,
    lastPushedAt: prev.lastPushedAt,
    missing: false,
    lastError: null,
    ...extra,
  }
}

// ─── inbound ─────────────────────────────────────────────────────────────────

/** Move the case because a tracker said so. Never goes back out to a tracker (§7.4). */
async function applyCaseStatus(redis: Redis, kase: CaseRow, next: CaseStatus, via: string): Promise<void> {
  const patch: Record<string, unknown> = { status: next }
  // same stamp-once side effects as the case PATCH route
  if (next === 'resolved' && !kase.resolvedAt) patch.resolvedAt = new Date().toISOString()
  if (next === 'closed' && !kase.closedAt) patch.closedAt = new Date().toISOString()
  const [updated] = await db
    .update(supportCases)
    .set(patch)
    .where(and(eq(supportCases.id, kase.id), eq(supportCases.workspaceId, kase.workspaceId)))
    .returning()
  await recordCaseEvent({
    workspaceId: kase.workspaceId,
    caseId: kase.id,
    type: 'case.status_changed',
    actorName: 'tracker sync',
    message: `Status ${kase.status} → ${next} (${via})`,
    data: { from: kase.status, to: next, origin: 'remote' },
  })
  if (updated) {
    await fireSupportWorkflows(
      redis,
      kase.workspaceId,
      caseEventPayload('case.updated', updated, { changes: ['case.status_changed'], source: 'tracker' }),
    )
  }
}

async function onRecord(redis: Redis, t: LoadedTracker, settings: SyncSettings, links: LinkRow[], rec: RemoteRecord): Promise<void> {
  for (const link of links) {
    const prev = data(link)
    const statusChanged = !!rec.status && (prev.statusId ?? null) !== rec.status.id
    const ours =
      statusChanged &&
      prev.lastPushedStatusId === rec.status!.id &&
      Date.now() - Date.parse(prev.lastPushedAt ?? '') < ECHO_WINDOW_MS
    await setLinkData(link.id, mergeSnapshot(t, link, rec))
    if (!statusChanged || ours) continue

    // each case hears about it independently — one record can be linked to many
    await recordCaseEvent({
      workspaceId: link.workspaceId,
      caseId: link.caseId,
      type: 'tracker.status',
      actorName: t.provider.label,
      message: `${nameOf(t, { key: rec.key, title: rec.title })}: ${prev.status ?? 'unknown'} → ${rec.status!.name}`,
      data: { linkId: link.id, connectorId: t.row.id, remoteId: rec.remoteId, from: prev.status ?? null, to: rec.status!.name, category: rec.status!.category },
    })
    const kase = await loadCase(link.workspaceId, link.caseId)
    const next = inboundCaseStatus(settings, kase, rec.status!)
    if (next) await applyCaseStatus(redis, kase, next, `${nameOf(t, { key: rec.key, title: rec.title })} is ${rec.status!.name}`)
  }
}

async function onDeleted(t: LoadedTracker, links: LinkRow[]): Promise<void> {
  for (const link of links) {
    const prev = data(link)
    if (prev.deleted === true) continue
    await setLinkData(link.id, { ...prev, deleted: true, missing: true })
    await recordCaseEvent({
      workspaceId: link.workspaceId,
      caseId: link.caseId,
      type: 'tracker.deleted',
      actorName: t.provider.label,
      message: `${nameOf(t, prev)} was deleted in ${t.provider.label}, or the connector can no longer see it`,
      data: { linkId: link.id, connectorId: t.row.id, remoteId: prev.remoteId },
    })
  }
}

/** Was this comment written by us — is its id on a note we pushed? (identity half of the echo guard) */
async function isPushedComment(caseId: string, commentId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: supportCaseMessages.id })
    .from(supportCaseMessages)
    .where(
      and(
        eq(supportCaseMessages.caseId, caseId),
        sql`${supportCaseMessages.metadata} -> 'tracker' -> 'pushed' @> ${JSON.stringify([{ commentId }])}::jsonb`,
      ),
    )
    .limit(1)
  return !!hit
}

async function onComment(
  redis: Redis,
  t: LoadedTracker,
  settings: SyncSettings,
  bot: string | null,
  links: LinkRow[],
  remoteId: string,
  commentId: string,
): Promise<void> {
  if (!settings.pullComments) return
  const cm = await t.provider.comment(t.conn, remoteId, commentId)
  if (cm && bot && cm.authorId === bot) return
  // a re-fire line or a workflow comment: ours, with no note behind it
  if (cm && (await isOwnComment(redis, t.row.id, commentId))) return
  const externalId = `${t.row.id}:${commentId}`

  for (const link of links) {
    const [existing] = await db
      .select()
      .from(supportCaseMessages)
      .where(and(eq(supportCaseMessages.caseId, link.caseId), eq(supportCaseMessages.channel, 'tracker'), eq(supportCaseMessages.externalId, externalId)))
      .limit(1)
    const meta = ((existing?.metadata ?? {}) as Record<string, any>).tracker ?? {}

    if (!cm) {
      // a deleted remote comment keeps its text here and says so (§7.3)
      if (existing && meta.deleted !== true) {
        await db
          .update(supportCaseMessages)
          .set({ metadata: { ...(existing.metadata as object), tracker: { ...meta, deleted: true } } })
          .where(eq(supportCaseMessages.id, existing.id))
      }
      continue
    }
    if (await isPushedComment(link.caseId, commentId)) continue
    const body = cm.body.slice(0, COMMENT_MAX)
    if (existing) {
      if (existing.body !== body) {
        await db
          .update(supportCaseMessages)
          .set({ body, metadata: { ...(existing.metadata as object), tracker: { ...meta, edited: true, editedAt: cm.updatedAt } } })
          .where(eq(supportCaseMessages.id, existing.id))
      }
      continue
    }
    if (!body.trim()) continue
    const d = data(link)
    // Internal, always: a pulled comment is engineering talk and never reaches the
    // portal or a reply. `origin: 'remote'` is what keeps it from being pushed back.
    const [row] = await db
      .insert(supportCaseMessages)
      .values({
        workspaceId: link.workspaceId,
        caseId: link.caseId,
        direction: 'internal',
        authorType: 'bot',
        authorName: `${cm.authorName || 'Someone'} (${t.provider.label})`,
        body,
        channel: 'tracker',
        externalId,
        metadata: { tracker: { provider: t.kind, connectorId: t.row.id, remoteId, commentId, origin: 'remote', key: d.key ?? null, url: d.url ?? null } },
      })
      .returning()
    await recordCaseEvent({
      workspaceId: link.workspaceId,
      caseId: link.caseId,
      type: 'message.added',
      actorName: t.provider.label,
      message: `Comment from ${cm.authorName || 'someone'} on ${nameOf(t, d)}`,
      data: { direction: 'internal', messageId: row?.id, origin: 'remote', connectorId: t.row.id, remoteId },
    })
  }
}

/**
 * The one inbound handler. An event is only a HINT: the record or comment is
 * re-read through the provider before anything is written.
 */
export async function handleEvents(
  redis: Redis,
  workspaceId: string,
  connectorId: string,
  events: TrackerEvent[],
): Promise<{ handled: number; skipped: number }> {
  const t = await loadTracker(workspaceId, connectorId)
  const settings = parseSync(t.conn.config.sync)
  const bot = await botActorId(redis, t)
  let handled = 0
  let skipped = 0

  for (const ev of events) {
    const dedupKey = `tracker:evt:${connectorId}:${ev.eventId}`
    if (!(await redis.set(dedupKey, '1', 'EX', EVENT_DEDUP_S, 'NX'))) {
      skipped++
      continue
    }
    // actor half of the echo guard
    if (bot && ev.actorId && ev.actorId === bot) {
      skipped++
      continue
    }
    const links = await linksFor(workspaceId, connectorId, ev.remoteId)
    if (links.length === 0) {
      skipped++
      continue
    }
    try {
      if (ev.kind === 'comment.changed') {
        await onComment(redis, t, settings, bot, links, ev.remoteId, ev.commentId)
      } else {
        // `record.deleted` is re-read too: only the tracker saying "gone" makes it gone
        let rec: RemoteRecord | null = null
        try {
          rec = await t.provider.get(t.conn, ev.remoteId)
        } catch (err) {
          if (!(err instanceof TrackerError && err.statusCode === 404)) throw err
        }
        if (rec) await onRecord(redis, t, settings, links, rec)
        else await onDeleted(t, links)
      }
      handled++
    } catch (err) {
      // not handled → let a retry (or the next reconcile) see it again
      await redis.del(dedupKey)
      throw err
    }
  }
  return { handled, skipped }
}

// ─── outbound ────────────────────────────────────────────────────────────────

/** a tracker being slow or busy is retried by the job; anything else is the answer */
const transient = (err: unknown) => err instanceof TrackerError && (err.statusCode === 429 || err.statusCode === 502)

async function pushFailed(t: LoadedTracker, link: LinkRow, what: string, reason: string): Promise<void> {
  const prev = data(link)
  await setLinkData(link.id, { ...prev, lastError: { at: new Date().toISOString(), message: `${what}: ${reason}` } })
  await recordCaseEvent({
    workspaceId: link.workspaceId,
    caseId: link.caseId,
    type: 'tracker.push_failed',
    actorName: t.provider.label,
    message: `Could not update ${nameOf(t, prev)} — ${what}: ${reason}`,
    data: { linkId: link.id, connectorId: t.row.id, remoteId: prev.remoteId },
  })
}

async function attempt(fn: () => Promise<PushResult>): Promise<PushResult> {
  try {
    return await fn()
  } catch (err) {
    if (transient(err) || !(err instanceof TrackerError)) throw err
    return { ok: false, reason: err.message }
  }
}

type PushJob = Extract<QueuePayloads['tracker-sync'], { kind: 'push' }>

export async function processPush(job: Pick<PushJob, 'caseId' | 'change'> & { workspaceId: string }): Promise<{ pushed: number; failed: number }> {
  const { workspaceId, caseId, change } = job
  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, caseId), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE)))
  let pushed = 0
  let failed = 0

  for (const link of links) {
    const d = data(link)
    if (d.deleted === true || !d.connectorId || !d.remoteId) continue
    let t: LoadedTracker
    try {
      t = await loadTracker(workspaceId, d.connectorId)
    } catch {
      continue // connector removed: the link keeps its snapshot and nothing is sent
    }
    const settings = parseSync(t.conn.config.sync)

    if (change.type === 'note') {
      if (!settings.pushNotes) continue
      const [msg] = await db
        .select()
        .from(supportCaseMessages)
        .where(and(eq(supportCaseMessages.id, change.messageId), eq(supportCaseMessages.caseId, caseId)))
        .limit(1)
      const meta = ((msg?.metadata ?? {}) as Record<string, any>).tracker ?? {}
      // only an internal note written HERE goes out — never one that came from a tracker
      if (!msg || msg.direction !== 'internal' || msg.channel === 'tracker' || meta.origin === 'remote') continue
      const already = (meta.pushed ?? []) as Array<{ connectorId: string; remoteId: string }>
      if (already.some((p) => p.connectorId === t.row.id && p.remoteId === d.remoteId)) continue
      const kase = await loadCase(workspaceId, caseId)
      const doc = await buildNoteDoc(kase, { authorName: msg.authorName, body: msg.body })
      try {
        const { commentId } = await t.provider.addComment(t.conn, d.remoteId, doc)
        await db
          .update(supportCaseMessages)
          .set({
            metadata: sql`jsonb_set(coalesce(${supportCaseMessages.metadata}, '{}'::jsonb), '{tracker}', coalesce(${supportCaseMessages.metadata} -> 'tracker', '{}'::jsonb) || jsonb_build_object('pushed', coalesce(${supportCaseMessages.metadata} -> 'tracker' -> 'pushed', '[]'::jsonb) || ${JSON.stringify([{ connectorId: t.row.id, remoteId: d.remoteId, commentId }])}::jsonb))`,
          })
          .where(eq(supportCaseMessages.id, msg.id))
        pushed++
      } catch (err) {
        if (transient(err) || !(err instanceof TrackerError)) throw err
        await pushFailed(t, link, 'comment', err.message)
        failed++
      }
      continue
    }

    const what = change.type === 'status' ? `status "${change.status.replace(/_/g, ' ')}"` : `priority ${change.priority}`
    let res: PushResult
    if (change.type === 'status') {
      const ref = outboundRef(settings, change.status)
      if (!ref) continue // unmapped sends nothing (§7.2)
      res = await attempt(() => t.provider.setStatus(t.conn, d.remoteId, ref))
    } else {
      res = await attempt(() => t.provider.setPriority(t.conn, d.remoteId, change.priority as 'P1'))
    }
    if (!res.ok) {
      await pushFailed(t, link, what, res.reason)
      failed++
      continue
    }
    if (res.skipped) continue
    // Refresh the snapshot from what the tracker now says. This is also what makes
    // the status we just set "not a change" when it comes back through reconcile.
    try {
      const rec = await t.provider.get(t.conn, d.remoteId)
      const extra = change.type === 'status' ? { lastPushedStatusId: rec.status?.id ?? null, lastPushedAt: new Date().toISOString() } : {}
      await setLinkData(link.id, mergeSnapshot(t, link, rec, extra))
    } catch (err) {
      if (!(err instanceof TrackerError)) throw err
    }
    pushed++
  }
  return { pushed, failed }
}

// ─── reconcile ───────────────────────────────────────────────────────────────

/**
 * What changed on the records linked to OPEN cases since the last sweep, fed to
 * the same handler as the webhook. The only way in under `mode: 'poll'`, and the
 * net under `webhook` — no tracker guarantees delivery.
 *
 * A deletion is not something "changed since" can report; the webhook and the
 * card's Refresh are what notice one.
 */
export async function reconcileConnector(redis: Redis, workspaceId: string, connectorId: string): Promise<{ events: number; handled: number }> {
  const t = await loadTracker(workspaceId, connectorId)
  const settings = parseSync(t.conn.config.sync)
  const rows = await db
    .select({ data: supportCaseLinks.data })
    .from(supportCaseLinks)
    .innerJoin(supportCases, eq(supportCases.id, supportCaseLinks.caseId))
    .where(
      and(
        eq(supportCaseLinks.workspaceId, workspaceId),
        eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE),
        like(supportCaseLinks.targetId, `${connectorId}:%`),
        inArray(supportCases.status, OPEN_STATUSES),
      ),
    )
  const records = new Map<string, { remoteId: string; containerId: string }>()
  for (const r of rows) {
    const d = (r.data ?? {}) as Record<string, any>
    if (d.deleted === true || typeof d.remoteId !== 'string') continue
    records.set(d.remoteId, { remoteId: d.remoteId, containerId: String(d.container?.id ?? '') })
  }
  if (records.size === 0) return { events: 0, handled: 0 }

  const sinceKey = `tracker:reconcile:since:${connectorId}`
  const startedAt = Date.now()
  const since = (await redis.get(sinceKey)) ?? new Date(startedAt - FIRST_RECONCILE_LOOKBACK_MS).toISOString()

  const changed = await t.provider.changedSince(t.conn, [...records.values()], since)
  const events: TrackerEvent[] = changed
    .filter((r) => records.has(r.remoteId))
    .map((r) => ({ kind: 'record.changed', remoteId: r.remoteId, actorId: null, eventId: `rec:${r.remoteId}:${r.updatedAt ?? startedAt}` }))

  if (settings.pullComments) {
    const ids = t.provider.commentsTouchRecord ? changed.map((r) => r.remoteId).filter((id) => records.has(id)) : [...records.keys()].slice(0, COMMENT_SWEEP_LIMIT)
    for (const remoteId of ids) {
      for (const c of await t.provider.commentsSince(t.conn, remoteId, since)) {
        events.push({ kind: 'comment.changed', remoteId, commentId: c.id, actorId: c.authorId || null, eventId: `cmt:${c.id}:${c.updatedAt}` })
      }
    }
  }
  const { handled } = events.length ? await handleEvents(redis, workspaceId, connectorId, events) : { handled: 0 }
  // overlap the next window: a change that landed while this sweep ran is not lost,
  // and the event dedup absorbs the repeats
  await redis.set(sinceKey, new Date(startedAt - RECONCILE_OVERLAP_MS).toISOString())
  return { events: events.length, handled }
}

/** One fleet tick: every tracker connector whose own `pollMinutes` has elapsed. */
export async function reconcileAll(redis: Redis): Promise<{ connectors: number }> {
  const rows = await db
    .select({ id: dataSources.id, workspaceId: dataSources.workspaceId, config: dataSources.config })
    .from(dataSources)
    .where(inArray(dataSources.type, [...TRACKER_CONNECTOR_TYPES]))
  let ran = 0
  for (const row of rows) {
    const settings = parseSync((row.config as Record<string, string>).sync)
    // the lock IS the schedule: it expires when this connector is due again
    const due = await redis.set(`tracker:reconcile:last:${row.id}`, '1', 'EX', settings.pollMinutes * 60 - 5, 'NX')
    if (!due) continue
    try {
      await reconcileConnector(redis, row.workspaceId, row.id)
      ran++
    } catch (err) {
      log.warn({ err: (err as Error).message, connectorId: row.id }, 'tracker reconcile failed')
    }
  }
  return { connectors: ran }
}

/** The `tracker-sync` worker. */
export async function processTrackerJob(redis: Redis, job: QueuePayloads['tracker-sync']): Promise<unknown> {
  if (job.kind === 'push') return processPush({ workspaceId: job.meta.workspaceId, caseId: job.caseId, change: job.change })
  if (job.kind === 'incident') return processIncident(redis, job)
  return handleEvents(redis, job.meta.workspaceId, job.connectorId, job.events as TrackerEvent[])
}
