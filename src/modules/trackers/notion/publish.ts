import type { NeutralDoc } from '../neutral-doc.js'
import { callout, t } from '../neutral-doc.js'
import { TrackerError, type TrackerConn } from '../provider.js'
import { notionRequest } from './client.js'
import { parsePageRef } from './provider.js'
import { batches, plainText, richText, toBlocks, RICH_TEXT_MAX } from './render.js'
import { findOption, normalizeId, parseRolesConfig, resolveRoles, type NotionDataSource } from './roles.js'

/**
 * NOTION.md §8 — write a postmortem as a Notion page, and re-publish it.
 *
 * A published page is SHARED GROUND: people add to it in Notion afterwards. So a
 * re-publish removes only the blocks this integration wrote — a block must be both
 * created by our bot AND one of the ids we stored — and never touches a block a
 * person added, even one they pasted from ours.
 */

export interface PublishInput {
  title: string
  doc: NeutralDoc
  facts: { caseNumber: string; caseUrl: string; severity: string; openedAt: string }
  /** the page a previous publish wrote, when there was one */
  existing?: { pageId: string; blockIds: string[] }
}

export interface PublishResult {
  pageId: string
  url: string
  blockIds: string[]
  /** false = the existing page was updated in place */
  created: boolean
  /** blocks people added, left where they were */
  keptHumanBlocks: number
}

interface Page {
  id: string
  url?: string
  archived?: boolean
  in_trash?: boolean
  created_time?: string
  created_by?: { id?: string }
}
interface ChildBlock {
  id: string
  type?: string
  created_time?: string
  created_by?: { id?: string }
  child_page?: { title?: string }
}
interface List<T> {
  results?: T[]
  has_more?: boolean
  next_cursor?: string | null
}

/** a create that timed out on the way back is looked for this far back before a second page is made */
const RECENT_MS = 5 * 60_000

type Parent = { kind: 'page'; pageId: string } | { kind: 'data_source'; ds: NotionDataSource }

/** A Notion link or id → the dashed id, for a page OR a database link (their URLs have the same shape). */
function parentId(c: TrackerConn): string {
  const raw = c.config.postmortemParent?.trim()
  if (!raw) {
    throw new TrackerError('notion_postmortem_parent', 'This Notion connector has no postmortem destination — set a parent page or database on the connector')
  }
  return normalizeId(raw) ?? parsePageRef(raw)
}

async function resolveParent(c: TrackerConn): Promise<Parent> {
  const id = parentId(c)
  if ((c.config.postmortemParentKind ?? 'page') === 'page') return { kind: 'page', pageId: id }
  // A database LINK names the database, and rows live in its data source (§2.2):
  // try the id as a data source, then as a database with exactly one inside it.
  let ds = await notionRequest<NotionDataSource | null>(c, { path: `/data_sources/${id}`, allow404: true })
  if (!ds) {
    const dbRow = await notionRequest<{ data_sources?: Array<{ id: string }> } | null>(c, { path: `/databases/${id}`, allow404: true })
    const first = dbRow?.data_sources?.[0]?.id
    if (first) ds = await notionRequest<NotionDataSource | null>(c, { path: `/data_sources/${first}`, allow404: true })
  }
  if (!ds) {
    throw new TrackerError('notion_postmortem_parent', 'The postmortem database is not shared with this integration (••• → Connections), or no longer exists', 404)
  }
  return { kind: 'data_source', ds }
}

const titleText = (title: string) => richText([{ type: 'text', text: title.slice(0, RICH_TEXT_MAX) }])

/** Page properties for the parent's shape. In a database, only roles the schema really has are written. */
function propertiesFor(c: TrackerConn, parent: Parent, input: PublishInput): Record<string, unknown> {
  if (parent.kind === 'page') return { title: { title: titleText(input.title) } }
  const roles = resolveRoles(parent.ds, parseRolesConfig(c.config.roles)[parent.ds.id])
  const props: Record<string, unknown> = { [roles.title.name]: { title: titleText(input.title) } }
  if (roles.props.caseLink) props[roles.props.caseLink.name] = { url: input.facts.caseUrl }
  if (roles.props.opened) props[roles.props.opened.name] = { date: { start: input.facts.openedAt } }
  if (roles.props.caseNumber) props[roles.props.caseNumber.name] = { rich_text: richText([{ type: 'text', text: input.facts.caseNumber }]) }
  const sev = roles.props.severity
  const option = sev?.type === 'select' ? findOption(sev.select?.options ?? [], input.facts.severity) : undefined
  if (sev && option) props[sev.name] = { select: { name: option.name } }
  return props
}

async function children(c: TrackerConn, blockId: string): Promise<ChildBlock[]> {
  const out: ChildBlock[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const res = await notionRequest<List<ChildBlock>>(c, { path: `/blocks/${blockId}/children`, query: { page_size: 100, start_cursor: cursor } })
    out.push(...(res.results ?? []))
    if (!res.has_more || !res.next_cursor) break
    cursor = res.next_cursor
  }
  return out
}

async function append(c: TrackerConn, pageId: string, doc: NeutralDoc): Promise<string[]> {
  const ids: string[] = []
  for (const batch of batches(toBlocks(doc))) {
    const res = await notionRequest<List<{ id: string }>>(c, { method: 'PATCH', path: `/blocks/${pageId}/children`, body: { children: batch } })
    ids.push(...(res.results ?? []).map((b) => b.id))
  }
  return ids
}

/**
 * §8.4 — a page we created a moment ago whose answer never arrived. Looked for
 * under the parent by exact title, created by OUR bot, inside the last five minutes.
 */
async function findRecent(c: TrackerConn, parent: Parent, title: string, bot: string): Promise<Page | null> {
  const fresh = (x: { created_time?: string; created_by?: { id?: string } }) =>
    x.created_by?.id === bot && Date.now() - Date.parse(x.created_time ?? '') < RECENT_MS
  if (parent.kind === 'page') {
    const hit = (await children(c, parent.pageId)).find((b) => b.type === 'child_page' && b.child_page?.title === title && fresh(b))
    return hit ? notionRequest<Page | null>(c, { path: `/pages/${hit.id}`, allow404: true }) : null
  }
  const res = await notionRequest<List<Page & { properties?: Record<string, { type: string; title?: unknown }> }>>(c, {
    method: 'POST',
    path: `/data_sources/${parent.ds.id}/query`,
    body: { filter: { property: 'title', title: { equals: title } }, sorts: [{ timestamp: 'created_time', direction: 'descending' }], page_size: 5 },
  })
  return (res.results ?? []).find((p) => !p.archived && !p.in_trash && fresh(p) && plainText(Object.values(p.properties ?? {}).find((x) => x.type === 'title')?.title) === title) ?? null
}

export async function publishPostmortem(c: TrackerConn, input: PublishInput): Promise<PublishResult> {
  const parent = await resolveParent(c)
  const bot = (await notionRequest<{ id: string }>(c, { path: '/users/me' })).id

  let page: Page | null = null
  let ours = new Set(input.existing?.blockIds ?? [])
  if (input.existing) {
    // Deleted in Notion (or no longer shared — Notion answers both the same way):
    // the write-up is published afresh under the parent rather than lost.
    const found = await notionRequest<Page | null>(c, { path: `/pages/${input.existing.pageId}`, allow404: true })
    if (found && !found.archived && !found.in_trash) page = found
  }
  let created = false
  if (!page) {
    const recent = await findRecent(c, parent, input.title, bot)
    if (recent) {
      page = recent
      // nothing was stored for it: everything our bot put there is ours to replace
      ours = new Set((await children(c, recent.id)).filter((b) => b.created_by?.id === bot).map((b) => b.id))
    } else {
      page = await notionRequest<Page>(c, {
        method: 'POST',
        path: '/pages',
        body: {
          parent: parent.kind === 'page' ? { type: 'page_id', page_id: parent.pageId } : { type: 'data_source_id', data_source_id: parent.ds.id },
          properties: propertiesFor(c, parent, input),
        },
      })
      created = true
      ours = new Set()
    }
  }

  let kept = 0
  if (!created) {
    for (const b of await children(c, page.id)) {
      // BOTH checks (§8.3): written by our bot, and one of the blocks we recorded
      if (b.created_by?.id === bot && ours.has(b.id)) await notionRequest(c, { method: 'DELETE', path: `/blocks/${b.id}` })
      else kept++
    }
    await notionRequest(c, { method: 'PATCH', path: `/pages/${page.id}`, body: { properties: propertiesFor(c, parent, input) } })
  }

  // The API appends; it cannot insert above what is already there. So when people
  // added to the page, the fresh write-up lands below their blocks and says so.
  const doc: NeutralDoc =
    kept > 0
      ? { blocks: [callout(t('Re-published from Ibrahim. ', { bold: true }), t('Everything people added to this page was kept, above.')), ...input.doc.blocks] }
      : input.doc
  const blockIds = await append(c, page.id, doc)
  return { pageId: page.id, url: page.url ?? `https://www.notion.so/${page.id.replace(/-/g, '')}`, blockIds, created, keptHumanBlocks: kept }
}
