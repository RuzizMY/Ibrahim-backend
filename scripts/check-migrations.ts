/**
 * Zero-downtime lint for drizzle migrations (`npm run db:check`).
 *
 * Scans drizzle/NNNN_*.sql newer than BASELINE and fails on statements that take
 * long or strong locks on a live table. The procedure each rule points at is in
 * docs/MIGRATIONS.md. Existing migrations (<= BASELINE) are never rewritten — they
 * already ran — so they are not checked unless `--all` is passed (report only).
 *
 *   npm run db:check                 # migrations after the baseline; exit 1 on errors
 *   npm run db:check -- --all        # every migration, report only (exit 0)
 *   npm run db:check -- --since 80   # override the baseline
 *
 * Escape hatch, for a reviewed exception — a comment in the statement's chunk:
 *   -- check-migrations: allow <rule> [<rule> ...]       this statement only
 *   -- check-migrations: allow-file <rule> [<rule> ...]  the whole file
 *   -- check-migrations: prebuilt-concurrently           index built CONCURRENTLY by hand
 *                                                        before deploy (needs IF NOT EXISTS)
 *   -- check-migrations: allow-file prebuilt-concurrently   the same, for every index in the file
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Latest migration when this check was introduced. Everything after it is checked. */
export const BASELINE = 87

export type Rule =
  | 'index-not-concurrent'
  | 'concurrently-in-transaction'
  | 'lock-timeout'
  | 'add-column-not-null'
  | 'volatile-default'
  | 'set-not-null'
  | 'alter-column-type'
  | 'constraint-not-valid'
  | 'destructive'

export interface Finding {
  file: string
  rule: Rule
  statement: string
  message: string
}

const MESSAGES: Record<Rule, string> = {
  'index-not-concurrent':
    'CREATE INDEX on an existing table blocks writes for the whole build. Build it CONCURRENTLY by hand first, ' +
    'then keep `CREATE INDEX IF NOT EXISTS` here marked `-- check-migrations: prebuilt-concurrently`.',
  'concurrently-in-transaction':
    'drizzle-kit migrate runs every pending migration in ONE transaction, where CONCURRENTLY is refused. ' +
    'Run it out-of-band and use the prebuilt-concurrently marker here instead.',
  'lock-timeout':
    'This file locks an existing table but never sets a lock timeout; a lock queued behind a long query ' +
    "blocks every query after it. Start the file with `SET LOCAL lock_timeout = '5s';`.",
  'add-column-not-null':
    'ADD COLUMN ... NOT NULL without a DEFAULT fails on a non-empty table and breaks old code still inserting ' +
    'without it. Add it nullable (or with a constant DEFAULT), backfill, then constrain.',
  'volatile-default':
    'A volatile DEFAULT (random(), gen_random_uuid(), clock_timestamp()) rewrites the whole table under an ' +
    'ACCESS EXCLUSIVE lock. Add the column without it, backfill in batches, then SET DEFAULT.',
  'set-not-null':
    'SET NOT NULL scans the whole table under ACCESS EXCLUSIVE. Add `CHECK (col IS NOT NULL) NOT VALID`, ' +
    'VALIDATE it in a later migration, then SET NOT NULL (Postgres skips the scan).',
  'alter-column-type':
    'Changing a column type usually rewrites the table under ACCESS EXCLUSIVE. Expand/contract: add a new ' +
    'column, dual-write, backfill, switch reads, drop the old one later.',
  'constraint-not-valid':
    'ADD CONSTRAINT (FOREIGN KEY / CHECK) validates every row under a strong lock. Add it NOT VALID, then ' +
    '`VALIDATE CONSTRAINT` in a separate migration.',
  destructive:
    'DROP / RENAME breaks the code still running during a rolling deploy. Contract phase only: ship code that ' +
    'no longer uses it first, then drop it in a later release with `-- check-migrations: allow destructive`.',
}

/** Split into statements on `;` and drizzle's breakpoint, respecting quotes, dollar quotes and comments. */
export function splitStatements(sql: string): string[] {
  const out: string[] = []
  let cur = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    const rest = sql.slice(i)
    if (rest.startsWith('--> statement-breakpoint')) {
      out.push(cur)
      cur = ''
      i += '--> statement-breakpoint'.length
      continue
    }
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i)
      const stop = end === -1 ? sql.length : end + 1
      cur += sql.slice(i, stop)
      i = stop
      continue
    }
    if (rest.startsWith('/*')) {
      const end = sql.indexOf('*/', i + 2)
      const stop = end === -1 ? sql.length : end + 2
      cur += sql.slice(i, stop)
      i = stop
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === ch && sql[j + 1] === ch) j += 2
        else if (sql[j] === ch) break
        else j++
      }
      cur += sql.slice(i, j + 1)
      i = j + 1
      continue
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(rest)
    if (dollar) {
      const tag = dollar[0]
      const end = sql.indexOf(tag, i + tag.length)
      const stop = end === -1 ? sql.length : end + tag.length
      cur += sql.slice(i, stop)
      i = stop
      continue
    }
    if (ch === ';') {
      out.push(cur)
      cur = ''
      i++
      continue
    }
    cur += ch
    i++
  }
  out.push(cur)
  return out.filter((s) => stripComments(s).trim().length > 0)
}

function stripComments(s: string): string {
  return s.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
}

/** `"ibrahim"."foo"` / ibrahim.foo / "foo" → foo */
function tableName(raw: string): string {
  const parts = raw.split('.')
  return parts[parts.length - 1]!.replace(/"/g, '').toLowerCase()
}

const IDENT = String.raw`(?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))?`

function directives(chunk: string, kind: 'allow' | 'allow-file'): Set<string> {
  const set = new Set<string>()
  const re = new RegExp(String.raw`--\s*check-migrations:\s*${kind}\s+([^\n]+)`, 'gi')
  for (const m of chunk.matchAll(re)) for (const r of m[1]!.trim().split(/[\s,]+/)) set.add(r)
  return set
}

export function checkMigrationSql(file: string, sqlText: string): Finding[] {
  const findings: Finding[] = []
  const fileAllow = directives(sqlText, 'allow-file')
  const created = new Set<string>()
  let lockTimeoutSet = false
  let lockTimeoutReported = false

  for (const chunk of splitStatements(sqlText)) {
    const stmt = stripComments(chunk).replace(/\s+/g, ' ').trim()
    const upper = stmt.toUpperCase()
    const allow = directives(chunk, 'allow')
    const prebuilt = /--\s*check-migrations:\s*prebuilt-concurrently/i.test(chunk) || fileAllow.has('prebuilt-concurrently')
    const short = stmt.length > 160 ? stmt.slice(0, 157) + '...' : stmt
    const flag = (rule: Rule, extra?: string) => {
      if (allow.has(rule) || fileAllow.has(rule)) return
      findings.push({ file, rule, statement: short, message: extra ? `${MESSAGES[rule]} ${extra}` : MESSAGES[rule] })
    }

    if (/^SET\s+(LOCAL\s+)?LOCK_TIMEOUT\b/.test(upper) || /SET_CONFIG\s*\(\s*'LOCK_TIMEOUT'/.test(upper)) {
      lockTimeoutSet = true
      continue
    }

    const createTable = new RegExp(String.raw`^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})`, 'i').exec(stmt)
    if (createTable) {
      created.add(tableName(createTable[1]!))
      continue
    }

    // does this statement lock a table that already exists (and so has traffic)?
    let lockedExisting = false

    const index = new RegExp(
      String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${IDENT}\s+)?ON\s+(?:ONLY\s+)?(${IDENT})`,
      'i',
    ).exec(stmt)
    if (index) {
      const concurrently = Boolean(index[1])
      const table = tableName(index[2]!)
      if (concurrently) flag('concurrently-in-transaction')
      else if (!created.has(table)) {
        if (prebuilt) {
          if (!/IF\s+NOT\s+EXISTS/i.test(stmt)) {
            flag('index-not-concurrent', 'A prebuilt index must use IF NOT EXISTS so this statement is a no-op.')
          }
        } else {
          flag('index-not-concurrent')
          lockedExisting = true
        }
      }
    }

    const alter = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${IDENT})\s+(.*)$`, 'i').exec(stmt)
    if (alter && !created.has(tableName(alter[1]!))) {
      lockedExisting = true
      const body = alter[2]!
      // one ALTER TABLE can carry several comma-separated actions
      for (const action of body.split(/,(?![^()]*\))/)) {
        const a = action.trim()
        const A = a.toUpperCase()
        if (/^ADD\s+(COLUMN\s+)?(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b)/.test(A)) {
          const notNull = /\bNOT\s+NULL\b/.test(A)
          const hasDefault = /\bDEFAULT\b/.test(A)
          if (notNull && !hasDefault) flag('add-column-not-null')
          if (hasDefault && /DEFAULT\s+[^,]*\b(RANDOM|GEN_RANDOM_UUID|UUID_GENERATE_V\d\w*|CLOCK_TIMESTAMP|TIMEOFDAY)\s*\(/.test(A)) {
            flag('volatile-default')
          }
          // an inline REFERENCES on a new column is a validated FK on the referenced table too
          if (/\bREFERENCES\b/.test(A)) flag('constraint-not-valid')
        } else if (/^ALTER\s+(COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL/.test(A)) {
          flag('set-not-null')
        } else if (/^ALTER\s+(COLUMN\s+)?\S+\s+(SET\s+DATA\s+)?TYPE\b/.test(A)) {
          flag('alter-column-type')
        } else if (/^ADD\s+(CONSTRAINT\s+\S+\s+)?(FOREIGN\s+KEY|CHECK)\b/.test(A) && !/\bNOT\s+VALID\b/.test(A)) {
          flag('constraint-not-valid')
        } else if (/^DROP\s+COLUMN\b/.test(A)) {
          flag('destructive')
        } else if (/^RENAME\b/.test(A)) {
          flag('destructive')
        }
      }
    }

    if (/^DROP\s+TABLE\b/.test(upper)) {
      flag('destructive')
      lockedExisting = true
    }
    if (/^DROP\s+INDEX\b/.test(upper) && !/^DROP\s+INDEX\s+CONCURRENTLY\b/.test(upper)) {
      lockedExisting = true
    }
    if (/^CREATE\s+(OR\s+REPLACE\s+)?TRIGGER\b/.test(upper)) {
      const on = new RegExp(String.raw`\sON\s+(${IDENT})`, 'i').exec(stmt)
      if (on && !created.has(tableName(on[1]!))) lockedExisting = true
    }

    if (lockedExisting && !lockTimeoutSet && !lockTimeoutReported) {
      lockTimeoutReported = true
      flag('lock-timeout')
    }
  }
  return findings
}

export function migrationFiles(dir: string, since: number | null): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .filter((f) => since === null || Number(f.slice(0, 4)) > since)
    .sort()
}

function main(): void {
  const args = process.argv.slice(2)
  const all = args.includes('--all')
  const sinceIdx = args.indexOf('--since')
  const since = all ? null : sinceIdx >= 0 ? Number(args[sinceIdx + 1]) : BASELINE
  const dir = resolve(process.cwd(), 'drizzle')
  const files = migrationFiles(dir, since)
  const findings = files.flatMap((f) => checkMigrationSql(f, readFileSync(join(dir, f), 'utf8')))

  for (const f of findings) {
    console.log(`${f.file}  [${f.rule}]\n    ${f.statement}\n    → ${f.message}\n`)
  }
  const scope = since === null ? 'all migrations' : `migrations after ${String(since).padStart(4, '0')}`
  console.log(`db:check — ${files.length} file(s) in ${scope}, ${findings.length} finding(s). See docs/MIGRATIONS.md.`)
  if (findings.length > 0 && !all) process.exit(1)
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(entry).href) main()
