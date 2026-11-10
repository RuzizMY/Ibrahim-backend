import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * docs/CLICKHOUSE.md §3 — the ClickHouse schema migration format. Drizzle owns Postgres
 * only; this is the telemetry store's own, deliberately small runner:
 *
 *   - versioned files `NNNN_name.sql` in `src/clickhouse/migrations/`, applied in order
 *   - several statements per file, `;`-separated (ClickHouse's HTTP interface takes one each)
 *   - every statement must be IDEMPOTENT (`IF NOT EXISTS` / `IF EXISTS`), because the API,
 *     the ingest process and a second replica can all boot at once and there is no lock that
 *     would make "apply exactly once" true across them — "applying twice is harmless" is the
 *     property relied on instead
 *   - DESTRUCTIVE statements (drop, truncate, delete, update, rename, detach, modify) are
 *     refused unless the caller passes `allowDestructive` — never at boot
 *   - an applied file whose checksum changed refuses to boot: a migration is history
 *
 * `{{database}}` and `{{cold_after}}` are substituted at apply time. The checksum is over the
 * file as written, so changing CLICKHOUSE_COLD_AFTER does not count as editing history.
 */

export interface MigrationFile {
  version: string
  name: string
  checksum: string
  statements: string[]
}

export class MigrationError extends Error {
  constructor(
    readonly code: 'bad_name' | 'not_idempotent' | 'destructive' | 'checksum_changed' | 'duplicate_version',
    message: string,
  ) {
    super(message)
    this.name = 'MigrationError'
  }
}

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/

/**
 * Split on `;` and drop `--` comments, both only OUTSIDE single-quoted strings, backtick or
 * double-quoted identifiers. Our migrations are ours, so this needs to be correct for SQL we
 * write — it is not a general ClickHouse lexer.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    if (quote) {
      cur += ch
      if (ch === '\\') {
        cur += sql[++i] ?? ''
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      cur += ch
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      cur += '\n'
    } else if (ch === ';') {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** Strip string literals so a keyword inside a value (`'DROP'`) is not mistaken for SQL. */
const skeleton = (stmt: string): string => stmt.replace(/'(?:\\.|[^'\\])*'/g, "''").replace(/\s+/g, ' ').toUpperCase()

const DESTRUCTIVE: RegExp[] = [
  /^DROP\b/,
  /^TRUNCATE\b/,
  /^DELETE\b/,
  /^RENAME\b/,
  /^EXCHANGE\b/,
  /^DETACH\b/,
  /^ALTER\b.*\b(DROP|DELETE|UPDATE|MODIFY|RENAME|CLEAR|DETACH|REPLACE|MOVE|FREEZE|REMOVE)\b/,
  /\bOR REPLACE\b/,
]

/** Why a statement may not run at boot, or null when it may. */
export function lintStatement(stmt: string, opts: { allowDestructive?: boolean } = {}): MigrationError | null {
  const s = skeleton(stmt)
  if (!opts.allowDestructive && DESTRUCTIVE.some((re) => re.test(s))) {
    return new MigrationError('destructive', `destructive statement refused without --allow-destructive: ${stmt.slice(0, 120)}`)
  }
  if (/^CREATE\b/.test(s) && !/^CREATE (TEMPORARY )?(TABLE|DATABASE|MATERIALIZED VIEW|VIEW|DICTIONARY|FUNCTION) IF NOT EXISTS\b/.test(s)) {
    return new MigrationError('not_idempotent', `CREATE must say IF NOT EXISTS: ${stmt.slice(0, 120)}`)
  }
  if (/^ALTER\b.*\bADD (COLUMN|INDEX|PROJECTION|CONSTRAINT|STATISTICS)\b/.test(s) && !/\bADD (COLUMN|INDEX|PROJECTION|CONSTRAINT|STATISTICS) IF NOT EXISTS\b/.test(s)) {
    return new MigrationError('not_idempotent', `ALTER … ADD must say IF NOT EXISTS: ${stmt.slice(0, 120)}`)
  }
  return null
}

export function parseMigration(fileName: string, text: string, opts: { allowDestructive?: boolean } = {}): MigrationFile {
  const m = FILE_RE.exec(fileName)
  if (!m) throw new MigrationError('bad_name', `migration file must be NNNN_name.sql: ${fileName}`)
  const statements = splitStatements(text)
  for (const stmt of statements) {
    const problem = lintStatement(stmt, opts)
    if (problem) throw new MigrationError(problem.code, `${fileName}: ${problem.message}`)
  }
  return {
    version: m[1]!,
    name: m[2]!,
    checksum: createHash('sha256').update(text).digest('hex'),
    statements,
  }
}

export async function loadMigrations(dir: string, opts: { allowDestructive?: boolean } = {}): Promise<MigrationFile[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const files = names.filter((n) => n.endsWith('.sql')).sort()
  const out: MigrationFile[] = []
  for (const name of files) out.push(parseMigration(name, await readFile(join(dir, name), 'utf8'), opts))
  const seen = new Set<string>()
  for (const f of out) {
    if (seen.has(f.version)) throw new MigrationError('duplicate_version', `two migrations share version ${f.version}`)
    seen.add(f.version)
  }
  return out
}

export interface AppliedMigration {
  version: string
  checksum: string
}

/**
 * What still has to run. An applied migration whose file changed is a refusal, never a
 * silent re-run: the statements already took effect, and re-running an edited one would
 * leave the store in a shape no migration describes.
 */
export function pendingMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationFile[] {
  const byVersion = new Map(applied.map((a) => [a.version, a.checksum]))
  for (const f of files) {
    const prior = byVersion.get(f.version)
    if (prior !== undefined && prior !== f.checksum) {
      throw new MigrationError(
        'checksum_changed',
        `clickhouse migration ${f.version}_${f.name} was edited after it was applied — add a new migration instead`,
      )
    }
  }
  return files.filter((f) => !byVersion.has(f.version))
}

/** `{{database}}` / `{{cold_after}}` → their values. Identifiers only; never a caller value. */
export function render(stmt: string, vars: { database: string; coldAfterSeconds: number }): string {
  return stmt.replaceAll('{{database}}', vars.database).replaceAll('{{cold_after}}', String(vars.coldAfterSeconds))
}
