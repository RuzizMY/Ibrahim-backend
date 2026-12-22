import type { Block, Inline, NeutralDoc } from '../neutral-doc.js'

/**
 * NOTION.md §6.3 — NeutralDoc → Notion block objects, and the only file that knows
 * Notion's size limits:
 *
 *   - 2000 characters per rich-text object  → a long run is split into several
 *   - 100 rich-text objects per block       → a block is split into several blocks
 *   - 100 blocks per request                → `batches()`; the caller sends the
 *     first with the page and appends the rest
 *
 * The two-levels-of-nesting limit has nothing to bite on yet: a NeutralDoc is flat.
 */

export const RICH_TEXT_MAX = 2000
export const RICH_TEXT_PER_BLOCK = 100
export const BLOCKS_PER_REQUEST = 100

type RichText = { type: 'text'; text: { content: string; link?: { url: string } }; annotations?: { bold?: boolean; code?: boolean } }
export type NotionBlock = Record<string, unknown>

function chunk(s: string, size: number): string[] {
  const out: string[] = []
  // by code point, so a split never lands inside a surrogate pair
  const chars = Array.from(s)
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''))
  return out
}

/** Notion counts UTF-16 units; splitting by code point at half the limit can never exceed it. */
const SAFE_CHUNK = RICH_TEXT_MAX / 2

export function richText(xs: Inline[]): RichText[] {
  const out: RichText[] = []
  for (const x of xs) {
    if (!x.text) continue
    // Notion refuses a link URL over 2000 characters; the words still land
    const linkUrl = x.type === 'link' && x.href.length <= RICH_TEXT_MAX && /^https?:\/\//.test(x.href) ? x.href : null
    const annotations = x.type === 'text' && (x.bold || x.code) ? { ...(x.bold ? { bold: true } : {}), ...(x.code ? { code: true } : {}) } : null
    for (const piece of chunk(x.text, SAFE_CHUNK)) {
      out.push({
        type: 'text',
        text: linkUrl ? { content: piece, link: { url: linkUrl } } : { content: piece },
        ...(annotations ? { annotations } : {}),
      })
    }
  }
  return out
}

/** One block per ≤100 rich-text objects — the overflow becomes more blocks of the same type. */
function blocksOf(type: string, rt: RichText[], extra: Record<string, unknown> = {}): NotionBlock[] {
  const out: NotionBlock[] = []
  for (let i = 0; i < rt.length; i += RICH_TEXT_PER_BLOCK) {
    out.push({ object: 'block', type, [type]: { rich_text: rt.slice(i, i + RICH_TEXT_PER_BLOCK), ...extra } })
  }
  return out
}

function block(b: Block): NotionBlock[] {
  switch (b.type) {
    case 'heading':
      return blocksOf(b.level === 2 ? 'heading_2' : 'heading_3', richText(b.content))
    case 'paragraph':
      return blocksOf('paragraph', richText(b.content))
    case 'bullets':
      return b.items.flatMap((item) => blocksOf('bulleted_list_item', richText(item)))
    case 'code':
      return blocksOf('code', richText([{ type: 'text', text: b.text }]), { language: 'plain text' })
    case 'divider':
      return [{ object: 'block', type: 'divider', divider: {} }]
    case 'todo':
      return b.items.flatMap((i) => blocksOf('to_do', richText(i.content), { checked: i.checked }))
    case 'callout':
      return blocksOf('callout', richText(b.content))
  }
}

export function toBlocks(doc: NeutralDoc): NotionBlock[] {
  return doc.blocks.flatMap(block)
}

export function batches<T>(xs: T[], size = BLOCKS_PER_REQUEST): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size))
  return out
}

/** A NeutralDoc as ONE rich-text run list — a Notion comment has no blocks. */
export function commentRichText(doc: NeutralDoc): RichText[] {
  const inlines: Inline[] = []
  doc.blocks.forEach((b, i) => {
    if (i > 0) inlines.push({ type: 'text', text: '\n\n' })
    if (b.type === 'heading' || b.type === 'paragraph' || b.type === 'callout') inlines.push(...b.content)
    else if (b.type === 'todo') b.items.forEach((item, j) => inlines.push({ type: 'text', text: `${j > 0 ? '\n' : ''}${item.checked ? '☑' : '☐'} ` }, ...item.content))
    else if (b.type === 'bullets') b.items.forEach((item, j) => inlines.push({ type: 'text', text: `${j > 0 ? '\n' : ''}• ` }, ...item))
    else if (b.type === 'code') inlines.push({ type: 'text', text: b.text, code: true })
    else inlines.push({ type: 'text', text: '———' })
  })
  return richText(inlines).slice(0, RICH_TEXT_PER_BLOCK)
}

/** Rich text Notion answered with → the words. */
export function plainText(rt: unknown): string {
  if (!Array.isArray(rt)) return ''
  return rt.map((x) => (x && typeof x === 'object' && typeof (x as { plain_text?: unknown }).plain_text === 'string' ? (x as { plain_text: string }).plain_text : '')).join('')
}
