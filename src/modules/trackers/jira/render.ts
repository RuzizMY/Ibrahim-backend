import type { Block, Inline, NeutralDoc } from '../neutral-doc.js'

/**
 * JIRA.md §2 — the only Jira file that knows either rich-text format.
 *
 * Cloud (REST v3) takes ADF, a JSON tree; Data Center (REST v2) takes wiki markup,
 * a string. Both are built from the same NeutralDoc, so "a link in a bullet" is
 * one decision made twice here rather than a different decision at every caller.
 */

// ─── ADF (Cloud) ─────────────────────────────────────────────────────────────

type AdfNode = Record<string, unknown>

/** ADF refuses an empty text node outright, and a newline inside one is not a line break. */
function adfInline(xs: Inline[]): AdfNode[] {
  const out: AdfNode[] = []
  for (const x of xs) {
    const marks: AdfNode[] = []
    if (x.type === 'link') marks.push({ type: 'link', attrs: { href: x.href } })
    else {
      if (x.bold) marks.push({ type: 'strong' })
      if (x.code) marks.push({ type: 'code' })
    }
    x.text.split('\n').forEach((line, i) => {
      if (i > 0) out.push({ type: 'hardBreak' })
      if (!line) return
      out.push(marks.length ? { type: 'text', text: line, marks } : { type: 'text', text: line })
    })
  }
  return out
}

function adfBlock(b: Block): AdfNode | null {
  switch (b.type) {
    case 'heading':
      return { type: 'heading', attrs: { level: b.level }, content: adfInline(b.content) }
    case 'paragraph': {
      const content = adfInline(b.content)
      return content.length ? { type: 'paragraph', content } : null
    }
    case 'bullets':
      if (b.items.length === 0) return null
      return {
        type: 'bulletList',
        content: b.items.map((item) => ({ type: 'listItem', content: [{ type: 'paragraph', content: adfInline(item) }] })),
      }
    case 'code':
      return b.text ? { type: 'codeBlock', content: [{ type: 'text', text: b.text }] } : null
    case 'divider':
      return { type: 'rule' }
    case 'todo':
      // a plain list with the box written out: ADF task lists need per-item local ids
      if (b.items.length === 0) return null
      return {
        type: 'bulletList',
        content: b.items.map((i) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: adfInline([{ type: 'text', text: i.checked ? '[x] ' : '[ ] ' }, ...i.content]) }],
        })),
      }
    case 'callout': {
      const content = adfInline(b.content)
      return content.length ? { type: 'panel', attrs: { panelType: 'note' }, content: [{ type: 'paragraph', content }] } : null
    }
  }
}

export function toAdf(doc: NeutralDoc): AdfNode {
  return { version: 1, type: 'doc', content: doc.blocks.map(adfBlock).filter((n): n is AdfNode => n !== null) }
}

/**
 * ADF a person wrote in Jira → plain text for a pulled note. Text only: marks,
 * media and panels are dropped rather than rendered, because the note is DATA the
 * case shows, never markup it interprets.
 */
export function adfToText(node: unknown): string {
  const walk = (n: any): string => {
    if (!n || typeof n !== 'object') return ''
    if (n.type === 'text') return typeof n.text === 'string' ? n.text : ''
    if (n.type === 'hardBreak') return '\n'
    if (n.type === 'mention' || n.type === 'emoji' || n.type === 'status') return String(n.attrs?.text ?? n.attrs?.shortName ?? '')
    if (n.type === 'inlineCard') return String(n.attrs?.url ?? '')
    const inner = Array.isArray(n.content) ? n.content.map(walk).join('') : ''
    if (n.type === 'listItem') return `- ${inner.trim()}\n`
    if (n.type === 'paragraph' || n.type === 'heading' || n.type === 'codeBlock' || n.type === 'blockquote') return `${inner}\n\n`
    return inner
  }
  return walk(node).replace(/\n{3,}/g, '\n\n').trim()
}

// ─── Wiki markup (Data Center) ───────────────────────────────────────────────

/**
 * Characters wiki markup reads as formatting. Escaped so that a case title like
 * "500 on [checkout] *again*" lands as written instead of as a link and bold.
 */
const WIKI_SPECIAL = /([\\[\]{}*_+^~|!#])/g
const wikiEscape = (s: string) => s.replace(WIKI_SPECIAL, '\\$1')

function wikiInline(xs: Inline[]): string {
  return xs
    .map((x) => {
      if (x.type === 'link') {
        // `[text|url]` — the label is escaped; the URL is not (it would break the link)
        return `[${wikiEscape(x.text)}|${x.href.replace(/[|\]\s]/g, encodeURIComponent)}]`
      }
      let s = wikiEscape(x.text)
      if (x.code) s = `{{${s}}}`
      if (x.bold) s = `*${s}*`
      return s
    })
    .join('')
}

function wikiBlock(b: Block): string {
  switch (b.type) {
    case 'heading':
      return `h${b.level}. ${wikiInline(b.content)}`
    case 'paragraph':
      return wikiInline(b.content)
    case 'bullets':
      return b.items.map((i) => `* ${wikiInline(i)}`).join('\n')
    case 'code':
      // {noformat} shows text verbatim; the only thing that can end it early is itself
      return `{noformat}\n${b.text.replace(/\{noformat\}/g, '{ noformat}')}\n{noformat}`
    case 'divider':
      return '----'
    case 'todo':
      return b.items.map((i) => `* ${i.checked ? '(/)' : '(x)'} ${wikiInline(i.content)}`).join('\n')
    case 'callout':
      return `{quote}${wikiInline(b.content)}{quote}`
  }
}

export function toWiki(doc: NeutralDoc): string {
  return doc.blocks.map(wikiBlock).filter(Boolean).join('\n\n')
}
