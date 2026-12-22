import { IqlError, type IqlNode, type MatchKind } from './ast.js'

/**
 * docs/CLICKHOUSE.md §5.1 — the IQL parser. Hand-written recursive descent over characters, the
 * `pipelines/junit.ts` precedent: the grammar is small enough that a generator would be more code
 * than the grammar, and every error has to carry a position the query bar can point at.
 *
 *   query   := or
 *   or      := and ( (OR | ||) and )*
 *   and     := unary ( (AND | &&)? unary )*          juxtaposition is AND (§5.1)
 *   unary   := (NOT | ! | -) unary | + unary | primary
 *   primary := ( or ) | "phrase" | field : value | term
 *   value   := ( or-of-values ) | "phrase" | [a TO b] | {a TO b} | >n | >=n | <n | <=n | term
 *
 * Precedence is NOT > AND > OR. The spelling is the Lucene subset people already type, so most
 * stored queries parse unchanged; what Lucene accepts and IQL does not is refused by name (§5.4)
 * at the character that caused it — never silently read as something else.
 */

const MAX_DEPTH = 64
/** characters that end an unquoted term */
const TERM_END = new Set([' ', '\t', '\n', '\r', '(', ')', '[', ']', '{', '}', '"', ':'])

interface Term {
  /** unescaped text */
  text: string
  /** indices into `text` of UNESCAPED `*` */
  stars: number[]
  /** an unescaped `?` appeared */
  qmark: boolean
  pos: number
}

export function parseIql(input: string): IqlNode {
  return new Parser(input).parse()
}

class Parser {
  private i = 0
  private depth = 0
  /** start of the `field:` clause being read — a field-bound leaf points there, at the field name */
  private clauseStart = 0

  constructor(private readonly s: string) {}

  parse(): IqlNode {
    this.ws()
    if (this.i >= this.s.length) throw new IqlError('syntax', 'The query is empty', 0)
    const node = this.or()
    this.ws()
    if (this.i < this.s.length) {
      const ch = this.s[this.i]
      throw new IqlError('syntax', ch === ')' ? 'Unmatched ")"' : `Unexpected "${ch}"`, this.i)
    }
    return node
  }

  // ---- boolean structure ----------------------------------------------------------------------

  private or(field?: string): IqlNode {
    const children = [this.and(field)]
    for (;;) {
      this.ws()
      if (this.keyword('OR') || this.symbol('||')) {
        this.ws()
        if (this.atBoundary()) throw new IqlError('syntax', 'Expected a term after OR', this.i)
        children.push(this.and(field))
      } else break
    }
    return children.length === 1 ? children[0]! : { type: 'or', children }
  }

  private and(field?: string): IqlNode {
    const children = [this.unary(field)]
    let implicit = false
    for (;;) {
      this.ws()
      if (this.atBoundary() || this.peekKeyword('OR') || this.peek('||')) break
      if (this.keyword('AND') || this.symbol('&&')) {
        this.ws()
        if (this.atBoundary()) throw new IqlError('syntax', 'Expected a term after AND', this.i)
      } else {
        implicit = true
      }
      children.push(this.unary(field))
    }
    if (children.length === 1) return children[0]!
    return { type: 'and', children, implicit }
  }

  private unary(field?: string): IqlNode {
    this.ws()
    const start = this.i
    if (this.keyword('NOT') || this.symbol('!') || this.prefixOp('-')) {
      this.ws()
      if (this.atBoundary()) throw new IqlError('syntax', 'Expected a term after NOT', start)
      return { type: 'not', child: this.nested(() => this.unary(field)) }
    }
    // Lucene's "required" marker; with AND as the default operator it adds nothing
    if (this.prefixOp('+')) return this.unary(field)
    return this.primary(field)
  }

  private primary(field?: string): IqlNode {
    this.ws()
    const ch = this.s[this.i]
    const pos = this.i
    if (ch === undefined) throw new IqlError('syntax', 'Unexpected end of query', pos)
    if (ch === '(') {
      this.i++
      const inner = this.nested(() => this.or(field))
      this.ws()
      if (this.s[this.i] !== ')') throw new IqlError('syntax', 'Missing ")"', pos)
      this.i++
      return this.modifiers(inner, pos)
    }
    if (ch === ')') throw new IqlError('syntax', 'Unmatched ")"', pos)
    if (ch === '"') return this.modifiers(this.leaf(field, 'phrase', this.quoted(), pos), pos)
    if (ch === '[' || ch === '{') {
      if (field) return this.range(field)
      throw new IqlError('syntax', 'A range needs a field, e.g. durationMs:[100 TO 500]', pos)
    }
    if (ch === ']' || ch === '}' || ch === ':') throw new IqlError('syntax', `Unexpected "${ch}"`, pos)
    if (field && (ch === '>' || ch === '<')) return this.comparison(field)

    const term = this.term(!!field)
    if (this.s[this.i] === ':') {
      if (field) throw new IqlError('syntax', `A field cannot be named inside ${field}:( … )`, pos)
      if (term.stars.length > 0 || term.qmark) {
        throw new IqlError('unknown_field', `Field names cannot contain wildcards: "${term.text}"`, pos)
      }
      this.i++
      this.ws()
      const outer = this.clauseStart
      this.clauseStart = pos
      try {
        return this.fieldValue(term.text, pos)
      } finally {
        this.clauseStart = outer
      }
    }
    return this.termLeaf(field, term)
  }

  private fieldValue(field: string, pos: number): IqlNode {
    if (this.atBoundary()) throw new IqlError('syntax', `Expected a value after "${field}:"`, this.i)
    if (field === '_exists_') {
      const target = this.term(false)
      if (target.stars.length > 0 || target.qmark || !target.text) {
        throw new IqlError('syntax', '_exists_ takes a field name', target.pos)
      }
      return { type: 'exists', field: target.text, pos }
    }
    return this.primary(field)
  }

  // ---- leaves ---------------------------------------------------------------------------------

  private termLeaf(field: string | undefined, term: Term): IqlNode {
    const { text, stars, qmark, pos } = term
    if (!text) throw new IqlError('syntax', 'Expected a term', pos)
    // `/…/` is Lucene's regex; a path like `/api/users` is not, so only a term that both starts
    // and ends with an unescaped slash is refused
    const end = this.i - 1
    if (end > pos && this.s[pos] === '/' && this.s[end] === '/' && !this.escapedAt(end)) {
      throw new IqlError(
        'regex_unsupported',
        'Regular expressions (/…/) are not supported — use a prefix (abc*), a contains (*abc*) or quote the value',
        pos,
      )
    }
    if (qmark) {
      throw new IqlError('wildcard_unsupported', 'The ? wildcard is not supported — use a prefix (abc*) or a contains (*abc*)', pos)
    }
    if (stars.length === 0) return this.leaf(field, 'term', text, pos)
    // `*` alone: every document (free text) or "has any value" (on a field)
    if (stars.length === text.length) return field ? { type: 'exists', field, pos: this.clauseStart } : { type: 'all' }

    const leading = stars[0] === 0
    let lead = 0
    while (stars[lead] === lead) lead++
    let trail = 0
    while (stars[stars.length - 1 - trail] === text.length - 1 - trail) trail++
    const inner = text.slice(lead, text.length - trail)
    const middleStar = stars.length > lead + trail
    if (!middleStar && trail > 0 && lead === 0) return this.leaf(field, 'prefix', inner, pos)
    if (!middleStar && trail > 0 && lead > 0) return this.leaf(field, 'contains', inner, pos)
    if (leading && !middleStar) {
      throw new IqlError(
        'wildcard_unsupported',
        `A leading wildcard (*${inner}) is not supported — use a contains (*${inner}*) instead`,
        pos,
      )
    }
    throw new IqlError(
      'wildcard_unsupported',
      'A wildcard in the middle of a term is not supported — use a prefix (abc*) or a contains (*abc*)',
      pos,
    )
  }

  private leaf(field: string | undefined, match: MatchKind, value: string, pos: number): IqlNode {
    return field ? { type: 'field', field, match, value, pos: this.clauseStart } : { type: 'text', match, value, pos }
  }

  private range(field: string): IqlNode {
    const pos = this.clauseStart
    const open = this.s[this.i++]
    this.ws()
    const lower = this.bound()
    this.ws()
    if (!this.keyword('TO')) throw new IqlError('syntax', 'Expected TO inside the range', this.i)
    this.ws()
    const upper = this.bound()
    this.ws()
    const close = this.s[this.i]
    if (close !== ']' && close !== '}') throw new IqlError('syntax', 'Missing "]" or "}" to close the range', pos)
    this.i++
    const node: IqlNode = { type: 'range', field, pos }
    if (lower !== null) node[open === '[' ? 'gte' : 'gt'] = lower
    if (upper !== null) node[close === ']' ? 'lte' : 'lt'] = upper
    if (lower === null && upper === null) return { type: 'exists', field, pos }
    return this.modifiers(node, pos)
  }

  /** one end of a range — `*` means open */
  private bound(): string | null {
    const pos = this.i
    if (this.s[this.i] === '"') return this.quoted()
    const t = this.term(true)
    if (!t.text) throw new IqlError('syntax', 'Expected a value in the range', pos)
    if (t.text === '*' && t.stars.length === 1) return null
    if (t.stars.length > 0 || t.qmark) throw new IqlError('wildcard_unsupported', 'A range bound cannot contain a wildcard', pos)
    return t.text
  }

  private comparison(field: string): IqlNode {
    const pos = this.clauseStart
    const op = this.s[this.i++] === '>' ? 'gt' : 'lt'
    const eq = this.s[this.i] === '='
    if (eq) this.i++
    this.ws()
    let value: string
    if (this.s[this.i] === '"') value = this.quoted()
    else {
      const t = this.term(true)
      if (!t.text) throw new IqlError('syntax', 'Expected a value after the comparison', this.i)
      if (t.stars.length > 0 || t.qmark) throw new IqlError('wildcard_unsupported', 'A comparison cannot contain a wildcard', t.pos)
      value = t.text
    }
    const key = eq ? (op === 'gt' ? 'gte' : 'lte') : op
    return { type: 'range', field, [key]: value, pos }
  }

  // ---- lexical pieces ---------------------------------------------------------------------------

  /** An unquoted term. `valueContext` lets a leading `-` belong to the value (`durationMs:>-5`). */
  private term(valueContext: boolean): Term {
    const pos = this.i
    let text = ''
    const stars: number[] = []
    let qmark = false
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!
      if (TERM_END.has(ch)) break
      if (ch === '\\') {
        const next = this.s[this.i + 1]
        if (next === undefined) throw new IqlError('syntax', 'A backslash at the end escapes nothing', this.i)
        text += next
        this.i += 2
        continue
      }
      if (ch === '~') {
        throw new IqlError('fuzzy_unsupported', 'Fuzzy matching (~) is not supported — remove the ~ to match the term exactly', this.i)
      }
      if (ch === '^') throw new IqlError('boost_unsupported', 'Boosts (^) are not supported — results are sorted by time, not relevance', this.i)
      if ((ch === '-' || ch === '+' || ch === '!') && text === '' && !valueContext) break
      if (ch === '*') stars.push(text.length)
      if (ch === '?') qmark = true
      text += ch
      this.i++
    }
    return { text, stars, qmark, pos }
  }

  private quoted(): string {
    const pos = this.i
    this.i++ // opening quote
    let text = ''
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!
      if (ch === '\\') {
        const next = this.s[this.i + 1]
        if (next === undefined) break
        text += next
        this.i += 2
        continue
      }
      if (ch === '"') {
        this.i++
        return text
      }
      text += ch
      this.i++
    }
    throw new IqlError('syntax', 'Missing closing quote', pos)
  }

  /** `~` / `^` after a phrase or a group: proximity and boost, both refused by name */
  private modifiers<T extends IqlNode>(node: T, _pos: number): T {
    const ch = this.s[this.i]
    if (ch === '~') {
      throw new IqlError(
        'fuzzy_unsupported',
        'Proximity and fuzzy matching (~) are not supported — remove the ~ to match the phrase exactly',
        this.i,
      )
    }
    if (ch === '^') throw new IqlError('boost_unsupported', 'Boosts (^) are not supported — results are sorted by time, not relevance', this.i)
    return node
  }

  private nested<T>(fn: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new IqlError('syntax', 'The query is nested too deeply', this.i)
    try {
      return fn()
    } finally {
      this.depth--
    }
  }

  private ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i]!)) this.i++
  }

  private atBoundary(): boolean {
    return this.i >= this.s.length || this.s[this.i] === ')'
  }

  private peek(sym: string): boolean {
    return this.s.startsWith(sym, this.i)
  }

  private symbol(sym: string): boolean {
    if (!this.peek(sym)) return false
    this.i += sym.length
    return true
  }

  /** `-a`, `+a`: an operator only when something follows it directly */
  private prefixOp(sym: '-' | '+'): boolean {
    if (this.s[this.i] !== sym) return false
    const next = this.s[this.i + 1]
    if (next === undefined || /\s/.test(next) || next === ')') return false
    this.i++
    return true
  }

  /** a whole-word, upper-case operator — `and` is a search term, as in Lucene */
  private peekKeyword(word: string): boolean {
    if (!this.s.startsWith(word, this.i)) return false
    const after = this.s[this.i + word.length]
    return after === undefined || /\s/.test(after) || after === '(' || after === '"'
  }

  private keyword(word: string): boolean {
    if (!this.peekKeyword(word)) return false
    this.i += word.length
    return true
  }

  /** whether the character at `pos` in the raw input is escaped */
  private escapedAt(pos: number): boolean {
    let n = 0
    for (let j = pos - 1; j >= 0 && this.s[j] === '\\'; j--) n++
    return n % 2 === 1
  }
}
