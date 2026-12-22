import { and, eq, inArray } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { loadCase, recordCaseEvent } from '../support/service.js'
import { buildRecordDraft, caseRefOf } from './record-builder.js'
import { providerFor, loadTracker, type LoadedTracker } from './registry.js'
import { TRACKER_CONNECTOR_TYPES, TrackerError, type RemoteRecord, type TrackerKind } from './provider.js'

/**
 * TRACKER_SYNC.md §5.2 / §6.1 — the engine's link operations.
 *
 * A link is a `support_case_links` row with `targetType: 'tracker'` and
 * `targetId: '<connectorId>:<remoteId>'`. One target type for every provider, so
 * "every tracker link on this case" and "every case on this record" are one query
 * each; the provider rides in `data`. The id is the tracker's STABLE id — a Jira
 * key changes when the issue moves project, and keying on it would orphan the link.
 *
 * Nothing here talks to a tracker except through the provider contract, and no
 * tracker failure ever leaves a half-written link: the remote call happens first,
 * the row is written after.
 */

export type LinkRow = typeof supportCaseLinks.$inferSelect
export const TRACKER_TARGET_TYPE = 'tracker'

export interface Actor {
  id: string | null
  name: string
}

export const trackerTargetId = (connectorId: string, remoteId: string) => `${connectorId}:${remoteId}`

/** The snapshot stored on the link — what the card renders without calling the tracker. */
export function snapshotOf(t: LoadedTracker, rec: RemoteRecord, origin: 'created' | 'linked'): Record<string, unknown> {
  const now = new Date().toISOString()
  return {
    provider: t.kind,
    connectorId: t.row.id,
    connectorName: t.row.name,
    remoteId: rec.remoteId,
    key: rec.key,
    title: rec.title,
    url: rec.url,
    container: rec.container,
    status: rec.status?.name ?? null,
    statusId: rec.status?.id ?? null,
    statusCategory: rec.status?.category ?? null,
    priority: rec.priority?.name ?? null,
    assignee: rec.assignee,
    origin,
    // `at` is what the technical timeline orders by — when the record joined the case
    at: now,
    syncedAt: now,
    remoteUpdatedAt: rec.updatedAt,
  }
}

export function serializeLink(row: LinkRow) {
  const d = (row.data ?? {}) as Record<string, any>
  return {
    id: row.id,
    caseId: row.caseId,
    provider: (d.provider ?? 'jira') as TrackerKind,
    connectorId: d.connectorId ?? row.targetId.split(':')[0],
    connectorName: d.connectorName ?? '',
    remoteId: d.remoteId ?? row.targetId.split(':').slice(1).join(':'),
    key: d.key ?? null,
    title: d.title ?? '',
    url: d.url ?? '',
    container: d.container ?? null,
    status: d.status ?? null,
    statusCategory: d.statusCategory ?? null,
    priority: d.priority ?? null,
    assignee: d.assignee ?? null,
    origin: d.origin ?? 'linked',
    syncedAt: d.syncedAt ?? null,
    missing: d.missing === true,
    lastError: d.lastError ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}

async function findLink(caseId: string, targetId: string): Promise<LinkRow | null> {
  const [row] = await db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.caseId, caseId),
        eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE),
        eq(supportCaseLinks.targetId, targetId),
      ),
    )
    .limit(1)
  return row ?? null
}

/**
 * Insert or refresh the link. Re-linking a record already on the case refreshes
 * its snapshot and keeps the original `origin` and `at` — "we created this" must
 * survive somebody pasting the key into Link afterwards.
 */
async function upsertLink(
  workspaceId: string,
  caseId: string,
  t: LoadedTracker,
  rec: RemoteRecord,
  origin: 'created' | 'linked',
  actor: Actor,
): Promise<{ row: LinkRow; existed: boolean }> {
  const targetId = trackerTargetId(t.row.id, rec.remoteId)
  const snap = snapshotOf(t, rec, origin)
  const existing = await findLink(caseId, targetId)
  if (existing) {
    const prev = (existing.data ?? {}) as Record<string, unknown>
    const [row] = await db
      .update(supportCaseLinks)
      .set({ data: { ...snap, origin: prev.origin ?? origin, at: prev.at ?? snap.at } })
      .where(eq(supportCaseLinks.id, existing.id))
      .returning()
    return { row: row!, existed: true }
  }
  const [row] = await db
    .insert(supportCaseLinks)
    .values({
      workspaceId,
      caseId,
      kind: 'related',
      targetType: TRACKER_TARGET_TYPE,
      targetId,
      note: '',
      data: snap,
      createdBy: actor.id,
    })
    .onConflictDoNothing()
    .returning()
  // a concurrent link of the same record won the insert — read theirs back
  if (!row) return { row: (await findLink(caseId, targetId))!, existed: true }
  return { row, existed: false }
}

const label = (t: LoadedTracker, rec: RemoteRecord) => `${t.provider.label} ${rec.key ?? rec.title}`

export interface CreateInput {
  workspaceId: string
  caseId: string
  connectorId: string
  /** provider-shaped; absent = the connector's default target */
  target?: unknown
  title?: string
  fields?: Record<string, unknown>
  actor: Actor
}

const CREATE_LOCK_TTL_S = 120

/**
 * Create a record for a case, idempotently (§7.5).
 *
 * Two guards, for two different failures. The Redis lock stops a double click
 * from racing two creates. `findCreatedFor` covers the case the lock cannot: a
 * first attempt that DID create the issue and then timed out on the way back, so
 * the retry links that issue instead of opening a second one.
 */
export async function createRecord(redis: Redis, input: CreateInput) {
  const caseRow = await loadCase(input.workspaceId, input.caseId)
  const t = await loadTracker(input.workspaceId, input.connectorId)
  const rawTarget = input.target ?? t.provider.defaultTarget(t.conn)
  if (!rawTarget) {
    throw new TrackerError('target_required', `Pick where the ${t.provider.label} record should go`)
  }
  const parsed = t.provider.targetSchema.safeParse(rawTarget)
  if (!parsed.success) {
    throw new TrackerError('target_invalid', parsed.error.issues.map((i) => i.message).join('; '))
  }
  const target = parsed.data

  const lockKey = `tracker:create:${input.caseId}:${input.connectorId}`
  const locked = await redis.set(lockKey, '1', 'EX', CREATE_LOCK_TTL_S, 'NX')
  if (!locked) {
    throw errors.conflict('create_in_progress', `A ${t.provider.label} record is already being created for this case`)
  }
  try {
    const ref = caseRefOf(caseRow)
    const already = await t.provider.findCreatedFor(t.conn, target, ref)
    if (already) {
      const { row } = await upsertLink(input.workspaceId, input.caseId, t, already, 'created', input.actor)
      await recordCaseEvent({
        workspaceId: input.workspaceId,
        caseId: input.caseId,
        type: 'tracker.linked',
        actorId: input.actor.id,
        actorName: input.actor.name,
        message: `${label(t, already)} already existed for this case — linked it instead of creating another`,
        data: { linkId: row.id, connectorId: t.row.id, remoteId: already.remoteId, key: already.key, url: already.url },
      })
      return { link: serializeLink(row), reused: true }
    }

    const draft = await buildRecordDraft(caseRow, { title: input.title, fields: input.fields })
    const rec = await t.provider.create(t.conn, target, draft)
    const { row } = await upsertLink(input.workspaceId, input.caseId, t, rec, 'created', input.actor)
    await recordCaseEvent({
      workspaceId: input.workspaceId,
      caseId: input.caseId,
      type: 'tracker.created',
      actorId: input.actor.id,
      actorName: input.actor.name,
      message: `Created ${label(t, rec)}`,
      data: { linkId: row.id, connectorId: t.row.id, remoteId: rec.remoteId, key: rec.key, url: rec.url },
    })
    return { link: serializeLink(row), reused: false }
  } finally {
    await redis.del(lockKey)
  }
}

/** Link a record that already exists — by key, id or URL. */
export async function linkRecord(input: { workspaceId: string; caseId: string; connectorId: string; ref: string; actor: Actor }) {
  await loadCase(input.workspaceId, input.caseId)
  const t = await loadTracker(input.workspaceId, input.connectorId)
  const rec = await t.provider.resolve(t.conn, input.ref)
  const { row, existed } = await upsertLink(input.workspaceId, input.caseId, t, rec, 'linked', input.actor)
  if (!existed) {
    await recordCaseEvent({
      workspaceId: input.workspaceId,
      caseId: input.caseId,
      type: 'tracker.linked',
      actorId: input.actor.id,
      actorName: input.actor.name,
      message: `Linked ${label(t, rec)}`,
      data: { linkId: row.id, connectorId: t.row.id, remoteId: rec.remoteId, key: rec.key, url: rec.url },
    })
  }
  return { link: serializeLink(row), existed }
}

async function loadLink(workspaceId: string, caseId: string, linkId: string): Promise<LinkRow> {
  const [row] = await db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.id, linkId),
        eq(supportCaseLinks.caseId, caseId),
        eq(supportCaseLinks.workspaceId, workspaceId),
        eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('tracker link', linkId)
  return row
}

export async function listLinks(workspaceId: string, caseId: string) {
  await loadCase(workspaceId, caseId)
  const rows = await db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.caseId, caseId),
        eq(supportCaseLinks.workspaceId, workspaceId),
        eq(supportCaseLinks.targetType, TRACKER_TARGET_TYPE),
      ),
    )
    .orderBy(supportCaseLinks.createdAt)
  return rows.map(serializeLink)
}

/**
 * Re-read the record and refresh the snapshot. A failure is RECORDED on the link,
 * not thrown away: the card keeps showing the last good snapshot and says why it
 * could not refresh, which beats a blank chip or an error toast that vanishes.
 */
export async function refreshLink(workspaceId: string, caseId: string, linkId: string) {
  const row = await loadLink(workspaceId, caseId, linkId)
  const prev = (row.data ?? {}) as Record<string, unknown>
  const view = serializeLink(row)
  const fail = async (message: string, missing = false) => {
    const [updated] = await db
      .update(supportCaseLinks)
      .set({ data: { ...prev, missing, lastError: { at: new Date().toISOString(), message } } })
      .where(eq(supportCaseLinks.id, row.id))
      .returning()
    return serializeLink(updated!)
  }

  let t: LoadedTracker
  try {
    t = await loadTracker(workspaceId, view.connectorId)
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return fail('The connector this record came from was removed')
    throw err
  }
  try {
    const rec = await t.provider.get(t.conn, view.remoteId)
    const snap = snapshotOf(t, rec, view.origin)
    const [updated] = await db
      .update(supportCaseLinks)
      .set({ data: { ...snap, at: prev.at ?? snap.at, missing: false, lastError: null } })
      .where(eq(supportCaseLinks.id, row.id))
      .returning()
    return serializeLink(updated!)
  } catch (err) {
    if (err instanceof TrackerError) return fail(err.message, err.statusCode === 404)
    throw err
  }
}

/** Remove OUR row. The record in the tracker is never touched. */
export async function unlinkRecord(workspaceId: string, caseId: string, linkId: string, actor: Actor): Promise<void> {
  const row = await loadLink(workspaceId, caseId, linkId)
  const view = serializeLink(row)
  await db.delete(supportCaseLinks).where(eq(supportCaseLinks.id, row.id))
  await recordCaseEvent({
    workspaceId,
    caseId,
    type: 'tracker.unlinked',
    actorId: actor.id,
    actorName: actor.name,
    message: `Unlinked ${view.key ?? view.title} (the record in ${view.connectorName || 'the tracker'} was not changed)`,
    data: { connectorId: view.connectorId, remoteId: view.remoteId, key: view.key },
  })
}

/** The tracker connectors a case card can offer, with the target each one defaults to. */
export async function listTrackerConnectors(workspaceId: string) {
  const rows = await db
    .select()
    .from(dataSources)
    .where(and(eq(dataSources.workspaceId, workspaceId), inArray(dataSources.type, [...TRACKER_CONNECTOR_TYPES])))
    .orderBy(dataSources.name)
  return rows.map((row) => {
    const kind = row.type as TrackerKind
    const provider = providerFor(kind)
    const config = row.config as Record<string, string>
    return {
      id: row.id,
      name: row.name,
      provider: kind,
      label: provider.label,
      status: row.status,
      // computed without secrets: a default target is configuration, not a call
      defaultTarget: provider.defaultTarget({ workspaceId, config, secrets: {} }),
      deployment: config.deployment ?? null,
    }
  })
}
