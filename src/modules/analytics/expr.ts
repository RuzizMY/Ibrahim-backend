import { errors } from '../../lib/errors.js'

/**
 * PLAN_12 D0 — calculated-field expressions (§6).
 *
 * A semantic field's `expression` is inlined into the SELECT list, so unlike a
 * filter value it cannot be a bound parameter. It is therefore tokenized once
 * and used twice: `validateExpression` refuses anything that is not an
 * identifier, a literal, an allowed operator or an allowed scalar function
 * (checked before the row is ever stored), and `qualifyExpression` re-emits the
 * same tokens with every identifier quoted and bound to a table alias, so the
 * compiled statement cannot be ambiguous once a join is in play.
 *
 * Aggregates are refused here — the field's `agg` column owns aggregation, and
 * allowing `SUM()` in an expression would nest one aggregate inside another.
 *
 * This is not a substitute for the read-only transaction the query still runs
 * in. It exists so a stored field cannot smuggle a second statement, and so
 * D5's row-level policies compile against expressions whose shape is known.
 */

const KEYWORDS = new Set([
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'IS',
  'NULL',
  'IN',
  'BETWEEN',
  'LIKE',
  'AS',
  'TRUE',
  'FALSE',
  'INTERVAL',
])

/**
 * Scalar functions only, and only ones PostgreSQL and MySQL spell the same way.
 * A dialect-specific function belongs in the dataset's own query, which the
 * author already controls end to end.
 */
const FUNCTIONS = new Set([
  'COALESCE',
  'NULLIF',
  'ABS',
  'ROUND',
  'CEIL',
  'CEILING',
  'FLOOR',
  'LOWER',
  'UPPER',
  'TRIM',
  'LENGTH',
  'CONCAT',
  'SUBSTRING',
  'REPLACE',
  'CAST',
  'GREATEST',
  'LEAST',
  'MOD',
  'POWER',
  'SQRT',
  'SIGN',
  'EXP',
  'LN',
  'DATE',
  'YEAR',
  'MONTH',
  'DAY',
  'HOUR',
  'MINUTE',
  'SECOND',
])

/** Aggregates are the `agg` column's job. Refused here so nothing nests. */
const AGGREGATES = new Set([
  'SUM',
  'COUNT',
  'AVG',
  'MIN',
  'MAX',
  'MEDIAN',
  'PERCENTILE_CONT',
  'PERCENTILE_DISC',
  'STDDEV',
  'VARIANCE',
  'ARRAY_AGG',
  'STRING_AGG',
  'GROUP_CONCAT',
])

/** Type names that may follow CAST(x AS …). */
const CAST_TYPES = new Set([
  'INT',
  'INTEGER',
  'BIGINT',
  'SMALLINT',
  'DECIMAL',
  'NUMERIC',
  'REAL',
  'FLOAT',
  'DOUBLE',
  'PRECISION',
  'TEXT',
  'VARCHAR',
  'CHAR',
  'DATE',
  'TIME',
  'TIMESTAMP',
  'BOOLEAN',
  'SIGNED',
  'UNSIGNED',
])

const OPERATORS = ['||', '<=', '>=', '<>', '!=', '=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', '.']

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const ALIAS_RE = /^_j[0-9]{1,2}$/

type TokenType = 'string' | 'number' | 'ident' | 'alias' | 'keyword' | 'func' | 'op'

interface Token {
  type: TokenType
  /** source text, already unquoted for `ident` */
  value: string
}

const reject = (message: string, expression: string): never => {
  throw errors.badRequest('invalid_expression', message, { expression })
}

function tokenize(raw: string): Token[] {
  const expression = raw.trim()
  if (expression.length === 0) reject('expression is empty', raw)
  if (expression.length > 2000) reject('expression is too long', raw)
  if (expression.includes(';')) reject('an expression may not contain ";"', raw)
  if (expression.includes('--') || expression.includes('/*') || expression.includes('*/')) {
    reject('an expression may not contain a comment', raw)
  }

  const tokens: Token[] = []
  let depth = 0
  let i = 0

  while (i < expression.length) {
    const ch = expression[i]!

    if (/\s/.test(ch)) {
      i += 1
      continue
    }

    // string literal — '' is an escaped quote
    if (ch === "'") {
      let j = i + 1
      let closed = false
      while (j < expression.length) {
        if (expression[j] === "'") {
          if (expression[j + 1] === "'") {
            j += 2
            continue
          }
          closed = true
          j += 1
          break
        }
        j += 1
      }
      if (!closed) reject('unterminated string literal', raw)
      tokens.push({ type: 'string', value: expression.slice(i, j) })
      i = j
      continue
    }

    // quoted identifier
    if (ch === '"') {
      const end = expression.indexOf('"', i + 1)
      if (end === -1) reject('unterminated quoted identifier', raw)
      const name = expression.slice(i + 1, end)
      if (!IDENT_RE.test(name)) reject(`"${name}" is not a valid identifier`, raw)
      tokens.push({ type: ALIAS_RE.test(name) ? 'alias' : 'ident', value: name })
      i = end + 1
      continue
    }

    if (ch === '`') reject('backtick quoting is not allowed — the compiler quotes identifiers', raw)

    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < expression.length && /[0-9.]/.test(expression[j]!)) j += 1
      tokens.push({ type: 'number', value: expression.slice(i, j) })
      i = j
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < expression.length && /[A-Za-z0-9_]/.test(expression[j]!)) j += 1
      const word = expression.slice(i, j)
      const upper = word.toUpperCase()
      let k = j
      while (k < expression.length && /\s/.test(expression[k]!)) k += 1
      const isCall = expression[k] === '('

      if (isCall) {
        if (AGGREGATES.has(upper)) {
          reject(`${word}() is an aggregation — declare it with the field's "agg" instead of inside the expression`, raw)
        }
        if (!FUNCTIONS.has(upper)) reject(`function ${word}() is not allowed`, raw)
        tokens.push({ type: 'func', value: word })
      } else if (KEYWORDS.has(upper) || CAST_TYPES.has(upper)) {
        tokens.push({ type: 'keyword', value: word })
      } else {
        if (AGGREGATES.has(upper)) reject(`${word} is an aggregation and may not appear in an expression`, raw)
        tokens.push({ type: ALIAS_RE.test(word) ? 'alias' : 'ident', value: word })
      }
      i = j
      continue
    }

    const op = OPERATORS.find((candidate) => expression.startsWith(candidate, i))
    if (!op) reject(`unexpected character "${ch}"`, raw)
    if (op === '(') depth += 1
    if (op === ')') {
      depth -= 1
      if (depth < 0) reject('unbalanced parentheses', raw)
    }
    tokens.push({ type: 'op', value: op! })
    i += op!.length
  }

  if (depth !== 0) reject('unbalanced parentheses', raw)
  return tokens
}

export interface ExpressionInfo {
  /** bare column identifiers used, lowercased */
  identifiers: string[]
  /** join aliases the expression reaches into (`_j0`, …) */
  aliases: string[]
}

/**
 * Allow-list check. Returns the identifiers it saw so the planner can confirm
 * every join alias mentioned still exists on the dataset — a join can be
 * deleted after a field referencing it was stored.
 */
export function validateExpression(raw: string, opts: { allowedAliases?: string[] } = {}): ExpressionInfo {
  const tokens = tokenize(raw)
  const identifiers: string[] = []
  const aliases: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.type === 'alias') {
      aliases.push(token.value)
      // an alias is only meaningful as `_jN.column`
      const dot = tokens[i + 1]
      const column = tokens[i + 2]
      if (!dot || dot.value !== '.' || !column || column.type !== 'ident') {
        reject(`join alias ${token.value} must be used as ${token.value}.column`, raw)
      }
      identifiers.push(column!.value.toLowerCase())
      i += 2
      continue
    }
    if (token.type === 'ident') {
      const next = tokens[i + 1]
      if (next && next.value === '.') {
        reject(
          `"${token.value}." is not addressable — a dataset is a single subquery; only join aliases may be qualified`,
          raw,
        )
      }
      identifiers.push(token.value.toLowerCase())
    }
  }

  const allowed = new Set(opts.allowedAliases ?? [])
  for (const alias of aliases) {
    if (!allowed.has(alias)) {
      reject(`expression references join alias ${alias}, but the dataset declares no such join`, raw)
    }
  }

  return { identifiers: [...new Set(identifiers)], aliases: [...new Set(aliases)] }
}

/**
 * Re-emit the expression with every identifier quoted for the target dialect and
 * every unqualified column bound to `table`. A calculated field written as
 * `revenue - cost` compiles to `_ds."revenue" - _ds."cost"`, which stays correct
 * once a join puts a second `revenue` in scope.
 *
 * `has`, when given, is asked whether a table really carries a column; one it
 * does not is emitted as `NULL`. The broker passes it, because a side read out
 * of a file or a document store has only the columns its rows had — and a side
 * that came back EMPTY has none, which is the case a reconciliation most needs
 * answered rather than refused.
 */
export function qualifyExpression(
  raw: string,
  opts: { table: string; quote: (identifier: string) => string; has?: (table: string, column: string) => boolean },
): string {
  const tokens = tokenize(raw)
  const parts: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.type === 'alias') {
      const column = tokens[i + 2]
      const known = opts.has ? opts.has(token.value, column!.value) : true
      parts.push(known ? `${token.value}.${opts.quote(column!.value)}` : 'NULL')
      i += 2
      continue
    }
    if (token.type === 'ident') {
      const known = opts.has ? opts.has(opts.table, token.value) : true
      parts.push(known ? `${opts.table}.${opts.quote(token.value)}` : 'NULL')
      continue
    }
    if (token.type === 'func') {
      parts.push(token.value.toUpperCase())
      continue
    }
    parts.push(token.value)
  }

  // spaces around word tokens only; operators and parens keep tight spacing
  return parts
    .map((part, index) => {
      const previous = parts[index - 1]
      const needsSpace =
        index > 0 &&
        part !== ',' &&
        part !== ')' &&
        previous !== '(' &&
        !(previous !== undefined && /^[A-Z_]+$/.test(previous) && part === '(')
      return needsSpace ? ` ${part}` : part
    })
    .join('')
    .trim()
}

/** True when the expression is a bare column reference — the common case. */
export function isPlainColumn(expression: string): boolean {
  return IDENT_RE.test(expression.trim())
}
