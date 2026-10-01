/**
 * TRACKER_SYNC.md §4 — the one document shape the engine builds.
 *
 * A record body is written once, here, and each provider renders it into its own
 * format (Jira: ADF on Cloud, wiki markup on Data Center; Notion: blocks; ClickUp:
 * markdown). No caller ever builds a provider format directly, so a bug in how a
 * link or a list is escaped is fixed in one renderer rather than hunted across
 * every place that writes a body.
 */

export type Inline =
  | { type: 'text'; text: string; bold?: boolean; code?: boolean }
  | { type: 'link'; text: string; href: string }

export type Block =
  | { type: 'heading'; level: 2 | 3; content: Inline[] }
  | { type: 'paragraph'; content: Inline[] }
  | { type: 'bullets'; items: Inline[][] }
  | { type: 'code'; text: string }
  | { type: 'divider' }

export interface NeutralDoc {
  blocks: Block[]
}

export const t = (text: string, extra: { bold?: boolean; code?: boolean } = {}): Inline => ({ type: 'text', text, ...extra })
export const link = (text: string, href: string): Inline => ({ type: 'link', text, href })
export const heading = (text: string, level: 2 | 3 = 3): Block => ({ type: 'heading', level, content: [t(text)] })
export const para = (...content: Inline[]): Block => ({ type: 'paragraph', content })

/** Plain-text projection — for logs, tests and anything that only needs the words. */
export function docToPlainText(doc: NeutralDoc): string {
  const inline = (xs: Inline[]) => xs.map((x) => x.text).join('')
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
      }
    })
    .join('\n\n')
}
