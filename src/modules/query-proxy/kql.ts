import { errors } from '../../lib/errors.js'

/**
 * Minimal server-side KQL → ES DSL translator (§6.1): `field:value`, quoted
 * phrases, wildcards, ranges (`field >= 10`), AND/OR/NOT with parentheses,
 * bare terms. Lucene input is delegated to ES's native query_string parser.
 * Precedence: NOT > AND > OR (matches kbn-es-query).
 */

export type EsQuery = Record<string, unknown>

// --- tokenizer ------------------------------------------------------------

interface Token {
  kind: 'lparen' | 'rparen' | 'op' | 'colon' | 'value'
  text: string
}

const TOKEN_RE = /\s*(\(|\)|<=|>=|<|>|:|"(?:[^"\\]|\\.)*"|[^\s():<>]+)/y

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  TOKEN_RE.lastIndex = 0
  let last = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RE.exec(input)) !== null) {
    const text = match[1]!
    last = TOKEN_RE.lastIndex
    if (text === '(') tokens.push({ kind: 'lparen', text })
    else if (text === ')') tokens.push({ kind: 'rparen', text })
    else if (text === ':') tokens.push({ kind: 'colon', text })
    else if (text === '<=' || text === '>=' || text === '<' || text === '>') tokens.push({ kind: 'op', text })
    else tokens.push({ kind: 'value', text })
  }
  if (last < input.trimEnd().length) {
    throw errors.badRequest('invalid_kql', `Unparseable KQL near "${input.slice(last, last + 20)}"`)
  }
  return tokens
}

// --- parser ---------------------------------------------------------------

const unquote = (raw: string): { value: string; phrase: boolean } =>
  raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2
    ? { value: raw.slice(1, -1).replace(/\\(.)/g, '$1'), phrase: true }
    : { value: raw, phrase: false }

const isKeyword = (t: Token | undefined, word: string): boolean =>
  t?.kind === 'value' && t.text.toLowerCase() === word

class Parser {
  private pos = 0
  constructor(private readonly tokens: Token[]) {}

  parse(): EsQuery {
    if (this.tokens.length === 0) return { match_all: {} }
    const query = this.parseOr()
    if (this.pos < this.tokens.length) {
      throw errors.badRequest('invalid_kql', `Unexpected "${this.tokens[this.pos]!.text}" in KQL`)
    }
    return query
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset]
  }

  private next(): Token {
    const t = this.tokens[this.pos++]
    if (!t) throw errors.badRequest('invalid_kql', 'Unexpected end of KQL query')
    return t
  }

  private parseOr(): EsQuery {
    const clauses = [this.parseAnd()]
    while (isKeyword(this.peek(), 'or')) {
      this.next()
      clauses.push(this.parseAnd())
    }
    return clauses.length === 1 ? clauses[0]! : { bool: { should: clauses, minimum_should_match: 1 } }
  }

  private parseAnd(): EsQuery {
    const clauses = [this.parseNot()]
    while (isKeyword(this.peek(), 'and')) {
      this.next()
      clauses.push(this.parseNot())
    }
    return clauses.length === 1 ? clauses[0]! : { bool: { filter: clauses } }
  }

  private parseNot(): EsQuery {
    if (isKeyword(this.peek(), 'not')) {
      this.next()
      return { bool: { must_not: [this.parseNot()] } }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): EsQuery {
    const token = this.next()
    if (token.kind === 'lparen') {
      const inner = this.parseOr()
      const close = this.next()
      if (close.kind !== 'rparen') throw errors.badRequest('invalid_kql', 'Missing closing parenthesis in KQL')
      return inner
    }
    if (token.kind !== 'value') {
      throw errors.badRequest('invalid_kql', `Unexpected "${token.text}" in KQL`)
    }

    const after = this.peek()
    if (after?.kind === 'colon') {
      this.next()
      const raw = this.next()
      if (raw.kind !== 'value') throw errors.badRequest('invalid_kql', `Missing value for field "${token.text}"`)
      return fieldQuery(token.text, raw.text)
    }
    if (after?.kind === 'op') {
      const op = this.next().text
      const raw = this.next()
      if (raw.kind !== 'value') throw errors.badRequest('invalid_kql', `Missing value for range on "${token.text}"`)
      const bound = { '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' }[op]!
      return { range: { [token.text]: { [bound]: unquote(raw.text).value } } }
    }

    // bare term — search across default fields
    const { value, phrase } = unquote(token.text)
    return { multi_match: { query: value, lenient: true, ...(phrase ? { type: 'phrase' } : {}) } }
  }
}

/** Single field:value clause — also used by saved-search filter pills (§7). */
export function fieldQuery(field: string, rawValue: string): EsQuery {
  const { value, phrase } = unquote(rawValue)
  if (field === '*') return { multi_match: { query: value, lenient: true } }
  if (phrase) return { match_phrase: { [field]: value } }
  if (value === '*') return { exists: { field } }
  if (value.includes('*')) return { wildcard: { [field]: { value, case_insensitive: true } } }
  return { match: { [field]: value } }
}

export function kqlToDsl(kql: string): EsQuery {
  return new Parser(tokenize(kql)).parse()
}

export const luceneToDsl = (lucene: string): EsQuery => ({
  query_string: { query: lucene, lenient: true },
})

// --- request-level helpers --------------------------------------------------

export interface TimeRange {
  field: string
  from?: string
  to?: string
}

/** Accepts raw DSL | { kql } | { lucene } (§6.1) and normalizes to a DSL object. */
export function normalizeEsQuery(query: unknown): EsQuery {
  if (query == null) return { match_all: {} }
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw errors.badRequest('invalid_query', 'query must be a DSL object, { kql } or { lucene }')
  }
  const q = query as Record<string, unknown>
  if (typeof q.kql === 'string') return kqlToDsl(q.kql)
  if (typeof q.lucene === 'string') return luceneToDsl(q.lucene)
  if (Object.keys(q).length === 0) return { match_all: {} }
  return q as EsQuery
}

/** Merge the Discover time range as a range filter alongside the query (§6.1). */
export function withTimeRange(query: EsQuery, timeRange?: TimeRange): EsQuery {
  if (!timeRange?.field || (!timeRange.from && !timeRange.to)) return query
  const range = {
    range: {
      [timeRange.field]: {
        ...(timeRange.from ? { gte: timeRange.from } : {}),
        ...(timeRange.to ? { lte: timeRange.to } : {}),
      },
    },
  }
  return { bool: { must: [query], filter: [range] } }
}
