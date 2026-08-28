import { lookupPath } from './templates.js'

/**
 * WORKFLOW_DAG W1 — the `when` guard, and the answer to open question 2.
 *
 * The alert module has no expression evaluator to reuse (its rules are
 * operator + threshold over one scalar), so `when` gets its own: a tiny
 * recursive-descent parser over paths, literals, comparisons, `&&`, `||`, `!`
 * and parentheses. There is no eval, no function call, no property access other
 * than the dotted path lookup the template renderer already uses — a guard
 * expression cannot reach anything the task could not read anyway.
 *
 *   rows.length > 0
 *   tasks.fetch.status == "ok" && !tasks.fetch.empty
 *   ctx.env == "prod" || run.trigger == "manual"
 *
 * A bare path is truthy-tested. Empty string ⇒ true (no guard).
 */

export class WhenError extends Error {}

type Token =
  | { t: 'op'; v: string }
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'path'; v: string }
  | { t: '('; }
  | { t: ')'; }

const WORD_OPS = ['contains', 'startsWith', 'endsWith', 'matches', 'in']
const SYMBOL_OPS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||', '>', '<', '!']

function tokenize(input: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(') {
      out.push({ t: '(' })
      i++
      continue
    }
    if (ch === ')') {
      out.push({ t: ')' })
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const end = input.indexOf(ch, i + 1)
      if (end === -1) throw new WhenError(`unterminated string starting at ${i}`)
      out.push({ t: 'str', v: input.slice(i + 1, end) })
      i = end + 1
      continue
    }
    const symbol = SYMBOL_OPS.find((op) => input.startsWith(op, i))
    if (symbol) {
      out.push({ t: 'op', v: symbol })
      i += symbol.length
      continue
    }
    const rest = input.slice(i)
    const numMatch = /^-?\d+(\.\d+)?/.exec(rest)
    if (numMatch && /[\d-]/.test(ch)) {
      out.push({ t: 'num', v: Number(numMatch[0]) })
      i += numMatch[0].length
      continue
    }
    const wordMatch = /^[A-Za-z_$][A-Za-z0-9_$.-]*/.exec(rest)
    if (wordMatch) {
      const word = wordMatch[0]
      out.push(WORD_OPS.includes(word) ? { t: 'op', v: word } : { t: 'path', v: word })
      i += word.length
      continue
    }
    throw new WhenError(`unexpected character "${ch}" at ${i}`)
  }
  return out
}

const truthy = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.length > 0
  if (v !== null && typeof v === 'object') return Object.keys(v).length > 0
  return Boolean(v)
}

const LITERALS: Record<string, unknown> = { true: true, false: false, null: null, undefined: undefined }

function compare(op: string, left: unknown, right: unknown): boolean {
  switch (op) {
    case '==':
    case '===':
      return left === right || String(left) === String(right)
    case '!=':
    case '!==':
      return !(left === right || String(left) === String(right))
    case '>':
      return Number(left) > Number(right)
    case '>=':
      return Number(left) >= Number(right)
    case '<':
      return Number(left) < Number(right)
    case '<=':
      return Number(left) <= Number(right)
    case 'contains':
      if (Array.isArray(left)) return left.some((v) => v === right || String(v) === String(right))
      return String(left ?? '').includes(String(right ?? ''))
    case 'startsWith':
      return String(left ?? '').startsWith(String(right ?? ''))
    case 'endsWith':
      return String(left ?? '').endsWith(String(right ?? ''))
    case 'matches':
      try {
        return new RegExp(String(right ?? '')).test(String(left ?? ''))
      } catch {
        throw new WhenError(`invalid regular expression: ${String(right)}`)
      }
    case 'in':
      if (Array.isArray(right)) return right.some((v) => v === left || String(v) === String(left))
      return String(right ?? '').includes(String(left ?? ''))
    default:
      throw new WhenError(`unknown operator "${op}"`)
  }
}

const COMPARISON_OPS = new Set(['==', '===', '!=', '!==', '>', '>=', '<', '<=', ...WORD_OPS])

class Parser {
  private pos = 0
  constructor(
    private readonly tokens: Token[],
    private readonly scope: Record<string, unknown>,
  ) {}

  parse(): boolean {
    const value = this.or()
    if (this.pos < this.tokens.length) throw new WhenError('unexpected trailing input in expression')
    return truthy(value)
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private or(): unknown {
    let left = this.and()
    for (;;) {
      const token = this.peek()
      if (token?.t !== 'op' || token.v !== '||') return left
      this.pos++
      const right = this.and()
      left = truthy(left) || truthy(right)
    }
  }

  private and(): unknown {
    let left = this.unary()
    for (;;) {
      const token = this.peek()
      if (token?.t !== 'op' || token.v !== '&&') return left
      this.pos++
      const right = this.unary()
      left = truthy(left) && truthy(right)
    }
  }

  private unary(): unknown {
    const token = this.peek()
    if (token?.t === 'op' && token.v === '!') {
      this.pos++
      return !truthy(this.unary())
    }
    return this.comparison()
  }

  private comparison(): unknown {
    const left = this.operand()
    const token = this.peek()
    if (token?.t === 'op' && COMPARISON_OPS.has(token.v)) {
      this.pos++
      return compare(token.v, left, this.operand())
    }
    return left
  }

  private operand(): unknown {
    const token = this.peek()
    if (!token) throw new WhenError('expression ended early')
    this.pos++
    if (token.t === '(') {
      const value = this.or()
      const close = this.peek()
      if (close?.t !== ')') throw new WhenError('missing closing parenthesis')
      this.pos++
      return value
    }
    if (token.t === 'num' || token.t === 'str') return token.v
    if (token.t === 'path') {
      if (token.v in LITERALS) return LITERALS[token.v]
      return lookupPath(this.scope, token.v)
    }
    throw new WhenError(`unexpected token "${token.t === 'op' ? token.v : token.t}"`)
  }
}

/** Evaluate a guard. Throws WhenError on a malformed expression — never on missing data. */
export function evaluateWhen(expression: string, scope: Record<string, unknown>): boolean {
  const trimmed = expression.trim()
  if (trimmed === '') return true
  return new Parser(tokenize(trimmed), scope).parse()
}
