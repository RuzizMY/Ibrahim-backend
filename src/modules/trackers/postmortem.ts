import { and, eq, inArray } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { buildPostmortem, type PostmortemOptions } from '../support/postmortem.js'
import { loadCase, recordCaseEvent } from '../support/service.js'
import { toMarkdown } from './clickup/render.js'
import { publishPostmortem } from './notion/publish.js'
import { TrackerError } from './provider.js'
import { loadTracker, type LoadedTracker } from './registry.js'
import type { Actor } from './service.js'

/**
 * NOTION.md §8 — publishing a case as a postmortem page.
 *
 * NOT a tracker link: the row is `targetType: 'document'`, which the sync engine
 * never reads. Nothing about the page syncs back — it is published, one way, and
 * re-publishing updates the same page instead of making another.
 */

export const DOCUMENT_TARGET_TYPE = 'document'
const LOCK_TTL_S = 180

const optionsOf = (t: LoadedTracker): PostmortemOptions => ({
  includeInternalNotes: t.conn.config.postmortemIncludeNotes === 'true',
  includeCustomerName: t.conn.config.postmortemIncludeCustomer === 'true',
})

/** Only Notion publishes postmortems today; any other connector is refused by name. */
async function loadPublisher(workspaceId: string, connectorId: string): Promise<LoadedTracker> {
  const t = await loadTracker(workspaceId, connectorId)
  if (t.kind !== 'notion') throw new TrackerError('postmortem_unsupported', `Postmortems are published to Notion; "${t.row.name}" is a ${t.provider.label} connector`)
  return t
}

type LinkRow = typeof supportCaseLinks.$inferSelect

async function documentLinks(workspaceId: string, caseId: string): Promise<LinkRow[]> {
  return db
    .select()
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, caseId), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, DOCUMENT_TARGET_TYPE)))
    .orderBy(supportCaseLinks.createdAt)
}

function serialize(row: LinkRow) {
  const d = (row.data ?? {}) as Record<string, any>
  return {
    id: row.id,
    connectorId: d.connectorId ?? row.targetId.split(':')[0],
    connectorName: d.connectorName ?? '',
    url: d.url ?? '',
    title: d.title ?? '',
    publishedAt: d.publishedAt ?? null,
    publishedBy: d.publishedBy ?? '',
    version: d.version ?? 1,
  }
}

/** What the case card needs: the published page (if any) and where a publish could go. */
export async function getCasePostmortem(workspaceId: string, caseId: string) {
  await loadCase(workspaceId, caseId)
  const [links, connectors] = await Promise.all([
    documentLinks(workspaceId, caseId),
    db
      .select()
      .from(dataSources)
      .where(and(eq(dataSources.workspaceId, workspaceId), inArray(dataSources.type, ['notion'])))
      .orderBy(dataSources.name),
  ])
  return {
    published: links.map(serialize),
    connectors: connectors.map((c) => ({
      id: c.id,
      name: c.name,
      /** a destination is set on the connector — without one a publish is refused */
      configured: !!(c.config as Record<string, string>).postmortemParent,
    })),
  }
}

/** Exactly what would be written, as markdown, before anything leaves Ibrahim. */
export async function previewCasePostmortem(workspaceId: string, caseId: string, connectorId: string) {
  const row = await loadCase(workspaceId, caseId)
  const t = await loadPublisher(workspaceId, connectorId)
  const pm = await buildPostmortem(row, optionsOf(t))
  return { title: pm.title, markdown: toMarkdown(pm.doc), options: optionsOf(t), configured: !!t.conn.config.postmortemParent }
}

export async function publishCasePostmortem(redis: Redis, input: { workspaceId: string; caseId: string; connectorId: string; actor: Actor }) {
  const row = await loadCase(input.workspaceId, input.caseId)
  const t = await loadPublisher(input.workspaceId, input.connectorId)

  // two quick presses must not make two pages (§8.4)
  const lockKey = `postmortem:${input.caseId}`
  if (!(await redis.set(lockKey, '1', 'EX', LOCK_TTL_S, 'NX'))) {
    throw errors.conflict('publish_in_progress', 'A postmortem is already being published for this case')
  }
  try {
    const existing = (await documentLinks(input.workspaceId, input.caseId)).find((l) => ((l.data ?? {}) as Record<string, any>).connectorId === t.row.id)
    const prev = (existing?.data ?? {}) as Record<string, any>
    const pm = await buildPostmortem(row, optionsOf(t))
    const result = await publishPostmortem(t.conn, {
      title: pm.title,
      doc: pm.doc,
      facts: pm.facts,
      existing: existing && typeof prev.pageId === 'string' ? { pageId: prev.pageId, blockIds: Array.isArray(prev.blockIds) ? prev.blockIds : [] } : undefined,
    })

    const republished = !!existing && prev.pageId === result.pageId
    const data = {
      provider: 'notion',
      connectorId: t.row.id,
      connectorName: t.row.name,
      pageId: result.pageId,
      url: result.url,
      title: pm.title,
      publishedAt: new Date().toISOString(),
      publishedBy: input.actor.name,
      blockIds: result.blockIds,
      version: republished ? Number(prev.version ?? 1) + 1 : 1,
      // `at` is what the technical timeline orders by — when the page first joined the case
      at: republished ? (prev.at ?? prev.publishedAt) : new Date().toISOString(),
    }
    const targetId = `${t.row.id}:${result.pageId}`
    let row2: LinkRow | undefined
    if (existing) {
      // the page deleted in Notion was replaced by a new one: the row follows it
      ;[row2] = await db.update(supportCaseLinks).set({ targetId, data }).where(eq(supportCaseLinks.id, existing.id)).returning()
    } else {
      ;[row2] = await db
        .insert(supportCaseLinks)
        .values({ workspaceId: input.workspaceId, caseId: input.caseId, kind: 'related', targetType: DOCUMENT_TARGET_TYPE, targetId, note: '', data, createdBy: input.actor.id })
        .returning()
    }
    await recordCaseEvent({
      workspaceId: input.workspaceId,
      caseId: input.caseId,
      type: republished ? 'postmortem.republished' : 'postmortem.published',
      actorId: input.actor.id,
      actorName: input.actor.name,
      message: republished
        ? `Postmortem re-published to ${t.row.name}${result.keptHumanBlocks ? ` (${result.keptHumanBlocks} block${result.keptHumanBlocks === 1 ? '' : 's'} people added were kept)` : ''}`
        : `Postmortem published to ${t.row.name}`,
      data: { connectorId: t.row.id, pageId: result.pageId, url: result.url, version: data.version },
    })
    return { postmortem: serialize(row2!), republished, keptHumanBlocks: result.keptHumanBlocks }
  } finally {
    await redis.del(lockKey)
  }
}
