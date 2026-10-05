import { and, asc, eq, inArray, notInArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { supportCaseEvents, supportCaseLinks, supportCaseMessages, supportCaseTasks, supportCustomers } from '../../db/schema/support.js'
import { callout, heading, link, para, t, type Block, type Inline, type NeutralDoc } from '../trackers/neutral-doc.js'
import { caseNumberLabel, caseRefOf, linkLine, textBlocks } from '../trackers/record-builder.js'
import { redactString } from './redact.js'
import type { CaseRow } from './service.js'

/**
 * NOTION.md §8.2 — case → postmortem, as a NeutralDoc.
 *
 * A postmortem page is shared wider than the case it came from, so this file is a
 * list of what is SAFE to say, not a filter over everything the case holds:
 *
 *   - the customer conversation is never read here — there is no query for it;
 *   - evidence payloads (browser diagnostics, request bodies) are never read here;
 *   - the customer is named only when the connector opted in, and then by name only;
 *   - internal notes appear only when the connector opted in;
 *   - every string that does go in passes `redactString`.
 *
 * And one thing is never GENERATED: the root cause. An AI summary keeps its
 * FACT / INFERENCE / RECOMMENDATION labels and is marked as generated; the root
 * cause is left empty for the team, because a generated one gets believed.
 */

export interface PostmortemOptions {
  includeInternalNotes: boolean
  includeCustomerName: boolean
}

export interface Postmortem {
  title: string
  doc: NeutralDoc
  facts: { caseNumber: string; caseUrl: string; severity: string; openedAt: string; resolvedAt: string | null }
}

const FINISHED = ['resolved', 'closed', 'cancelled']
const TIMELINE_MAX = 120
const NOTE_CLIP = 600

/** timeline rows worth a reader's time — status, alerts, deploys, trackers, automation. Never `message.added`. */
const TIMELINE_TYPES = [
  'case.created',
  'case.status_changed',
  'case.priority_changed',
  'case.severity_changed',
  'case.reopened',
  'case.linked',
  'sla.breached',
  'alert.refired',
  'alert.resolved',
  'workflow.started',
  'tracker.created',
  'tracker.linked',
  'tracker.status',
  'tracker.deleted',
]
/** link kinds listed as evidence — a tracker row is bookkeeping, a document is the postmortem itself */
const NOT_EVIDENCE = ['tracker', 'document', 'case']

const when = (iso: string | null | undefined): string => {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'
}

function duration(fromIso: string, toIso: string): string {
  const mins = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000))
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  return [d ? `${d}d` : '', h ? `${h}h` : '', `${m}m`].filter(Boolean).join(' ')
}

const fact = (label: string, value: string): Inline[] => [t(`${label}: `, { bold: true }), t(value)]

function clock(label: string, dueAt: string | null, metAt: string | null, breachedAt: string | null): Inline[] | null {
  if (!dueAt) return null
  const state = breachedAt ? `breached (due ${when(dueAt)})` : metAt ? `met at ${when(metAt)} (due ${when(dueAt)})` : `due ${when(dueAt)}`
  return fact(label, state)
}

/** Every string a reader sees goes through the redactor. A link's href is left alone — it is ours. */
function redactDoc(doc: NeutralDoc): NeutralDoc {
  const inline = (xs: Inline[]): Inline[] => xs.map((x) => ({ ...x, text: redactString(x.text) }))
  return {
    blocks: doc.blocks.map((b): Block => {
      switch (b.type) {
        case 'heading':
        case 'paragraph':
        case 'callout':
          return { ...b, content: inline(b.content) }
        case 'bullets':
          return { ...b, items: b.items.map(inline) }
        case 'todo':
          return { ...b, items: b.items.map((i) => ({ ...i, content: inline(i.content) })) }
        case 'code':
          return { ...b, text: redactString(b.text) }
        case 'divider':
          return b
      }
    }),
  }
}

export async function buildPostmortem(row: CaseRow, opts: PostmortemOptions): Promise<Postmortem> {
  const ref = caseRefOf(row)
  const number = caseNumberLabel(row.number)
  const open = !FINISHED.includes(row.status)
  const scope = (caseCol: any, wsCol: any) => and(eq(caseCol, row.id), eq(wsCol, row.workspaceId))

  const links = await db
    .select()
    .from(supportCaseLinks)
    .where(and(scope(supportCaseLinks.caseId, supportCaseLinks.workspaceId), notInArray(supportCaseLinks.targetType, NOT_EVIDENCE)))
    .orderBy(asc(supportCaseLinks.createdAt))
    .limit(60)
  const commits = new Map<string, { shortSha: string; url: string | null }>()
  for (const l of links) {
    if (l.targetType !== 'commit') continue
    const d = (l.data ?? {}) as Record<string, unknown>
    commits.set(l.targetId.toLowerCase(), {
      shortSha: typeof d.shortSha === 'string' ? d.shortSha : (l.targetId.split(':')[1] ?? '').slice(0, 7),
      url: typeof d.url === 'string' && d.url ? d.url : null,
    })
  }

  const blocks: Block[] = []
  if (open) blocks.push(callout(t('Draft: incident still open. ', { bold: true }), t('This page was published before the case was resolved and will change.')))

  // ── Summary ──
  blocks.push(heading('Summary', 2))
  const written = textBlocks(row.resolutionSummary ?? '', commits)
  const ai = ((row.metadata ?? {}) as { ai?: { summary?: { summary?: string; facts?: string[]; inferences?: string[]; recommendations?: string[] } } }).ai?.summary
  if (written.length) blocks.push(...written)
  else if (ai?.summary) {
    blocks.push(callout(t('Generated by AI from the case record. ', { bold: true }), t('Not a conclusion a person reached — check it before relying on it.')))
    blocks.push(para(t(ai.summary)))
    for (const [label, items] of [['FACT', ai.facts], ['INFERENCE', ai.inferences], ['RECOMMENDATION', ai.recommendations]] as const) {
      for (const item of items ?? []) blocks.push(callout(t(`${label} — `, { bold: true }), t(item)))
    }
  } else blocks.push(para(t('No summary has been written yet.')))

  // ── Impact — computed, never generated ──
  const impact: Inline[][] = [fact('Severity', row.severity), fact('Priority', row.priority), fact('Opened', when(row.createdAt))]
  impact.push(fact('Resolved', row.resolvedAt ? when(row.resolvedAt) : 'not yet'))
  if (row.resolvedAt) impact.push(fact('Time to resolve', duration(row.createdAt, row.resolvedAt)))
  for (const line of [
    clock('First response', row.firstResponseDueAt, row.firstResponseAt, row.firstResponseBreachedAt),
    clock('Resolution target', row.resolutionDueAt, row.resolvedAt, row.resolutionBreachedAt),
  ]) {
    if (line) impact.push(line)
  }
  const affected = links.filter((l) => l.targetType === 'service' || l.targetType === 'application')
  if (affected.length) impact.push(fact('Affected', affected.map((l) => String(((l.data ?? {}) as Record<string, unknown>).title ?? l.targetId)).join(', ')))
  if (opts.includeCustomerName && row.customerId) {
    const [customer] = await db
      .select({ name: supportCustomers.name })
      .from(supportCustomers)
      .where(and(eq(supportCustomers.id, row.customerId), eq(supportCustomers.workspaceId, row.workspaceId)))
      .limit(1)
    // the name and nothing else — no email, no contact, no company record
    if (customer?.name) impact.push(fact('Customer', customer.name))
  }
  blocks.push(heading('Impact', 2), { type: 'bullets', items: impact })

  // ── Timeline ──
  const events = await db
    .select()
    .from(supportCaseEvents)
    .where(and(scope(supportCaseEvents.caseId, supportCaseEvents.workspaceId), inArray(supportCaseEvents.type, TIMELINE_TYPES)))
    .orderBy(asc(supportCaseEvents.createdAt))
    .limit(TIMELINE_MAX)
  const entries: Array<{ at: string; line: Inline[] }> = events.map((e) => ({ at: e.createdAt, line: [t(`${when(e.createdAt)} — `, { code: false }), t(e.message || e.type)] }))
  if (opts.includeInternalNotes) {
    // internal notes only — the WHERE names the direction, so a customer message cannot arrive here
    const notes = await db
      .select()
      .from(supportCaseMessages)
      .where(and(scope(supportCaseMessages.caseId, supportCaseMessages.workspaceId), eq(supportCaseMessages.direction, 'internal')))
      .orderBy(asc(supportCaseMessages.createdAt))
      .limit(TIMELINE_MAX)
    for (const n of notes) {
      const body = n.body.length > NOTE_CLIP ? `${n.body.slice(0, NOTE_CLIP)}…` : n.body
      entries.push({ at: n.createdAt, line: [t(`${when(n.createdAt)} — `), t(`Note (${n.authorName || n.authorType}): `, { bold: true }), ...textBlocks(body.replace(/\n+/g, ' '), commits).flatMap((b) => (b.type === 'paragraph' ? b.content : []))] })
    }
    entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  }
  blocks.push(heading('Timeline', 2))
  blocks.push(entries.length ? { type: 'bullets', items: entries.slice(0, TIMELINE_MAX).map((e) => e.line) } : para(t('Nothing was recorded on the timeline.')))

  // ── Evidence ──
  blocks.push(heading('Evidence', 2))
  const evidence = links.filter((l) => l.targetType !== 'service' && l.targetType !== 'application')
  if (evidence.length) {
    blocks.push({ type: 'bullets', items: evidence.map(linkLine) })
    blocks.push(para(t('Links into Ibrahim need a sign-in. Logs, traces and request details stay on the case.')))
  } else blocks.push(para(t('No alert, deployment, commit or trace was linked to the case.')))

  // ── Root cause — never generated ──
  blocks.push(heading('Root cause', 2), callout(t('To be written by the team. ', { bold: true }), t('Ibrahim leaves this empty on purpose.')))

  // ── Action items ──
  const tasks = await db
    .select()
    .from(supportCaseTasks)
    .where(scope(supportCaseTasks.caseId, supportCaseTasks.workspaceId))
    .orderBy(asc(supportCaseTasks.createdAt))
    .limit(100)
  const live = tasks.filter((x) => x.status !== 'cancelled')
  blocks.push(heading('Action items', 2))
  blocks.push(live.length ? { type: 'todo', items: live.map((x) => ({ checked: x.status === 'done', content: [t(x.title)] })) } : para(t('No action items were recorded.')))

  blocks.push({ type: 'divider' }, para(t('Published from Ibrahim · '), link(number, ref.caseUrl), t(` · ${when(new Date().toISOString())}`)))

  return {
    title: redactString(`Postmortem — ${number} ${row.title}`).slice(0, 300),
    doc: redactDoc({ blocks }),
    facts: { caseNumber: number, caseUrl: ref.caseUrl, severity: row.severity, openedAt: new Date(row.createdAt).toISOString(), resolvedAt: row.resolvedAt ? new Date(row.resolvedAt).toISOString() : null },
  }
}
