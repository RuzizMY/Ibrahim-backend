import { and, eq, inArray, isNull, sql as raw } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { blocks, pageVersions, pages } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { byPosition, generateNKeysBetween, needsRebalance } from '../../lib/fracindex.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import type { BlockBatch } from './schemas.js'
import {
  type BlockRow,
  type DocBlock,
  type Tx,
  buildTree,
  docPlainText,
  extractText,
  insertSnapshot,
  latestVersion,
  liveBlocks,
  pruneVersions,
  serializeBlock,
  shouldSnapshot,
} from './service.js'

/**
 * The block batch transaction — the densest logic in the module, kept out of
 * routes.ts.
 *
 * Concurrency model (no CRDT, deliberately):
 *  - per block: last write wins, unconditionally.
 *  - per page: a monotonic `version` counter. The page row is taken
 *    `FOR UPDATE` so two simultaneous batches serialize instead of
 *    interleaving, and the loser sees the bumped version and gets a clean
 *    409 `stale_page_version` rather than a half-applied merge.
 *  - the client answers a 409 by refetching the rows, re-diffing its editor
 *    state against them, and sending once more. That is what makes LWW behave
 *    sensibly: the local user's text wins for blocks they touched, the other
 *    user's edits survive for blocks they did not.
 */

export interface BatchResult {
  version: number
  rebalanced: Array<{ id: string; position: string }>
  serverTime: string
  /** rows the batch changed — broadcast so viewers can patch without a refetch */
  changed: Array<ReturnType<typeof serializeBlock>>
  deleted: string[]
  snapshotWritten: boolean
}

export interface ApplyArgs {
  workspaceId: string
  pageId: string
  actorId: string
  batch: BlockBatch
  ip?: string
}

export async function applyBlockBatch(args: ApplyArgs): Promise<BatchResult> {
  const { workspaceId, pageId, actorId, batch } = args
  const { upserts, moves, deletes } = batch.ops

  const result = await db.transaction(async (tx) => {
    // FOR UPDATE is the concurrency primitive — see the module docblock.
    const locked = await tx.execute(raw`
      SELECT id, version, title, icon, cover
      FROM ibrahim.pages
      WHERE id = ${pageId} AND workspace_id = ${workspaceId} AND archived_at IS NULL
      FOR UPDATE
    `)
    const page = firstRow<{ id: string; version: number; title: string; icon: unknown; cover: unknown }>(locked)
    if (!page) throw errors.notFound('page', pageId)

    if (!batch.force && batch.baseVersion !== null && page.version !== batch.baseVersion) {
      throw errors.conflict('stale_page_version', 'The page changed since your last save', {
        currentVersion: page.version,
      })
    }

    // A block id is globally unique, so an upsert naming a block that already
    // belongs to a different page would silently steal it — which is exactly
    // what a cross-page copy/paste looks like if the editor reuses ids. Reject
    // and let the client remap.
    if (upserts.length > 0) {
      const existing = await tx
        .select({ id: blocks.id, pageId: blocks.pageId })
        .from(blocks)
        .where(inArray(blocks.id, upserts.map((u) => u.id)))
      const foreign = existing.find((row) => row.pageId !== pageId)
      if (foreign) {
        throw errors.conflict('block_owned_by_other_page', 'A block in this batch belongs to another page', {
          blockId: foreign.id,
          pageId: foreign.pageId,
        })
      }
    }

    // ── deletes (subtree) ────────────────────────────────────────────────
    let deletedIds: string[] = []
    if (deletes.length > 0) {
      const cascade = await tx.execute(raw`
        WITH RECURSIVE sub AS (
          SELECT id FROM ibrahim.blocks
            WHERE page_id = ${pageId} AND id IN (${raw.join(deletes.map((d) => raw`${d}`), raw`, `)})
          UNION ALL
          SELECT b.id FROM ibrahim.blocks b JOIN sub ON b.parent_id = sub.id
            WHERE b.page_id = ${pageId}
        )
        UPDATE ibrahim.blocks SET deleted_at = now(), updated_by = ${actorId}
        WHERE page_id = ${pageId} AND deleted_at IS NULL AND id IN (SELECT id FROM sub)
        RETURNING id
      `)
      deletedIds = allRows<{ id: string }>(cascade).map((r) => r.id)
    }

    // ── upserts ──────────────────────────────────────────────────────────
    for (const u of upserts) {
      const text = extractText(u.content)
      await tx
        .insert(blocks)
        .values({
          id: u.id,
          workspaceId,
          pageId,
          parentId: u.parentId,
          type: u.type,
          props: u.props,
          content: u.content ?? [],
          position: u.position,
          text,
          createdBy: actorId,
          updatedBy: actorId,
        })
        .onConflictDoUpdate({
          target: blocks.id,
          set: {
            parentId: u.parentId,
            type: u.type,
            props: u.props,
            content: u.content ?? [],
            position: u.position,
            text,
            // resurrect: a delete followed by an undo must bring the row back
            deletedAt: null,
            updatedBy: actorId,
            updatedAt: new Date().toISOString(),
          },
        })
    }

    // ── moves ────────────────────────────────────────────────────────────
    for (const m of moves) {
      await tx
        .update(blocks)
        .set({ parentId: m.parentId, position: m.position, updatedBy: actorId, updatedAt: new Date().toISOString() })
        .where(and(eq(blocks.id, m.id), eq(blocks.pageId, pageId)))
    }

    // ── rebalance touched sibling groups ─────────────────────────────────
    const touched = new Set<string>()
    for (const u of upserts) touched.add(u.parentId ?? '')
    for (const m of moves) touched.add(m.parentId ?? '')
    const rebalanced: Array<{ id: string; position: string }> = []
    for (const parent of touched) {
      rebalanced.push(...(await rebalanceGroup(tx, pageId, parent === '' ? null : parent)))
    }

    // ── materialize the document cache ───────────────────────────────────
    const rows = await liveBlocks(tx, pageId)
    if (rows.length > config.PAGE_MAX_BLOCKS) {
      // rolls the whole batch back — the page never crosses the cap
      throw errors.conflict('page_too_large', `Pages are capped at ${config.PAGE_MAX_BLOCKS} blocks`, {
        blockCount: rows.length,
        max: config.PAGE_MAX_BLOCKS,
      })
    }
    const doc = buildTree(rows)
    const plainText = docPlainText(doc)
    const nextVersion = page.version + 1

    await tx
      .update(pages)
      .set({
        version: nextVersion,
        doc,
        docVersion: nextVersion,
        plainText,
        blockCount: rows.length,
        lastEditedBy: actorId,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(pages.id, pageId), eq(pages.workspaceId, workspaceId)))

    // ── coalesced snapshot ───────────────────────────────────────────────
    const last = await latestVersion(tx, pageId)
    const snapshotWritten = shouldSnapshot(last, actorId, Date.now())
    if (snapshotWritten) {
      await insertSnapshot(tx, {
        workspaceId,
        pageId,
        version: nextVersion,
        kind: 'auto',
        title: page.title,
        icon: page.icon,
        cover: page.cover,
        doc,
        plainText,
        blockCount: rows.length,
        actorId,
      })
      await pruneVersions(tx, pageId)
    }

    const changedIds = new Set([...upserts.map((u) => u.id), ...moves.map((m) => m.id)])
    const changed = rows.filter((r) => changedIds.has(r.id)).map(serializeBlock)

    return {
      version: nextVersion,
      rebalanced,
      serverTime: new Date().toISOString(),
      changed,
      deleted: deletedIds,
      snapshotWritten,
    }
  })

  // Audit is coalesced with the snapshot on purpose: an entry per autosave would
  // drown audit_logs and the ibrahim-events datastream. Documented in
  // plans/18-pages.md as a deliberate deviation from "every mutation audits".
  if (result.snapshotWritten) {
    await writeAudit({
      workspaceId,
      actorId,
      action: 'page.edit',
      resourceType: 'page',
      resourceId: pageId,
      metadata: { version: result.version, blockCount: result.changed.length },
      ip: args.ip,
    })
  }

  return result
}

/**
 * Re-key a sibling group when a client-minted key grew past MAX_KEY_LEN or two
 * clients minted the same key. Order is preserved; only the keys change, so the
 * client patches its snapshot and leaves the editor untouched.
 */
export async function rebalanceGroup(
  tx: Tx,
  pageId: string,
  parentId: string | null,
): Promise<Array<{ id: string; position: string }>> {
  const siblings = await tx
    .select({ id: blocks.id, position: blocks.position })
    .from(blocks)
    .where(
      and(
        eq(blocks.pageId, pageId),
        parentId === null ? isNull(blocks.parentId) : eq(blocks.parentId, parentId),
        isNull(blocks.deletedAt),
      ),
    )
  if (siblings.length === 0) return []
  if (!needsRebalance(siblings.map((s) => s.position))) return []

  siblings.sort(byPosition)
  const keys = generateNKeysBetween(null, null, siblings.length)
  const out: Array<{ id: string; position: string }> = []
  for (const [i, s] of siblings.entries()) {
    const position = keys[i]!
    if (position === s.position) continue
    await tx.update(blocks).set({ position }).where(eq(blocks.id, s.id))
    out.push({ id: s.id, position })
  }
  return out
}

/**
 * Restore a snapshot: blocks are re-created with their ORIGINAL ids (so a
 * restore-then-undo round trip does not churn ids, and any future block-anchored
 * comment survives) but FRESH positions.
 */
export async function restoreVersion(args: {
  workspaceId: string
  pageId: string
  versionId: string
  actorId: string
  ip?: string
}): Promise<{ version: number; doc: DocBlock[] }> {
  const { workspaceId, pageId, versionId, actorId } = args

  const out = await db.transaction(async (tx) => {
    const locked = await tx.execute(raw`
      SELECT id, version, title, icon, cover, doc, plain_text AS "plainText", block_count AS "blockCount"
      FROM ibrahim.pages
      WHERE id = ${pageId} AND workspace_id = ${workspaceId} AND archived_at IS NULL
      FOR UPDATE
    `)
    const page = firstRow<{
      version: number
      title: string
      icon: unknown
      cover: unknown
      doc: unknown
      plainText: string
      blockCount: number
    }>(locked)
    if (!page) throw errors.notFound('page', pageId)

    const [snapshot] = await tx
      .select()
      .from(pageVersions)
      .where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, pageId)))
    if (!snapshot) throw errors.notFound('page version', versionId)

    // 1. snapshot what we are about to overwrite, so restore is itself undoable
    const preVersion = page.version + 1
    await insertSnapshot(tx, {
      workspaceId,
      pageId,
      version: preVersion,
      kind: 'restore',
      label: `before restore of v${snapshot.version}`,
      title: page.title,
      icon: page.icon,
      cover: page.cover,
      doc: page.doc ?? [],
      plainText: page.plainText,
      blockCount: page.blockCount,
      actorId,
    })

    // 2. clear the current blocks
    await tx
      .update(blocks)
      .set({ deletedAt: new Date().toISOString(), updatedBy: actorId })
      .where(and(eq(blocks.pageId, pageId), isNull(blocks.deletedAt)))

    // 3. re-insert from the snapshot document
    const flat = flattenDoc((snapshot.doc ?? []) as DocBlock[])
    for (const f of flat) {
      await tx
        .insert(blocks)
        .values({
          id: f.id,
          workspaceId,
          pageId,
          parentId: f.parentId,
          type: f.type,
          props: f.props,
          content: f.content ?? [],
          position: f.position,
          text: extractText(f.content),
          createdBy: actorId,
          updatedBy: actorId,
        })
        .onConflictDoUpdate({
          target: blocks.id,
          set: {
            parentId: f.parentId,
            type: f.type,
            props: f.props,
            content: f.content ?? [],
            position: f.position,
            text: extractText(f.content),
            deletedAt: null,
            updatedBy: actorId,
            updatedAt: new Date().toISOString(),
          },
        })
    }

    const rows = await liveBlocks(tx, pageId)
    const doc = buildTree(rows)
    const plainText = docPlainText(doc)
    const nextVersion = preVersion + 1

    await tx
      .update(pages)
      .set({
        title: snapshot.title,
        icon: snapshot.icon,
        cover: snapshot.cover,
        version: nextVersion,
        doc,
        docVersion: nextVersion,
        plainText,
        blockCount: rows.length,
        lastEditedBy: actorId,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(pages.id, pageId), eq(pages.workspaceId, workspaceId)))

    return { version: nextVersion, doc }
  })

  await writeAudit({
    workspaceId,
    actorId,
    action: 'page.version.restore',
    resourceType: 'page',
    resourceId: pageId,
    metadata: { versionId, version: out.version },
    ip: args.ip,
  })

  return out
}

export interface FlatDocBlock {
  id: string
  parentId: string | null
  type: string
  props: Record<string, unknown>
  content: unknown
  position: string
}

/** Depth-first flatten of a BlockNote document, minting fresh sibling keys. */
export function flattenDoc(doc: DocBlock[]): FlatDocBlock[] {
  const out: FlatDocBlock[] = []
  const walk = (nodes: DocBlock[], parentId: string | null): void => {
    if (nodes.length === 0) return
    const keys = generateNKeysBetween(null, null, nodes.length)
    for (const [i, node] of nodes.entries()) {
      out.push({
        id: node.id,
        parentId,
        type: node.type,
        props: node.props ?? {},
        content: node.content ?? [],
        position: keys[i]!,
      })
      if (node.children?.length) walk(node.children, node.id)
    }
  }
  walk(doc, null)
  return out
}

export async function publishBlockEvent(
  redis: Redis,
  pageId: string,
  payload: { version: number; clientId: string; changed: unknown[]; deleted: string[] },
): Promise<void> {
  await publishRealtimeEvent(redis, `page:${pageId}`, payload, 'page.blocks').catch(() => {
    // realtime is best-effort: a dropped frame costs a viewer one refetch, and
    // must never fail a save that already committed
  })
}

// ── raw-result helpers ──────────────────────────────────────────────────────

function allRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  return ((result as { rows?: T[] } | null)?.rows ?? []) as T[]
}

function firstRow<T>(result: unknown): T | undefined {
  return allRows<T>(result)[0]
}

export type { BlockRow }
