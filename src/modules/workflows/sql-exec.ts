/**
 * `sql_exec` — one INSERT / UPDATE / DELETE with every `{{path}}` BOUND.
 *
 * `sql_transform` is a read by construction and stays one. This is the write,
 * and the whole risk of it is the values: a run input is whatever a webhook
 * caller sent, so a reference is never rendered into the statement the way an
 * action template is rendered into a message — it becomes a driver placeholder
 * and the value travels beside the text.
 *
 * That is also why a reference inside a quoted string is REFUSED rather than
 * bound: `'{{ctx.input.name}}'` would reach the database as the literal text
 * `$1`, an UPDATE that matches nothing and says so to nobody.
 */

export type SqlExecDialect = 'postgresql' | 'mysql'

type Part = string | { ref: string }

interface Scan {
  issues: string[]
  parts: Part[]
  /** the statement with strings and comments blanked — what the keyword checks read */
  code: string
}

const REF_RE = /^\{\{\s*([\w.$-]+)\s*\}\}/

function scan(sql: string): Scan {
  const issues: string[] = []
  const parts: Part[] = []
  let text = ''
  let code = ''
  let quotedRef = false
  let i = 0

  const flush = () => {
    if (text) parts.push(text)
    text = ''
  }
  const take = (n: number, isCode: boolean) => {
    const chunk = sql.slice(i, i + n)
    text += chunk
    code += isCode ? chunk : ' '
    i += n
  }
  /** copy a quoted span or comment through unchanged, noting what cannot be honoured inside it */
  const skipTo = (end: string, opts: { doubling?: boolean; literal?: boolean }) => {
    while (i < sql.length) {
      if (sql.startsWith('{{', i) && REF_RE.test(sql.slice(i))) quotedRef = true
      if (opts.literal && sql[i] === '\\') {
        issues.push('a backslash inside a quoted string is not supported — bind the value as a {{reference}} instead')
      }
      if (sql.startsWith(end, i)) {
        if (opts.doubling && sql.startsWith(end + end, i)) {
          take(end.length * 2, false)
          continue
        }
        take(end.length, false)
        return
      }
      take(1, false)
    }
  }

  while (i < sql.length) {
    const ch = sql[i]!
    if (ch === "'" || ch === '"' || ch === '`') {
      take(1, false)
      skipTo(ch, { doubling: true, literal: true })
    } else if (sql.startsWith('--', i)) {
      skipTo('\n', {})
    } else if (sql.startsWith('/*', i)) {
      take(2, false)
      skipTo('*/', {})
    } else if (sql.startsWith('{{', i)) {
      const m = REF_RE.exec(sql.slice(i))
      if (!m) {
        take(2, true)
        continue
      }
      flush()
      parts.push({ ref: m[1]! })
      code += ' ? '
      i += m[0].length
    } else {
      take(1, true)
    }
  }
  flush()

  if (quotedRef) {
    issues.push(
      "a {{reference}} sits inside quotes or a comment — write it bare (name = {{ctx.input.name}}, not '{{ctx.input.name}}'): the value is bound, never pasted into the text",
    )
  }
  const statement = code.trim().replace(/;[\s;]*$/, '')
  if (statement.length === 0) issues.push('the statement is empty')
  if (statement.includes(';')) issues.push('only a single statement is allowed')
  if (/\$\d/.test(statement)) issues.push('write values as {{references}}, not as $1-style placeholders')
  const verb = /^\s*(insert|update|delete)\b/i.exec(statement)?.[1]?.toLowerCase()
  if (!verb) {
    issues.push('sql_exec runs one INSERT, UPDATE or DELETE — use sql_transform or a query task to read')
  } else if (verb !== 'insert' && !/\bwhere\b/i.test(statement)) {
    issues.push(`${verb.toUpperCase()} without a WHERE would touch every row — add one`)
  }
  return { issues: [...new Set(issues)], parts, code }
}

/** Everything wrong with a statement, for the save-time check. Empty means it can run. */
export function sqlExecIssues(sql: string): string[] {
  return scan(sql).issues
}

export interface BoundSqlExec {
  query: string
  params: unknown[]
  /** the reference each parameter came from, in order — for the preview */
  refs: string[]
}

const bindable = (value: unknown): unknown => {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return JSON.stringify(value)
}

/**
 * Turn the statement into driver text + positional values. A reference that
 * resolves to nothing is an ERROR, not NULL: `SET name = NULL` because a caller
 * forgot a field is data loss that looks like a successful run.
 */
export function bindSqlExec(sql: string, dialect: SqlExecDialect, resolve: (path: string) => unknown): BoundSqlExec {
  const scanned = scan(sql)
  if (scanned.issues.length > 0) throw new Error(`sql_exec: ${scanned.issues.join('; ')}`)
  // mysql2 substitutes `?` client-side and does not know a string from a statement
  if (dialect === 'mysql' && sql.includes('?')) {
    throw new Error('sql_exec: a literal "?" cannot be used against a MySQL connection — bind the value as a {{reference}}')
  }
  const params: unknown[] = []
  const refs: string[] = []
  let query = ''
  for (const part of scanned.parts) {
    if (typeof part === 'string') {
      query += part
      continue
    }
    const value = resolve(part.ref)
    if (value === undefined) throw new Error(`sql_exec: no value for {{${part.ref}}} in this run`)
    params.push(bindable(value))
    refs.push(part.ref)
    query += dialect === 'postgresql' ? `$${params.length}` : '?'
  }
  return { query: query.trim().replace(/;[\s;]*$/, ''), params, refs }
}
