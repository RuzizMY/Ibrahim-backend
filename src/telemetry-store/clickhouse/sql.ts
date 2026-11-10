import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { compileCheck, IqlError, lookupField, TEXT_FIELDS, type IqlNode, type IqlSignal, type MatchKind } from '../iql/index.js'
import { recordIqlUnsupported } from '../es/self-metrics.js'
import { resolveRange } from '../time.js'
import type { Scope, Signal, TelemetryFilter } from '../types.js'
import { Params, physical, TIME_COLUMN, type Physical } from './fields.js'

/**
 * docs/CLICKHOUSE.md §4.6 / §5.3 — a `Scope` → one WHERE clause. The structured filters (the
 * chips) and the IQL tree both compile here, with the SAME meaning the Elasticsearch compiler
 * (`es/query.ts`, `iql/es.ts`) gives them; every literal is bound (`Params`), and the workspace
 * predicate comes first and from the scope, never from a filter.
 */

// ---- text: what the body's text index sees ---------------------------------------------------

/**
 * The text index preprocesses the COLUMN with `lower()`, which is ASCII-only (`Über` stays
 * `Über`), and never preprocesses a needle (verified in C0). So a needle is lowered the same
 * ASCII-only way, here, and split the way `splitByNonAlpha` splits: on every byte that is not an
 * ASCII letter or digit — anything non-ASCII stays inside a token.
 */
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase())
export const textTokens = (s: string): string[] => asciiLower(s).split(/[^a-z0-9\u0080-\u{10FFFF}]+/u).filter(Boolean)

const NEVER = '0'
const ALWAYS = '1'

const allTokens = (col: string, value: string, p: Params): string => {
  const tokens = textTokens(value)
  // ES `match` with no tokens matches nothing (zero_terms_query: none)
  return tokens.length ? `hasAllTokens(${col}, ${p.bind(tokens, 'Array(String)')})` : NEVER
}

const phrase = (col: string, value: string, p: Params): string => {
  const tokens = textTokens(value)
  if (tokens.length === 0) return NEVER
  // one token is a token search; hasPhrase needs at least two to mean anything different
  if (tokens.length === 1) return `hasAllTokens(${col}, ${p.bind(tokens, 'Array(String)')})`
  return `hasPhrase(${col}, ${p.bind(tokens.join(' '), 'String')})`
}

// ---- values ------------------------------------------------------------------------------------

const NUMERIC = /^-?\d+(\.\d+)?$/

/** an epoch-ms string reaches a store as an instant; anything else is parsed by ClickHouse */
export const instant = (v: string | number): string => (typeof v === 'number' || /^\d{10,}$/.test(v) ? new Date(Number(v)).toISOString() : v)

const timeLit = (v: string, p: Params): string => `parseDateTime64BestEffort(${p.bind(instant(v), 'String')}, 9, 'UTC')`

const boolLit = (v: string): boolean | null => (v === 'true' ? true : v === 'false' ? false : null)

/** equality, by kind: ES `term` on a keyword, `match` on a number (lenient: a word is a miss) */
function equals(f: Physical, value: string, p: Params): string {
  switch (f.kind) {
    case 'number':
      return NUMERIC.test(value.trim()) ? `${f.expr} = ${p.bind(Number(value), 'Float64')}` : NEVER
    case 'time':
      return `${f.expr} = ${timeLit(value, p)}`
    case 'bool': {
      const b = boolLit(value)
      return b === null ? NEVER : `${f.expr} = ${p.bind(b, 'Bool')}`
    }
    default:
      return `${f.expr} = ${p.bind(value, 'String')}`
  }
}

type Cmp = 'gt' | 'gte' | 'lt' | 'lte'
const CMP: Record<Cmp, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=' }

/**
 * A range. A number or time compares as one; an identity column compares as a string (an ES
 * range on a keyword is lexicographic); a map leaf compares NUMERICALLY when the bound is a
 * number — the one place this store is deliberately more correct than ES `flattened`, which
 * compares strings (`"1000" < "500"`). Recorded as a parity point in §12 C4.
 */
function compare(f: Physical, op: Cmp, value: string, p: Params): string {
  if (f.kind === 'time') return `${f.expr} ${CMP[op]} ${timeLit(value, p)}`
  if (f.kind === 'number') return NUMERIC.test(value.trim()) ? `${f.expr} ${CMP[op]} ${p.bind(Number(value), 'Float64')}` : NEVER
  if (f.leaf && NUMERIC.test(value.trim())) return `${f.numeric} ${CMP[op]} ${p.bind(Number(value), 'Float64')}`
  return `${f.present} AND ${f.expr} ${CMP[op]} ${p.bind(value, 'String')}`
}

const contains = (f: Physical, value: string, p: Params, caseInsensitive: boolean): string =>
  `position${caseInsensitive ? 'CaseInsensitiveUTF8' : ''}(toString(${f.expr}), ${p.bind(value, 'String')}) > 0`

/** a case-insensitive prefix; on full text it is a token prefix, as an ES `prefix` on text is */
function prefix(f: Physical, value: string, p: Params): string {
  if (f.text) {
    const v = p.bind(asciiLower(value), 'String')
    return `arrayExists(t -> startsWith(t, ${v}), tokens(lower(${f.expr}), 'splitByNonAlpha'))`
  }
  return `startsWith(lowerUTF8(toString(${f.expr})), ${p.bind(value.toLowerCase(), 'String')})`
}

// ---- structured filters ------------------------------------------------------------------------

/** One chip, with `es/query.ts` → `filterClause`'s meaning. `null` = no constraint. */
export function filterSql(signal: Signal, filter: TelemetryFilter, p: Params): string | null {
  const f = physical(signal, filter.field, p)
  const value = filter.value ?? ''
  switch (filter.op) {
    case 'eq':
      return f.text ? phrase(f.expr, value, p) : equals(f, value, p)
    case 'neq':
      return `NOT (${f.text ? phrase(f.expr, value, p) : equals(f, value, p)})`
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return compare(f, filter.op, value, p)
    case 'in': {
      const values = value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
      if (!values.length) return null
      if (f.kind === 'string') return `${f.expr} IN ${p.bind(values, 'Array(String)')}`
      return `(${values.map((v) => equals(f, v, p)).join(' OR ')})`
    }
    case 'like':
    case 'ilike':
      // contains; on full text ES ran `match_phrase`, so this does too
      return f.text ? phrase(f.expr, value, p) : contains(f, value, p, filter.op === 'ilike')
    case 'exists':
      return f.present
    case 'missing':
      return `NOT (${f.present})`
    default:
      return null
  }
}

export const andAll = (parts: string[]): string => (parts.length === 0 ? ALWAYS : parts.map((x) => `(${x})`).join(' AND '))

export function filtersSql(signal: Signal, filters: TelemetryFilter[] | undefined, p: Params): string {
  return andAll((filters ?? []).map((f) => filterSql(signal, f, p)).filter((x): x is string => x !== null))
}

// ---- IQL ---------------------------------------------------------------------------------------

/**
 * §5.3 — IQL → SQL, the twin of `iql/es.ts`. `checkIql` ran first, so every field is known and
 * every match is allowed for its class. Equality on an identity field is exact (ES `match` on a
 * keyword is one token: the whole value), on full text "every token" (`hasAllTokens`).
 */
export function compileIqlToSql(node: IqlNode, signal: IqlSignal, p: Params): string {
  const valueOn = (logical: string, match: MatchKind, value: string): string => {
    const def = lookupField(signal, logical)!
    const f = physical(signal, def.stored, p)
    switch (match) {
      case 'term':
        return f.text ? allTokens(f.expr, value, p) : equals(f, value, p)
      case 'phrase':
        return f.text ? phrase(f.expr, value, p) : equals(f, value, p)
      case 'prefix':
        return prefix(f, value, p)
      case 'contains':
        return contains(f, value, p, true)
    }
  }

  const visit = (n: IqlNode): string => {
    switch (n.type) {
      case 'and':
        return `(${n.children.map(visit).join(' AND ')})`
      case 'or':
        return `(${n.children.map(visit).join(' OR ')})`
      case 'not':
        return `NOT (${visit(n.child)})`
      case 'all':
        return ALWAYS
      case 'text': {
        const parts = TEXT_FIELDS[signal].map((name) => valueOn(name, n.match, n.value))
        return parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`
      }
      case 'field':
        return valueOn(n.field, n.match, n.value)
      case 'range': {
        const def = lookupField(signal, n.field)!
        const f = physical(signal, def.stored, p)
        const parts: string[] = []
        for (const k of ['gt', 'gte', 'lt', 'lte'] as const) {
          const v = n[k]
          if (v !== undefined) parts.push(compare(f, k, v, p))
        }
        return andAll(parts)
      }
      case 'exists':
        return physical(signal, lookupField(signal, n.field)!.stored, p).present
    }
  }
  return visit(node)
}

/**
 * The query bar. ClickHouse has no `query_string` to fall back to, so a query IQL refuses is a
 * 400 here in either mode — lint mode only changes what ES does with it. That is why §11 puts
 * `TELEMETRY_IQL_STRICT` before the logs cutover (C7); in shadow mode such a read is `skipped`.
 */
function queryBarSql(s: Scope, text: string, p: Params, warnings: Set<string>): string {
  if (s.signal === 'metrics') throw errors.badRequest('invalid_query', 'metrics take filters, not a query', { reason: 'syntax' })
  const signal = s.signal
  try {
    const { node, warnings: found } = compileCheck(text, signal)
    for (const w of found) warnings.add(w)
    return compileIqlToSql(node, signal, p)
  } catch (err) {
    if (!(err instanceof IqlError)) throw err
    recordIqlUnsupported(s.workspaceId, signal, err.reason, text)
    throw errors.badRequest('invalid_query', err.message, err.details)
  }
}

export interface CompiledScope {
  where: string
  params: Params
  warnings: string[]
  from?: string
  to?: string
}

/**
 * The WHERE for a scope: workspace, then time, then filters, then the query bar (§4.6). `p` may
 * be shared with the statement around it, so placeholders never collide.
 */
export function compileScope(scope: Scope, p: Params = new Params(), opts: { timeColumn?: string } = {}): CompiledScope {
  const s = resolveRange(scope)
  const warnings = new Set<string>()
  const parts = [`workspace_id = ${p.bind(s.workspaceId, 'String')}`]
  const ts = opts.timeColumn ?? TIME_COLUMN
  if (s.from) parts.push(`${ts} >= ${timeLit(s.from, p)}`)
  if (s.to) parts.push(`${ts} <= ${timeLit(s.to, p)}`)
  for (const f of s.filters ?? []) {
    const clause = filterSql(s.signal, f, p)
    if (clause) parts.push(clause)
    if ((f.op === 'like' || f.op === 'ilike') && !physical(s.signal, f.field, new Params()).text) warnings.add(`contains_unindexed:${f.field}`)
  }
  if (s.anyOf && s.anyOf.length > 0) {
    const groups = s.anyOf.map((g) => g.map((f) => filterSql(s.signal, f, p)).filter((c): c is string => c !== null)).filter((g) => g.length > 0)
    parts.push(groups.length ? `(${groups.map((g) => andAll(g)).join(' OR ')})` : NEVER)
  }
  const text = s.q?.trim()
  if (text) parts.push(queryBarSql(s, text, p, warnings))
  return { where: andAll(parts), params: p, warnings: [...warnings], from: s.from, to: s.to }
}
