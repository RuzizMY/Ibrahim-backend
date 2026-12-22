import { IqlError, type IqlNode, type IqlReason } from './ast.js'
import { checkIql } from './check.js'
import type { IqlSignal } from './fields.js'
import { parseIql } from './parse.js'

/**
 * docs/CLICKHOUSE.md §5.5 — what the stored-query audit says about one query.
 *
 * Two different findings, kept apart:
 *
 *   - a FAILURE: IQL refuses it. Lint mode still runs it through `query_string`; strict mode will
 *     not. A failure may carry a `rewrite`, offered only when the rewrite is the same parse tree
 *     minus the unsupported node — today that means dropping a fuzzy `~`, a proximity `~N` or a
 *     boost `^N`, which change ranking or tolerance and never which field a term is searched in.
 *     A regex has no such rewrite and is left for a human (§13.4: IQL is not widened).
 *
 *   - a NOTE: IQL accepts it, but it now MEANS something different from what `query_string`
 *     answered. `implicit_and`: `a b` was OR under Lucene's default operator and is AND in IQL
 *     (§5.1). `trace_free_text`: a bare word on traces searched `body`, which spans do not have,
 *     so it matched nothing; it now searches span names and status messages. Neither is
 *     refused — the point of naming them is that an alert rule built on the old meaning gets
 *     looked at before it starts (or stops) firing.
 */

export type AuditNote = 'implicit_and' | 'trace_free_text'

export interface QueryAudit {
  ok: boolean
  reason?: IqlReason
  message?: string
  position?: number
  /** a same-tree rewrite that IQL accepts, when one exists */
  rewrite?: string
  notes: AuditNote[]
}

export function compileCheck(q: string, signal: IqlSignal): { node: IqlNode; warnings: string[] } {
  const node = parseIql(q)
  return { node, warnings: checkIql(node, signal) }
}

export function auditQuery(q: string, signal: IqlSignal): QueryAudit {
  try {
    const { node } = compileCheck(q, signal)
    return { ok: true, notes: notesFor(node, signal) }
  } catch (err) {
    if (!(err instanceof IqlError)) throw err
    const out: QueryAudit = { ok: false, reason: err.reason, message: err.message, position: err.position, notes: [] }
    if (err.reason === 'fuzzy_unsupported' || err.reason === 'boost_unsupported') {
      const rewrite = stripModifiers(q)
      if (rewrite !== q && rewrite.trim()) {
        try {
          const { node } = compileCheck(rewrite, signal)
          out.rewrite = rewrite
          out.notes = notesFor(node, signal)
        } catch {
          // something else is also refused — no mechanical rewrite
        }
      }
    }
    return out
  }
}

function notesFor(node: IqlNode, signal: IqlSignal): AuditNote[] {
  const notes = new Set<AuditNote>()
  const visit = (n: IqlNode): void => {
    if (n.type === 'and') {
      if (n.implicit) notes.add('implicit_and')
      n.children.forEach(visit)
    } else if (n.type === 'or') n.children.forEach(visit)
    else if (n.type === 'not') visit(n.child)
    else if (n.type === 'text' && signal === 'traces') notes.add('trace_free_text')
  }
  visit(node)
  return [...notes]
}

/**
 * Drops every unescaped `~`, `~N`, `^N` that sits outside a quoted phrase — the fuzzy, proximity
 * and boost modifiers — and nothing else. A `~` INSIDE quotes is text and stays.
 */
export function stripModifiers(q: string): string {
  let out = ''
  let inQuote = false
  for (let i = 0; i < q.length; i++) {
    const ch = q[i]!
    if (ch === '\\') {
      out += ch + (q[i + 1] ?? '')
      i++
      continue
    }
    if (ch === '"') inQuote = !inQuote
    if (!inQuote && (ch === '~' || ch === '^')) {
      while (i + 1 < q.length && /[\d.]/.test(q[i + 1]!)) i++
      continue
    }
    out += ch
  }
  return out
}
