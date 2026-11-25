import { sql as rawSql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { pino } from 'pino'
import { config, isTest } from '../config.js'
import * as schema from './schema.js'

type ProcessRole = 'api' | 'worker' | 'ingest' | 'runtime'

/** Port 6543 is Supabase's transaction-mode pooler (Supavisor); 5432 is session mode / direct. */
export function isTransactionPoolerUrl(url: string): boolean {
  try {
    return new URL(url).port === '6543'
  } catch {
    return false
  }
}

/**
 * Everything the pool is built from, resolved once. Exported so the boot log and
 * tests can see what a given env turns into without opening a connection.
 */
export function resolveDbSettings(env: typeof config = config) {
  const role: ProcessRole = env.PROCESS_ROLE ?? 'api'
  const perRole: Record<ProcessRole, number | undefined> = {
    api: env.DB_POOL_MAX_API,
    worker: env.DB_POOL_MAX_WORKER,
    ingest: env.DB_POOL_MAX_INGEST,
    runtime: env.DB_POOL_MAX_RUNTIME,
  }
  const transactionPooler = isTransactionPoolerUrl(env.DATABASE_URL)
  // an explicit DB_PREPARE always wins; otherwise :6543 means transaction pooling → off
  const prepare = env.DB_PREPARE ?? !transactionPooler
  return {
    role,
    max: perRole[role] ?? env.DB_POOL_MAX,
    prepare,
    /** prepare=false is the signal that we are behind a transaction pooler */
    transactionPooling: transactionPooler || env.DB_PREPARE === false,
    statementTimeoutMs: env.DB_STATEMENT_TIMEOUT_MS,
    idleInTxTimeoutMs: env.DB_IDLE_IN_TX_TIMEOUT_MS,
  }
}

export const dbSettings = resolveDbSettings()

export interface PoolBudgetReport {
  /** per-process pool cap, in DB_POOL_ROLES order */
  processes: Array<{ role: ProcessRole; max: number }>
  planned: number
  reserve: number
  budget: number
  /** null when no budget is configured */
  fits: boolean | null
}

/**
 * Sum the pools every process of this deployment may open against the pooler's
 * client limit. Pure — the boot log and tests read the same answer.
 */
export function poolBudgetReport(env: typeof config = config): PoolBudgetReport {
  const roles = env.DB_POOL_ROLES.split(',')
    .map((r) => r.trim())
    .filter(Boolean)
  const processes = roles.map((r) => {
    if (r !== 'api' && r !== 'worker' && r !== 'ingest' && r !== 'runtime') {
      throw new Error(`DB_POOL_ROLES: unknown role "${r}" (api, worker, ingest, runtime)`)
    }
    const role = r as ProcessRole
    return { role, max: resolveDbSettings({ ...env, PROCESS_ROLE: role }).max }
  })
  const planned = processes.reduce((n, p) => n + p.max, 0)
  const budget = env.DB_POOL_BUDGET
  return {
    processes,
    planned,
    reserve: env.DB_POOL_RESERVE,
    budget,
    fits: budget > 0 ? planned + env.DB_POOL_RESERVE <= budget : null,
  }
}

const log = pino({ level: isTest ? 'silent' : config.LOG_LEVEL, base: { component: 'db' } })

// Supabase Postgres: all app tables live in the `ibrahim` schema. search_path is
// set as a startup connection parameter so every pooled connection sees it (falls
// back to public for anything unqualified we don't own).
//
// Behind a TRANSACTION pooler startup parameters (search_path, statement_timeout,
// idle_in_transaction_session_timeout) are not guaranteed to reach the server
// connection a transaction lands on, and nothing session-level (SET, LISTEN,
// advisory locks, named prepared statements) survives between transactions. The
// app relies on none of the session-level ones; the startup parameters must be set
// on the database role instead — see docs/MIGRATIONS.md "Connection pooling" — and
// verifySessionDefaults() below says so loudly at boot if they are not.
export const sql = postgres(config.DATABASE_URL, {
  // per process, per role — see DB_POOL_MAX in config.ts for why this is small
  max: dbSettings.max,
  /**
   * Give idle connections back instead of pinning `max` for the life of the process.
   * A pooler counts a client slot as taken whether or not we are using it, so a
   * mostly-idle worker holding five of them is five the API cannot have — and the
   * pooler refuses the overflow (`EMAXCONNSESSION`) rather than queuing it. It also
   * bounds the overlap during a dev-watch restart, where the outgoing process is
   * still holding its pool while the incoming one opens its own.
   */
  idle_timeout: config.DB_POOL_IDLE_TIMEOUT,
  /** recycle long-lived connections so a pooler restart cannot strand one forever */
  max_lifetime: 30 * 60,
  connect_timeout: 15,
  prepare: dbSettings.prepare,
  onnotice: () => {},
  connection: {
    search_path: config.DB_SCHEMA + ',public',
    // A runaway query or a transaction left open by a crashed handler holds locks and
    // a pooler slot until something kills it; these are that something. Work that
    // legitimately needs longer raises it for its own transaction with SET LOCAL.
    ...(dbSettings.statementTimeoutMs > 0 ? { statement_timeout: dbSettings.statementTimeoutMs } : {}),
    ...(dbSettings.idleInTxTimeoutMs > 0
      ? { idle_in_transaction_session_timeout: dbSettings.idleInTxTimeoutMs }
      : {}),
  } as Record<string, string | number>,
})
export const db = drizzle(sql, { schema })

if (!isTest) {
  log.info(
    {
      role: dbSettings.role,
      max: dbSettings.max,
      prepare: dbSettings.prepare,
      transactionPooling: dbSettings.transactionPooling,
    },
    dbSettings.transactionPooling
      ? 'db pool: transaction pooling detected — prepared statements off'
      : 'db pool configured',
  )
  if (dbSettings.transactionPooling) void verifySessionDefaults()
  try {
    const budget = poolBudgetReport()
    if (budget.fits === false) {
      log.error(
        budget,
        `db pool plan oversubscribes the pooler: ${budget.planned} pooled + ${budget.reserve} reserve > ` +
          `DB_POOL_BUDGET ${budget.budget}. Lower DB_POOL_MAX_<ROLE>, or move to the transaction pooler (:6543)`,
      )
    }
  } catch (err) {
    log.error({ err }, 'DB_POOL_ROLES is invalid')
  }
}

/**
 * Behind a transaction pooler, check the settings we pass at startup actually took.
 * Unqualified table names resolve through search_path, so a wrong one is every
 * query failing with `relation does not exist` — worth an error line at boot.
 */
export async function verifySessionDefaults(): Promise<{ searchPath: string; statementTimeout: string } | null> {
  try {
    const [row] = await sql<{ search_path: string; statement_timeout: string }[]>`
      SELECT current_setting('search_path') AS search_path, current_setting('statement_timeout') AS statement_timeout`
    const searchPath = row?.search_path ?? ''
    if (!searchPath.replace(/"/g, '').split(/\s*,\s*/).includes(config.DB_SCHEMA)) {
      log.error(
        { searchPath, expected: config.DB_SCHEMA },
        `search_path does not include ${config.DB_SCHEMA}: the pooler dropped the startup parameter. ` +
          `Run ALTER ROLE <db user> SET search_path = ${config.DB_SCHEMA}, public (docs/MIGRATIONS.md)`,
      )
    }
    if (dbSettings.statementTimeoutMs > 0 && (row?.statement_timeout === '0' || !row?.statement_timeout)) {
      log.warn(
        { statementTimeout: row?.statement_timeout },
        'statement_timeout is not in effect behind the pooler — set it on the role (docs/MIGRATIONS.md)',
      )
    }
    return { searchPath, statementTimeout: row?.statement_timeout ?? '' }
  } catch (err) {
    log.warn({ err }, 'could not verify session defaults')
    return null
  }
}

type Db = typeof db
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/**
 * Run `fn` in a transaction whose statements may take up to `ms` (0 = no limit) —
 * the sanctioned way past DB_STATEMENT_TIMEOUT_MS for a sweep or bulk delete that
 * legitimately needs it. SET LOCAL dies with the transaction, so it is pooler-safe.
 */
export async function withStatementTimeout<T>(ms: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const value = Math.max(0, Math.floor(ms))
  return db.transaction(async (tx) => {
    await tx.execute(rawSql.raw(`SET LOCAL statement_timeout = ${value}`))
    return fn(tx)
  })
}

export async function pingDb(): Promise<boolean> {
  try {
    await sql`SELECT 1`
    return true
  } catch {
    return false
  }
}

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 })
}
