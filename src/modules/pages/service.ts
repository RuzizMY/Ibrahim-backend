import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, asc, desc, eq, isNull, sql as raw } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { blocks, pageAttachments, pageVersions, pages } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { byPosition, generateKeyBetween, rekeyGroup } from '../../lib/fracindex.js'

/**
 * plan 18 pages service: block-row ⇄ BlockNote-document mapping, tree helpers,
 * fractional positions for pages, search, snapshot policy, attachment tokens.
 *
 * The document mapping here MUST stay byte-identical to the frontend's
 * `lib/blocknote/mapping.ts` — the client diffs its editor state against a
 * snapshot rebuilt from these rows, so any divergence shows up as a phantom
 * upsert on every single save.
 */

export type Db = typeof db
// drizzle's transaction callback type is unwieldy; every helper works on either
export type Tx = Db | Parameters<Parameters<Db['transaction']>[0]>[0]

export type PageRow = typeof pages.$inferSelect
export type BlockRow = typeof blocks.$inferSelect
export type PageVersionRow = typeof pageVersions.$inferSelect
export type AttachmentRow = typeof pageAttachments.$inferSelect

export const PAGE_MAX_DEPTH = 50
export const PAGE_TREE_MAX = 2000

// ── document mapping ────────────────────────────────────────────────────────

/** A BlockNote block as it travels over the wire and lives in the editor. */
export interface DocBlock {
  id: string
  type: string
  props: Record<string, unknown>
  content: unknown
  children: DocBlock[]
}

/**
 * Rebuild the BlockNote document tree from flat rows.
 *
 * Rows must already be filtered to live blocks. Orphans (a parentId pointing at
 * a block that is gone) are re-attached at top level rather than dropped — a
 * lost block is a worse failure than a misplaced one.
 */
export function buildTree(rows: BlockRow[]): DocBlock[] {
  const byId = new Map<string, DocBlock>()
  for (const r of rows) {
    byId.set(r.id, {
      id: r.id,
      type: r.type,
      props: (r.props ?? {}) as Record<string, unknown>,
      content: r.content ?? [],
      children: [],
    })
  }

  const groups = new Map<string, BlockRow[]>()
  for (const r of rows) {
    const key = r.parentId !== null && byId.has(r.parentId) ? r.parentId : ''
    const list = groups.get(key)
    if (list) list.push(r)
    else groups.set(key, [r])
  }

  for (const list of groups.values()) list.sort(byPosition)

  for (const [parent, list] of groups) {
    if (parent === '') continue
    const node = byId.get(parent)!
    node.children = list.map((r) => byId.get(r.id)!)
  }

  return (groups.get('') ?? []).map((r) => byId.get(r.id)!)
}

/** Plain text of one block's inline content — used for search and snippets. */
export function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(extractText).join('')
  if (content && typeof content === 'object') {
    const node = content as Record<string, unknown>
    // {type:'text', text:'…'} | {type:'link', content:[…]} | tableContent {rows:[{cells:[…]}]}
    if (typeof node.text === 'string') return node.text
    // Byte-identical to the frontend's mapping.ts branch, and above the `content`
    // one for the same reason: a content:'none' node carries a present-but-
    // undefined `content` key, which that branch would swallow. This is what makes
    // "find the page mentioning a1b2c3d" work through plain_text → search_tsv.
    if (node.type === 'commitRef') {
      const p = (node.props ?? {}) as Record<string, unknown>
      return `${String(p.shortSha ?? '')} ${String(p.message ?? '')}`.trim()
    }
    if ('content' in node) return extractText(node.content)
    if (Array.isArray(node.rows)) return (node.rows as unknown[]).map(extractText).join(' ')
    if (Array.isArray(node.cells)) return (node.cells as unknown[]).map(extractText).join(' ')
  }
  return ''
}

/**
 * Page-level plain text, in document order so `ts_headline` snippets read
 * naturally. Depth-first over the same tree the reader sees.
 */
export function docPlainText(doc: DocBlock[]): string {
  const out: string[] = []
  const walk = (nodes: DocBlock[]): void => {
    for (const n of nodes) {
      const t = extractText(n.content).trim()
      if (t) out.push(t)
      if (n.children.length) walk(n.children)
    }
  }
  walk(doc)
  return out.join('\n')
}

/** The document a brand-new page starts with: one empty paragraph. */
export function emptyDoc(): DocBlock[] {
  return []
}

// ── block queries ───────────────────────────────────────────────────────────

export function liveBlocks(tx: Tx, pageId: string): Promise<BlockRow[]> {
  return tx
    .select()
    .from(blocks)
    .where(and(eq(blocks.pageId, pageId), isNull(blocks.deletedAt)))
    .orderBy(asc(blocks.parentId), asc(blocks.position))
}

export interface Materialized {
  doc: DocBlock[]
  plainText: string
  blockCount: number
  rows: BlockRow[]
}

export async function materialize(tx: Tx, pageId: string): Promise<Materialized> {
  const rows = await liveBlocks(tx, pageId)
  const doc = buildTree(rows)
  return { doc, plainText: docPlainText(doc), blockCount: rows.length, rows }
}

// ── page loaders / tree ─────────────────────────────────────────────────────

export async function loadPage(workspaceId: string, id: string, opts: { archived?: boolean } = {}): Promise<PageRow> {
  const [row] = await db
    .select()
    .from(pages)
    .where(and(eq(pages.id, id), eq(pages.workspaceId, workspaceId)))
  if (!row) throw errors.notFound('page', id)
  if (row.archivedAt && !opts.archived) throw errors.notFound('page', id)
  return row
}

/** Root → page chain, for the header breadcrumb. Bounded by PAGE_MAX_DEPTH. */
export async function breadcrumb(workspaceId: string, page: PageRow): Promise<Array<{ id: string; title: string; icon: unknown }>> {
  const trail: Array<{ id: string; title: string; icon: unknown }> = []
  let current: PageRow | undefined = page
  const seen = new Set<string>()
  while (current && trail.length < PAGE_MAX_DEPTH) {
    if (seen.has(current.id)) break // defensive: a cycle would otherwise hang the request
    seen.add(current.id)
    trail.unshift({ id: current.id, title: current.title, icon: current.icon })
    if (!current.parentId) break
    const [parent] = await db
      .select()
      .from(pages)
      .where(and(eq(pages.id, current.parentId), eq(pages.workspaceId, workspaceId)))
    current = parent
  }
  return trail
}

/** True when `candidateParentId` is `pageId` itself or one of its descendants. */
export async function isDescendantOf(workspaceId: string, pageId: string, candidateParentId: string): Promise<boolean> {
  if (pageId === candidateParentId) return true
  const rows = await db.execute<{ id: string }>(raw`
    WITH RECURSIVE sub AS (
      SELECT id FROM ibrahim.pages WHERE parent_id = ${pageId} AND workspace_id = ${workspaceId}
      UNION ALL
      SELECT p.id FROM ibrahim.pages p JOIN sub ON p.parent_id = sub.id WHERE p.workspace_id = ${workspaceId}
    )
    SELECT id FROM sub WHERE id = ${candidateParentId} LIMIT 1
  `)
  return rowsOf(rows).length > 0
}

export async function depthOf(workspaceId: string, parentId: string | null): Promise<number> {
  if (!parentId) return 0
  const rows = await db.execute<{ depth: number; [k: string]: unknown }>(raw`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, 1 AS depth FROM ibrahim.pages
        WHERE id = ${parentId} AND workspace_id = ${workspaceId}
      UNION ALL
      SELECT p.id, p.parent_id, up.depth + 1 FROM ibrahim.pages p JOIN up ON p.id = up.parent_id
        WHERE p.workspace_id = ${workspaceId} AND up.depth < ${PAGE_MAX_DEPTH + 1}
    )
    SELECT max(depth)::int AS depth FROM up
  `)
  return rowsOf<{ depth: number | null }>(rows)[0]?.depth ?? 0
}

/**
 * postgres-js returns the rows array directly; other drivers wrap them in
 * `{ rows }`. Normalize so `db.execute` results are safe to index.
 */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  const wrapped = result as { rows?: T[] } | null
  return wrapped?.rows ?? []
}

// ── page positions ──────────────────────────────────────────────────────────

/**
 * Fractional key for a page among its siblings. Unlike blocks (where the client
 * owns positions because only it knows the full ordering), page moves are
 * one-at-a-time and anchor-based, so the server computes the key.
 */
export async function positionForSibling(
  workspaceId: string,
  parentId: string | null,
  anchor: { beforeId?: string; afterId?: string },
): Promise<string> {
  // archived siblings are included on purpose: they still hold their keys under
  // the (parent_id, position) unique index, so a key minted between live pages
  // only could collide with a trashed one — and a restore must find its slot free
  const siblings = await db
    .select({ id: pages.id, position: pages.position })
    .from(pages)
    .where(
      and(
        eq(pages.workspaceId, workspaceId),
        parentId === null ? isNull(pages.parentId) : eq(pages.parentId, parentId),
      ),
    )
  siblings.sort(byPosition)

  // `beforeId`/`afterId` name the neighbour the new page goes *before* / *after*
  const at = anchor.beforeId
    ? siblings.findIndex((s) => s.id === anchor.beforeId)
    : anchor.afterId
      ? siblings.findIndex((s) => s.id === anchor.afterId) + 1
      : siblings.length
  const index = at < 0 ? siblings.length : at

  const left = index === 0 ? null : (siblings[index - 1]?.position ?? null)
  const right = index >= siblings.length ? null : (siblings[index]?.position ?? null)
  return generateKeyBetween(left, right)
}

/** Re-key a page sibling group after a collision or key-length blowup. */
export async function rebalancePageSiblings(workspaceId: string, parentId: string | null): Promise<void> {
  const siblings = await db
    .select({ id: pages.id, position: pages.position })
    .from(pages)
    .where(
      and(
        eq(pages.workspaceId, workspaceId),
        parentId === null ? isNull(pages.parentId) : eq(pages.parentId, parentId),
      ),
    )
  siblings.sort(byPosition)
  const keys = rekeyGroup(siblings.length)
  for (const [i, s] of siblings.entries()) {
    await db.update(pages).set({ position: keys[i]! }).where(eq(pages.id, s.id))
  }
}

// ── snapshots ───────────────────────────────────────────────────────────────

export interface SnapshotInput {
  workspaceId: string
  pageId: string
  version: number
  kind: 'auto' | 'manual' | 'restore'
  label?: string | null
  title: string
  icon: unknown
  cover: unknown
  doc: unknown
  plainText: string
  blockCount: number
  actorId: string
}

export async function latestVersion(tx: Tx, pageId: string): Promise<PageVersionRow | undefined> {
  const rows = await tx
    .select()
    .from(pageVersions)
    .where(eq(pageVersions.pageId, pageId))
    .orderBy(desc(pageVersions.version))
    .limit(1)
  return rows[0]
}

/**
 * Coalescing policy: snapshot on the first save, whenever the author changes,
 * or once PAGE_SNAPSHOT_INTERVAL_MS has elapsed. The author-switch rule is what
 * makes the history usable for blame — otherwise one long editing session
 * swallows everyone else's edits.
 */
export function shouldSnapshot(last: PageVersionRow | undefined, actorId: string, nowMs: number): boolean {
  if (!last) return true
  if (last.createdBy !== actorId) return true
  return nowMs - Date.parse(last.createdAt) > config.PAGE_SNAPSHOT_INTERVAL_MS
}

export async function insertSnapshot(tx: Tx, input: SnapshotInput): Promise<PageVersionRow> {
  const [row] = await tx
    .insert(pageVersions)
    .values({
      workspaceId: input.workspaceId,
      pageId: input.pageId,
      version: input.version,
      kind: input.kind,
      label: input.label ?? null,
      title: input.title,
      icon: input.icon ?? null,
      cover: input.cover ?? null,
      doc: input.doc,
      plainText: input.plainText,
      blockCount: input.blockCount,
      createdBy: input.actorId,
    })
    .returning()
  if (!row) throw errors.internal('page version insert failed')
  return row
}

/** Keep every manual/restore snapshot; keep the newest PAGE_VERSION_KEEP autos. */
export async function pruneVersions(tx: Tx, pageId: string): Promise<void> {
  await tx.execute(raw`
    DELETE FROM ibrahim.page_versions
    WHERE page_id = ${pageId}
      AND kind = 'auto'
      AND id NOT IN (
        SELECT id FROM ibrahim.page_versions
        WHERE page_id = ${pageId} AND kind = 'auto'
        ORDER BY version DESC
        LIMIT ${config.PAGE_VERSION_KEEP}
      )
  `)
}

// ── search ──────────────────────────────────────────────────────────────────

export interface PageSearchHit {
  id: string
  title: string
  icon: unknown
  parentId: string | null
  snippet: string
  score: number
  updatedAt: string
  /** drizzle's execute<T> requires an index signature on the row type */
  [k: string]: unknown
}

/**
 * Postgres full-text search over the `search_tsv` generated column.
 *
 * Two query shapes: a single bare token becomes a prefix match (`roa:*`) so the
 * quick switcher hits "Quarterly Roadmap" after three characters; anything else
 * goes through `websearch_to_tsquery`. Config is 'simple' — no stemming, which
 * keeps mixed-language content and the prefix path predictable.
 *
 * `snippet` contains `<mark>` delimiters and nothing else: `plain_text` is
 * derived from block content by `extractText`, which emits text nodes only, so
 * there is no caller-supplied markup to escape. Clients must still render it by
 * splitting on the markers, never with innerHTML.
 */
export async function searchPages(
  workspaceId: string,
  args: { q: string; limit: number; parentId?: string; includeArchived: boolean },
): Promise<PageSearchHit[]> {
  const term = args.q.trim()
  if (!term) return []
  const singleToken = !/\s/.test(term) && !/[:&|!()'"]/.test(term)
  const tsquery = singleToken
    ? raw`to_tsquery('simple', quote_literal(${term}) || ':*')`
    : raw`websearch_to_tsquery('simple', ${term})`

  const result = await db.execute<PageSearchHit>(raw`
    WITH q AS (SELECT ${tsquery} AS tsq)
    SELECT p.id,
           p.title,
           p.icon,
           p.parent_id AS "parentId",
           ts_rank_cd(p.search_tsv, q.tsq) AS score,
           ts_headline('simple', left(p.plain_text, 8000), q.tsq,
                       'StartSel=<mark>,StopSel=</mark>,MaxFragments=2,FragmentDelimiter= … ') AS snippet,
           p.updated_at AS "updatedAt"
    FROM ibrahim.pages p, q
    WHERE p.workspace_id = ${workspaceId}
      AND ${args.includeArchived ? raw`TRUE` : raw`p.archived_at IS NULL`}
      AND ${args.parentId ? raw`p.parent_id = ${args.parentId}` : raw`TRUE`}
      AND p.search_tsv @@ q.tsq
    ORDER BY score DESC, p.updated_at DESC
    LIMIT ${args.limit}
  `)
  return rowsOf<PageSearchHit>(result)
}

// ── attachment tokens ───────────────────────────────────────────────────────

/**
 * Attachment URLs must authenticate themselves: the session cookie is
 * `sameSite: 'lax'`, so a cross-origin `<img src>` from the frontend origin
 * never carries it. Same HMAC construction as RealtimeHub.createTicket.
 *
 * The token is long-lived (30d default) because it is persisted inside block
 * props; the *S3* signature behind it is short-lived and re-minted per request.
 */
export function signAttachmentToken(attachmentId: string, workspaceId: string, ttlSeconds?: number): string {
  const exp = Math.floor(Date.now() / 1000) + (ttlSeconds ?? config.PAGE_ATTACHMENT_TOKEN_TTL_SECONDS)
  const body = Buffer.from(JSON.stringify({ a: attachmentId, w: workspaceId, exp })).toString('base64url')
  return `${body}.${hmac(body)}`
}

export function verifyAttachmentToken(token: string): { attachmentId: string; workspaceId: string } | null {
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = hmac(body)
  if (sig.length !== expected.length) return null
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (typeof parsed.a !== 'string' || typeof parsed.w !== 'string' || typeof parsed.exp !== 'number') return null
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null
    return { attachmentId: parsed.a, workspaceId: parsed.w }
  } catch {
    return null
  }
}

function hmac(body: string): string {
  return createHmac('sha256', config.COOKIE_SECRET).update(body).digest('base64url')
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'])
const DOC_EXTENSIONS = new Set(['pdf', 'csv', 'txt', 'md', 'json', 'zip', 'xlsx', 'docx', 'pptx'])

export function checkAttachmentType(filename: string, contentType: string): { kind: 'image' | 'file'; ext: string } {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  const isImage = IMAGE_EXTENSIONS.has(ext) || contentType.startsWith('image/')
  if (!isImage && !DOC_EXTENSIONS.has(ext)) {
    throw errors.badRequest('unsupported_file_type', `"${filename}" (${contentType}) is not a supported attachment`, {
      allowedExtensions: [...IMAGE_EXTENSIONS, ...DOC_EXTENSIONS],
    })
  }
  return { kind: isImage ? 'image' : 'file', ext }
}

/**
 * SVG is served as a download, never inline: an inline SVG from the API origin
 * executes script in that origin's context (stored XSS). Everything else may
 * render inline so images work in `<img>`.
 */
export const forceDownload = (filename: string): boolean =>
  (filename.split('.').pop()?.toLowerCase() ?? '') === 'svg'

export const attachmentKey = (workspaceId: string, pageId: string, attachmentId: string, filename: string): string =>
  `page-attachments/${workspaceId}/${pageId}/${attachmentId}/${filename}`

// ── serializers ─────────────────────────────────────────────────────────────

export interface PageSummary {
  id: string
  workspaceId: string
  parentId: string | null
  position: string
  title: string
  icon: unknown
  cover: unknown
  properties: unknown
  version: number
  blockCount: number
  archivedAt: string | null
  createdBy: string | null
  lastEditedBy: string | null
  createdAt: string
  updatedAt: string
}

export function serializePage(row: PageRow): PageSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    parentId: row.parentId,
    position: row.position,
    title: row.title,
    icon: row.icon,
    cover: row.cover,
    properties: row.properties,
    version: row.version,
    blockCount: row.blockCount,
    archivedAt: row.archivedAt,
    createdBy: row.createdBy,
    lastEditedBy: row.lastEditedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function serializeBlock(row: BlockRow): {
  id: string
  parentId: string | null
  type: string
  props: unknown
  content: unknown
  position: string
} {
  return {
    id: row.id,
    parentId: row.parentId,
    type: row.type,
    props: row.props,
    content: row.content,
    position: row.position,
  }
}

export function serializeVersion(row: PageVersionRow, includeDoc = false): Record<string, unknown> {
  const base = {
    id: row.id,
    pageId: row.pageId,
    version: row.version,
    kind: row.kind,
    label: row.label,
    title: row.title,
    icon: row.icon,
    cover: row.cover,
    blockCount: row.blockCount,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
  return includeDoc ? { ...base, doc: row.doc, plainText: row.plainText } : base
}

export function serializeAttachment(row: AttachmentRow, url: string): Record<string, unknown> {
  return {
    id: row.id,
    pageId: row.pageId,
    blockId: row.blockId,
    filename: row.filename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    kind: row.kind,
    url,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  }
}
