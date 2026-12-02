/**
 * docs/CCC.md §6 — a small HCL reader for Terraform/OpenTofu source.
 *
 * It reads the structure (blocks, labels, attributes) and LITERAL values
 * (strings, numbers, bools, lists, objects, heredocs). Anything else — function
 * calls, conditionals, `for` expressions, references other than `var.` and
 * `local.` — is kept as an unresolved expression (`{ $expr }`), never guessed
 * at: the estimator turns an unresolved value into a caveat or an unpriced
 * resource, not into a number.
 *
 * Bounded on purpose: nesting deeper than MAX_DEPTH is refused rather than
 * recursed into, so a hostile file cannot blow the stack.
 */

export interface HclExpr {
  $expr: string
}
export type HclValue = string | number | boolean | null | HclValue[] | HclObject | HclExpr
export interface HclObject {
  [key: string]: HclValue
}

export interface HclBlock {
  type: string
  labels: string[]
  body: HclBody
  line: number
}

export interface HclBody {
  attributes: Record<string, HclValue>
  blocks: HclBlock[]
}

export class HclParseError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`)
    this.name = 'HclParseError'
  }
}

const MAX_DEPTH = 64

export const isExpr = (v: unknown): v is HclExpr => !!v && typeof v === 'object' && !Array.isArray(v) && '$expr' in (v as object)

const IDENT_START = /[A-Za-z_]/
const IDENT = /[A-Za-z0-9_\-]/

class Parser {
  pos = 0
  depth = 0
  private newlines: number[] | null = null
  constructor(readonly src: string) {}

  /** 1-based line of `at`, by binary search over the newline offsets (computed once). */
  line(at = this.pos): number {
    if (!this.newlines) {
      this.newlines = []
      for (let i = 0; i < this.src.length; i++) if (this.src.charCodeAt(i) === 10) this.newlines.push(i)
    }
    let lo = 0
    let hi = this.newlines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.newlines[mid]! < at) lo = mid + 1
      else hi = mid
    }
    return lo + 1
  }

  fail(msg: string): never {
    throw new HclParseError(msg, this.line())
  }

  get ch(): string {
    return this.src[this.pos] ?? ''
  }

  /** Same as `ch`, but as a call so TypeScript does not carry a narrowing across `pos` moves. */
  peek(): string {
    return this.src[this.pos] ?? ''
  }

  enter(): void {
    if (++this.depth > MAX_DEPTH) this.fail(`nesting deeper than ${MAX_DEPTH}`)
  }

  leave(): void {
    this.depth--
  }

  /** Skips blanks and comments; newlines only when `newlines`. */
  skip(newlines: boolean): void {
    for (;;) {
      const c = this.ch
      if (c === ' ' || c === '\t' || c === '\r' || (newlines && c === '\n')) {
        this.pos++
      } else if (c === '#' || (c === '/' && this.src[this.pos + 1] === '/')) {
        while (this.pos < this.src.length && this.ch !== '\n') this.pos++
      } else if (c === '/' && this.src[this.pos + 1] === '*') {
        const end = this.src.indexOf('*/', this.pos + 2)
        if (end < 0) this.fail('unterminated block comment')
        this.pos = end + 2
      } else if (c === '\\' && this.src[this.pos + 1] === '\n') {
        this.pos += 2
      } else return
    }
  }

  ident(): string {
    if (!IDENT_START.test(this.ch)) this.fail(`expected a name, found ${JSON.stringify(this.ch || 'end of file')}`)
    const start = this.pos
    while (IDENT.test(this.ch)) this.pos++
    return this.src.slice(start, this.pos)
  }

  body(closing: boolean): HclBody {
    this.enter()
    const out: HclBody = { attributes: {}, blocks: [] }
    for (;;) {
      this.skip(true)
      if (this.pos >= this.src.length) {
        if (closing) this.fail('missing closing "}"')
        break
      }
      if (this.ch === '}') {
        if (!closing) this.fail('unexpected "}"')
        break
      }
      const line = this.line()
      const name = this.ident()
      this.skip(false)
      if (this.ch === '=' && this.src[this.pos + 1] !== '=') {
        this.pos++
        out.attributes[name] = this.expr()
        continue
      }
      const labels: string[] = []
      while (this.ch === '"' || IDENT_START.test(this.ch)) {
        if (this.ch === '"') {
          const s = this.string()
          labels.push(typeof s === 'string' ? s : s.$expr)
        } else labels.push(this.ident())
        this.skip(false)
      }
      if (this.ch !== '{') this.fail(`expected "=" or "{" after ${name}`)
      this.pos++
      const inner = this.body(true)
      this.pos++ // the "}"
      out.blocks.push({ type: name, labels, body: inner, line })
    }
    this.leave()
    return out
  }

  /** Characters that end a value at depth 0. */
  private terminator(c: string): boolean {
    return (
      c === '' ||
      c === '\n' ||
      c === ',' ||
      c === ']' ||
      c === '}' ||
      c === ')' ||
      c === '#' ||
      (c === '/' && (this.src[this.pos + 1] === '/' || this.src[this.pos + 1] === '*'))
    )
  }

  expr(): HclValue {
    this.skip(false)
    const start = this.pos
    const rest = this.src.slice(this.pos, this.pos + 40)
    if (/^[[{]\s*for\s/.test(rest)) return this.raw(start)
    let value: HclValue
    // a heredoc consumes its own closing line, so nothing on "the rest of the line" follows it
    if (this.src.startsWith('<<', this.pos) && /^<<-?[A-Za-z_]/.test(rest)) return this.heredoc()
    try {
      value = this.primary()
    } catch (err) {
      if (err instanceof HclParseError && /nesting/.test(err.message)) throw err
      return this.raw(start)
    }
    this.skip(false)
    if (this.terminator(this.ch)) return value
    // something follows the literal (an operator, an index, a ternary) — the whole thing is an expression
    return this.raw(start)
  }

  private primary(): HclValue {
    const c = this.ch
    if (c === '"') return this.string()
    if (c === '<' && this.src[this.pos + 1] === '<') return this.heredoc()
    if (c === '[') return this.list()
    if (c === '{') return this.object()
    const numMatch = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.src.slice(this.pos, this.pos + 40))
    if (numMatch && !IDENT.test(this.src[this.pos + numMatch[0].length] ?? '')) {
      this.pos += numMatch[0].length
      return Number(numMatch[0])
    }
    if (IDENT_START.test(c)) {
      const save = this.pos
      const word = this.ident()
      if (word === 'true') return true
      if (word === 'false') return false
      if (word === 'null') return null
      this.pos = save
    }
    throw new HclParseError('not a literal', this.line())
  }

  /** Reads an expression's text up to the next depth-0 terminator. */
  raw(start: number): HclExpr {
    this.pos = start
    let depth = 0
    while (this.pos < this.src.length) {
      const c = this.ch
      if (c === '"') {
        this.string()
        continue
      }
      if (c === '<' && this.src[this.pos + 1] === '<' && /^<<-?[A-Za-z_]/.test(this.src.slice(this.pos, this.pos + 4))) {
        this.heredoc()
        continue
      }
      if (c === '(' || c === '[' || c === '{') depth++
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break
        depth--
      } else if (depth === 0 && (c === '\n' || c === ',' || c === '#' || (c === '/' && this.src[this.pos + 1] === '/'))) break
      this.pos++
    }
    return { $expr: this.src.slice(start, this.pos).trim() }
  }

  /** A quoted template. Interpolations are kept verbatim for the resolver. */
  string(): string | HclExpr {
    this.pos++ // opening quote
    let out = ''
    for (;;) {
      const c = this.ch
      if (c === '') this.fail('unterminated string')
      if (c === '\n') this.fail('newline in a quoted string')
      if (c === '"') {
        this.pos++
        return out
      }
      if (c === '\\') {
        const n = this.src[this.pos + 1] ?? ''
        out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n
        this.pos += 2
        continue
      }
      if ((c === '$' || c === '%') && this.src[this.pos + 1] === c && this.src[this.pos + 2] === '{') {
        // "$${" / "%%{" is the literal text, not an interpolation
        out += `${c}{`
        this.pos += 3
        continue
      }
      if ((c === '$' || c === '%') && this.src[this.pos + 1] === '{') {
        const start = this.pos
        this.pos += 2
        let depth = 1
        while (depth > 0) {
          const d = this.ch
          if (d === '') this.fail('unterminated interpolation')
          if (d === '"') {
            this.string()
            continue
          }
          if (d === '{') depth++
          else if (d === '}') depth--
          this.pos++
        }
        out += this.src.slice(start, this.pos)
        continue
      }
      out += c
      this.pos++
    }
  }

  heredoc(): string {
    const m = /^<<(-?)([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n/.exec(this.src.slice(this.pos, this.pos + 80))
    if (!m) this.fail('malformed heredoc')
    this.pos += m[0].length
    const marker = m[2]!
    const lines: string[] = []
    for (;;) {
      if (this.pos >= this.src.length) this.fail(`heredoc ${marker} never closed`)
      const end = this.src.indexOf('\n', this.pos)
      const lineText = this.src.slice(this.pos, end < 0 ? this.src.length : end).replace(/\r$/, '')
      this.pos = end < 0 ? this.src.length : end + 1
      if (lineText.trim() === marker) break
      lines.push(lineText)
    }
    if (m[1] === '-') {
      const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length), Infinity)
      if (Number.isFinite(indent)) return lines.map((l) => l.slice(indent)).join('\n')
    }
    return lines.join('\n')
  }

  list(): HclValue[] {
    this.enter()
    this.pos++
    const out: HclValue[] = []
    for (;;) {
      this.skip(true)
      if (this.ch === ']') {
        this.pos++
        break
      }
      if (this.ch === '') this.fail('unterminated list')
      out.push(this.expr())
      this.skip(true)
      if (this.ch === ',') this.pos++
      else if (this.ch !== ']') this.fail('expected "," or "]" in a list')
    }
    this.leave()
    return out
  }

  object(): HclObject {
    this.enter()
    this.pos++
    const out: HclObject = {}
    for (;;) {
      this.skip(true)
      if (this.ch === '}') {
        this.pos++
        break
      }
      if (this.ch === '') this.fail('unterminated object')
      let key: string
      if (this.ch === '"') {
        const k = this.string()
        key = typeof k === 'string' ? k : k.$expr
      } else if (this.ch === '(') {
        const start = this.pos
        let depth = 0
        do {
          const c = this.peek()
          if (c === '') this.fail('unterminated "(" in an object key')
          if (c === '(') depth++
          else if (c === ')') depth--
          this.pos++
        } while (depth > 0)
        key = this.src.slice(start, this.pos)
      } else key = this.ident()
      this.skip(false)
      if (this.ch !== '=' && this.ch !== ':') this.fail(`expected "=" after ${key}`)
      this.pos++
      out[key] = this.expr()
      this.skip(false)
      if (this.peek() === ',') this.pos++
    }
    this.leave()
    return out
  }
}

export function parseHcl(src: string): HclBody {
  const p = new Parser(src.replace(/^﻿/, ''))
  return p.body(false)
}

// --- references --------------------------------------------------------------

export interface RefContext {
  vars: Record<string, HclValue>
  locals: Record<string, HclValue>
}

const REF = /^(var|local)\.([A-Za-z_][\w-]*)((?:\.[A-Za-z_][\w-]*|\[\d+\]|\["[^"]*"\])*)$/

function walk(value: HclValue | undefined, path: string): HclValue | undefined {
  let cur = value
  const parts = path.match(/\.[A-Za-z_][\w-]*|\[\d+\]|\["[^"]*"\]/g) ?? []
  for (const part of parts) {
    if (cur === undefined || cur === null || typeof cur !== 'object' || isExpr(cur)) return undefined
    const key = part.startsWith('.') ? part.slice(1) : part.startsWith('["') ? part.slice(2, -2) : Number(part.slice(1, -1))
    cur = Array.isArray(cur) ? (typeof key === 'number' ? cur[key] : undefined) : (cur as HclObject)[String(key)]
  }
  return cur
}

function lookup(ref: string, ctx: RefContext, depth: number): HclValue | undefined {
  const m = REF.exec(ref.trim())
  if (!m) return undefined
  const root = m[1] === 'var' ? ctx.vars[m[2]!] : ctx.locals[m[2]!]
  if (root === undefined) return undefined
  const resolved = resolve(root, ctx, depth + 1)
  return walk(resolved, m[3] ?? '')
}

/**
 * Replaces `var.x` / `local.x` references (bare or `"${…}"`) with their values.
 * What cannot be resolved stays an expression.
 */
export function resolve(value: HclValue, ctx: RefContext, depth = 0): HclValue {
  if (depth > 16) return value
  if (isExpr(value)) {
    const hit = lookup(value.$expr, ctx, depth)
    return hit === undefined || isExpr(hit) ? value : hit
  }
  if (typeof value === 'string') {
    if (!value.includes('${')) return value
    const whole = /^\$\{([^{}]+)\}$/.exec(value)
    if (whole) {
      const hit = lookup(whole[1]!, ctx, depth)
      return hit === undefined ? { $expr: value } : hit
    }
    let unresolved = false
    const out = value.replace(/\$\{([^{}]+)\}/g, (all, ref: string) => {
      const hit = lookup(ref, ctx, depth)
      if (hit === undefined || hit === null || typeof hit === 'object') {
        unresolved = true
        return all
      }
      return String(hit)
    })
    return unresolved ? { $expr: out } : out
  }
  if (Array.isArray(value)) return value.map((v) => resolve(v, ctx, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, ctx, depth + 1)]))
  }
  return value
}
