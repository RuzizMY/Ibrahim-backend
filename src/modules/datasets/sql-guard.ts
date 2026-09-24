import { errors } from '../../lib/errors.js'

/**
 * A static read-only check for SQL somebody OTHER than the author wrote — today,
 * the assistant's `createDataset` proposal.
 *
 * It is not the security boundary and does not pretend to be: every dataset query
 * still runs through `query-proxy`, inside a READ ONLY transaction, wrapped in a
 * LIMIT and a statement timeout. What this adds is the refusal BEFORE a human is
 * asked to approve anything. A statement that could only ever fail (or that asks
 * for something a dashboard never needs — a lock, a sleep, a file read) is refused
 * here with a reason the model can act on, so the approver only ever reads a
 * plain SELECT.
 *
 * Deliberately conservative: a false refusal costs the model one more round, a
 * false pass costs a human's trust in the approval card. So it denies by keyword
 * over the statement with every literal and comment blanked out, which means a
 * word inside a string ('DELETE me') never trips it, and a word in the code
 * always does — including a column literally named `update`, which can be
 * written quoted.
 */

export type SqlGuardDialect = 'postgresql' | 'mysql'

export const DATASET_SQL_MAX_LENGTH = 20_000

/** Statement keywords that write, lock, change the session or leave the database. */
const DENIED_KEYWORDS = [
  'insert', 'update', 'delete', 'merge', 'upsert', 'truncate',
  'drop', 'alter', 'create', 'rename', 'comment',
  'grant', 'revoke',
  'copy', 'load', 'handler', 'import',
  'call', 'exec', 'execute', 'do', 'prepare', 'deallocate',
  'lock', 'unlock',
  'set', 'reset',
  'begin', 'commit', 'rollback', 'savepoint', 'release', 'start',
  'vacuum', 'analyze', 'reindex', 'cluster', 'refresh',
  'listen', 'notify', 'unlisten',
  'into', 'outfile', 'dumpfile',
] as const

/**
 * Functions a read-only transaction does NOT stop: they sleep, read the server's
 * filesystem, reach another server, signal a backend or take an advisory lock.
 */
const DENIED_FUNCTIONS = [
  'sleep', 'pg_sleep', 'pg_sleep_for', 'pg_sleep_until', 'benchmark',
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file', 'pg_ls_logdir', 'pg_ls_waldir',
  'lo_import', 'lo_export', 'lo_get', 'lo_open', 'load_file',
  'dblink', 'dblink_exec', 'dblink_connect', 'dblink_send_query',
  'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_rotate_logfile',
  'set_config', 'current_setting',
  'pg_advisory_lock', 'pg_advisory_xact_lock', 'pg_try_advisory_lock', 'get_lock', 'release_lock',
  'nextval', 'setval',
  'query_to_xml', 'query_to_xml_and_xmlschema', 'table_to_xml',
  'sys_exec', 'sys_eval',
] as const

const KEYWORD_RE = new RegExp(`\\b(${DENIED_KEYWORDS.join('|')})\\b`, 'i')
const FUNCTION_RE = new RegExp(`\\b(${DENIED_FUNCTIONS.join('|')}|dblink_\\w+|lo_\\w+|pg_advisory_\\w+)\\s*\\(`, 'i')

/**
 * The statement with every string literal, quoted identifier and comment replaced
 * by spaces, so what remains is only what the database would parse as code.
 * An unterminated literal or comment is refused: its end is exactly where the
 * interesting part of an injection would be.
 */
export function blankLiterals(sql: string, dialect: SqlGuardDialect): string {
  let out = ''
  let i = 0
  const n = sql.length
  const blank = (from: number, to: number) => {
    out += ' '.repeat(to - from)
    i = to
  }
  const unterminated = (what: string) => {
    throw errors.badRequest('sql_unterminated', `The query has an unterminated ${what}`)
  }

  while (i < n) {
    const c = sql[i]!
    const next = sql[i + 1]

    // -- line comment (both), # line comment (mysql)
    if ((c === '-' && next === '-') || (dialect === 'mysql' && c === '#')) {
      const end = sql.indexOf('\n', i)
      blank(i, end === -1 ? n : end)
      continue
    }

    // /* block comment */ — nested in postgres, not in mysql
    if (c === '/' && next === '*') {
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (dialect === 'postgresql' && sql[j] === '/' && sql[j + 1] === '*') {
          depth++
          j += 2
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--
          j += 2
        } else {
          j++
        }
      }
      if (depth > 0) unterminated('comment')
      blank(i, j)
      continue
    }

    // 'string' — '' doubling everywhere; backslash escapes in mysql, and in pg only for E'…'
    if (c === "'") {
      const escapes = dialect === 'mysql' || /(^|[^A-Za-z0-9_$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i))
      let j = i + 1
      while (j < n) {
        if (escapes && sql[j] === '\\') {
          j += 2
          continue
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2
            continue
          }
          break
        }
        j++
      }
      if (j >= n) unterminated('string')
      blank(i, j + 1)
      continue
    }

    // "identifier" (pg, and mysql in ANSI mode or as a string) · `identifier` (mysql)
    if (c === '"' || (dialect === 'mysql' && c === '`')) {
      let j = i + 1
      while (j < n) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) {
            j += 2
            continue
          }
          break
        }
        if (dialect === 'mysql' && c === '"' && sql[j] === '\\') {
          j += 2
          continue
        }
        j++
      }
      if (j >= n) unterminated(c === '`' ? 'identifier' : 'quoted identifier')
      blank(i, j + 1)
      continue
    }

    // $tag$ … $tag$ (pg). `$1` is a parameter, not a quote.
    if (dialect === 'postgresql' && c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length)
        if (close === -1) unterminated('dollar-quoted string')
        blank(i, close + tag[0].length)
        continue
      }
    }

    out += c
    i++
  }
  return out
}

/**
 * Refuse anything that is not one plain read. Returns the statement with trailing
 * semicolons removed — the shape `query-proxy` wants — so the caller stores what
 * was checked rather than re-deriving it.
 */
export function assertReadOnlySql(sql: string, dialect: SqlGuardDialect): string {
  const query = sql.trim().replace(/;+\s*$/, '').trim()
  if (query.length === 0) throw errors.badRequest('empty_query', 'The query is empty')
  if (query.length > DATASET_SQL_MAX_LENGTH) {
    throw errors.badRequest('query_too_long', `The query is longer than ${DATASET_SQL_MAX_LENGTH} characters`)
  }

  // dataset variables ({{name}}) are bound as parameters at run time; blank them
  // so a variable called {{update}} is not read as the keyword
  const code = blankLiterals(query.replace(/\{\{\s*\$?[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g, (m) => ' '.repeat(m.length)), dialect)

  if (code.includes(';')) {
    throw errors.badRequest('multi_statement', 'Only one statement is allowed — remove every ";" inside the query')
  }
  if (!/^[\s(]*(select|with)\b/i.test(code)) {
    throw errors.badRequest('not_a_select', 'A dataset query must be a single SELECT (or WITH … SELECT)')
  }

  const keyword = KEYWORD_RE.exec(code)
  if (keyword) {
    throw errors.badRequest(
      'sql_not_read_only',
      `The query uses "${keyword[1]!.toUpperCase()}", which a read-only dataset query may not contain. ` +
        'If it is a column name, quote it.',
    )
  }
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(code) || /\block\s+in\s+share\s+mode\b/i.test(code)) {
    throw errors.badRequest('sql_not_read_only', 'The query takes row locks, which a dataset query may not do')
  }
  const fn = FUNCTION_RE.exec(code)
  if (fn) {
    throw errors.badRequest('sql_denied_function', `The query calls ${fn[1]}(), which a dataset query may not use`)
  }
  return query
}
