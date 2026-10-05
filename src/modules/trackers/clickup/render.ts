import type { Block, Inline, NeutralDoc } from '../neutral-doc.js'

/**
 * CLICKUP.md §7 — NeutralDoc → markdown, the format a ClickUp task description takes.
 *
 * Close to a pass-through, except that the text is DATA: a case title like
 * "500 on [checkout] *again*" must land as written, not as a link and emphasis.
 */

const MD_SPECIAL = /([\\`*_[\]<>#|~])/g
const escape = (s: string) => s.replace(MD_SPECIAL, '\\$1')

function inline(xs: Inline[]): string {
  return xs
    .map((x) => {
      if (x.type === 'link') {
        // an unsafe or relative href is written out as words, never as a link
        if (!/^https?:\/\//.test(x.href)) return escape(x.text)
        return `[${escape(x.text)}](${x.href.replace(/[()\s]/g, encodeURIComponent)})`
      }
      // a code span takes its text verbatim; a backtick inside is the one thing that would end it
      if (x.code) return `\`${x.text.replace(/`/g, "'")}\``
      const s = escape(x.text)
      return x.bold && s ? `**${s}**` : s
    })
    .join('')
}

function block(b: Block): string {
  switch (b.type) {
    case 'heading':
      return `${'#'.repeat(b.level)} ${inline(b.content)}`
    case 'paragraph':
      return inline(b.content)
    case 'bullets':
      return b.items.map((i) => `- ${inline(i)}`).join('\n')
    case 'code': {
      // a fence longer than any run of backticks in the body cannot be closed early
      const longest = Math.max(2, ...(b.text.match(/`+/g) ?? []).map((m) => m.length))
      const fence = '`'.repeat(longest + 1)
      return `${fence}\n${b.text}\n${fence}`
    }
    case 'divider':
      return '---'
    case 'todo':
      return b.items.map((i) => `- [${i.checked ? 'x' : ' '}] ${inline(i.content)}`).join('\n')
    case 'callout':
      return `> ${inline(b.content)}`
  }
}

export function toMarkdown(doc: NeutralDoc): string {
  return doc.blocks.map(block).filter(Boolean).join('\n\n')
}
