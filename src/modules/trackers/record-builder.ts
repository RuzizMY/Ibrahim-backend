import { and, desc, eq, ne } from 'drizzle-orm'
import { webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { COMMIT_TOKEN_G } from '../support/commit-tokens.js'
import type { CaseRow } from '../support/service.js'
import { heading, link, para, t, type Block, type Inline, type NeutralDoc } from './neutral-doc.js'
import type { CaseRef, RecordDraft } from './provider.js'

/**
 * TRACKER_SYNC.md §4 — case → RecordDraft, the same for every provider.
 *
 * What goes in is what an engineer opening the issue needs to start: what broke,
 * how bad, and where to look in Ibrahim. What stays out is the customer
 * conversation and any evidence payload — the tracker is internal, but it is
 * shared wider than the case, and the link back is enough to reach the rest.
 */

const LINKED_MAX = 15
const TYPE_LABEL: Record<string, string> = {
  ticket: 'Ticket',
  incident: 'Incident',
  problem: 'Problem',
  service_request: 'Service request',
  question: 'Question',
  bug: 'Bug',
  security: 'Security',
}

export const caseNumberLabel = (n: number) => `SUP-${n}`

export function caseRefOf(row: CaseRow): CaseRef {
  return { caseId: row.id, caseNumber: row.number, caseUrl: `${webUrl()}/support/cases/${row.id}` }
}

type LinkRow = typeof supportCaseLinks.$inferSelect

/** absolute URL for a snapshot: a provider URL as is, an internal route on the web app */
function hrefOf(data: Record<string, unknown>): string | null {
  const url = typeof data.url === 'string' ? data.url : ''
  if (/^https?:\/\//.test(url)) return url
  const href = typeof data.href === 'string' ? data.href : ''
  if (href.startsWith('/')) return `${webUrl()}${href}`
  return null
}

/**
 * Text with `[[commit:…]]` tokens → inline runs, each token a short-sha link.
 *
 * This is the one place a token is RENDERED rather than stripped: a tracker is an
 * internal destination, so the reference is useful there. The four outbound strip
 * points in the support module are untouched by this.
 */
export function inlineWithCommits(text: string, commits: Map<string, { shortSha: string; url: string | null }>): Inline[] {
  const out: Inline[] = []
  let last = 0
  for (const m of text.matchAll(COMMIT_TOKEN_G)) {
    const at = m.index ?? 0
    if (at > last) out.push(t(text.slice(last, at)))
    const targetId = `${m[1]!.toLowerCase()}:${m[2]!.toLowerCase()}`
    const known = commits.get(targetId)
    const short = known?.shortSha ?? m[2]!.slice(0, 7)
    out.push(known?.url ? link(short, known.url) : t(short, { code: true }))
    last = at + m[0].length
  }
  if (last < text.length) out.push(t(text.slice(last)))
  return out
}

export function textBlocks(text: string, commits: Map<string, { shortSha: string; url: string | null }>): Block[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ type: 'paragraph', content: inlineWithCommits(p, commits) }) as Block)
}

export function linkLine(l: LinkRow): Inline[] {
  const data = (l.data ?? {}) as Record<string, unknown>
  const title =
    typeof data.title === 'string' && data.title
      ? data.title
      : typeof data.ruleName === 'string'
        ? `Alert "${data.ruleName}"`
        : `${l.targetType} ${l.targetId.slice(0, 12)}`
  const href = hrefOf(data)
  const kind = l.kind === 'related' ? '' : ` (${l.kind.replace(/_/g, ' ')})`
  return [t(`${l.targetType}${kind}: `, { bold: true }), href ? link(title, href) : t(title)]
}

export async function buildRecordDraft(
  row: CaseRow,
  opts: { title?: string; fields?: Record<string, unknown> } = {},
): Promise<RecordDraft> {
  const ref = caseRefOf(row)
  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(
      and(
        eq(supportCaseLinks.caseId, row.id),
        eq(supportCaseLinks.workspaceId, row.workspaceId),
        // a tracker record never lists the other trackers — that is our bookkeeping
        ne(supportCaseLinks.targetType, 'tracker'),
      ),
    )
    .orderBy(desc(supportCaseLinks.createdAt))
    .limit(50)

  const commits = new Map<string, { shortSha: string; url: string | null }>()
  for (const l of links) {
    if (l.targetType !== 'commit') continue
    const d = (l.data ?? {}) as Record<string, unknown>
    commits.set(l.targetId.toLowerCase(), {
      shortSha: typeof d.shortSha === 'string' ? d.shortSha : (l.targetId.split(':')[1] ?? '').slice(0, 7),
      url: typeof d.url === 'string' && d.url ? d.url : null,
    })
  }

  const blocks: Block[] = [
    para(t('Opened from Ibrahim case '), link(caseNumberLabel(row.number), ref.caseUrl), t('.')),
    {
      type: 'bullets',
      items: [
        [t('Type: ', { bold: true }), t(TYPE_LABEL[row.type] ?? row.type)],
        [t('Priority: ', { bold: true }), t(row.priority)],
        [t('Severity: ', { bold: true }), t(row.severity)],
        [t('Status in Ibrahim: ', { bold: true }), t(row.status.replace(/_/g, ' '))],
      ],
    },
  ]

  const description = textBlocks(row.description ?? '', commits)
  if (description.length) blocks.push(heading('Description'), ...description)

  const resolution = textBlocks(row.resolutionSummary ?? '', commits)
  if (resolution.length) blocks.push(heading('Resolution notes'), ...resolution)

  const shown = links.slice(0, LINKED_MAX)
  if (shown.length) {
    blocks.push(heading('Linked in Ibrahim'), { type: 'bullets', items: shown.map(linkLine) })
    if (links.length > LINKED_MAX) blocks.push(para(t(`…and ${links.length - LINKED_MAX} more on the case.`)))
  }

  blocks.push(
    { type: 'divider' },
    para(t('The customer conversation and technical evidence stay on the case in Ibrahim: '), link(ref.caseUrl, ref.caseUrl)),
  )

  const body: NeutralDoc = { blocks }
  return {
    title: opts.title?.trim() || row.title,
    body,
    priority: (['P1', 'P2', 'P3', 'P4'].includes(row.priority) ? row.priority : 'P3') as RecordDraft['priority'],
    caseRef: ref,
    severity: row.severity,
    openedAt: new Date(row.createdAt).toISOString(),
    fields: opts.fields ?? {},
  }
}

/**
 * An internal note → the comment a tracker receives. Says who wrote it and on
 * which case, because in the tracker every synced comment is authored by the one
 * connector account. Commit tokens render as links here, as they do in a body.
 */
export async function buildNoteDoc(row: CaseRow, note: { authorName: string; body: string }): Promise<NeutralDoc> {
  const ref = caseRefOf(row)
  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, row.id), eq(supportCaseLinks.workspaceId, row.workspaceId), eq(supportCaseLinks.targetType, 'commit')))
    .limit(50)
  const commits = new Map<string, { shortSha: string; url: string | null }>()
  for (const l of links) {
    const d = (l.data ?? {}) as Record<string, unknown>
    commits.set(l.targetId.toLowerCase(), {
      shortSha: typeof d.shortSha === 'string' ? d.shortSha : (l.targetId.split(':')[1] ?? '').slice(0, 7),
      url: typeof d.url === 'string' && d.url ? d.url : null,
    })
  }
  return {
    blocks: [
      para(t(`${note.authorName || 'Someone'} on `, { bold: true }), link(caseNumberLabel(row.number), ref.caseUrl), t(':', { bold: true })),
      ...textBlocks(note.body, commits),
    ],
  }
}

/** A NeutralDoc as plain text with links written out — for trackers whose comments are plain. */
export function docToCommentText(doc: NeutralDoc): string {
  const inline = (xs: Inline[]) => xs.map((x) => (x.type === 'link' && x.text !== x.href ? `${x.text} (${x.href})` : x.text)).join('')
  return doc.blocks
    .map((b) => {
      switch (b.type) {
        case 'heading':
        case 'paragraph':
          return inline(b.content)
        case 'bullets':
          return b.items.map((i) => `- ${inline(i)}`).join('\n')
        case 'code':
          return b.text
        case 'divider':
          return '---'
        case 'todo':
          return b.items.map((i) => `[${i.checked ? 'x' : ' '}] ${inline(i.content)}`).join('\n')
        case 'callout':
          return inline(b.content)
      }
    })
    .join('\n\n')
}
