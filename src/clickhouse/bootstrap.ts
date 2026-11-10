import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pino } from 'pino'
import { config } from '../config.js'
import { clickhouse, clickhouseConfigured } from '../lib/clickhouse.js'
import { assertWriteModes, clickhouseSignals } from '../telemetry-store/clickhouse/routing.js'
import { loadMigrations, pendingMigrations, render, type AppliedMigration } from './migrate.js'

/**
 * docs/CLICKHOUSE.md C0 — brings a ClickHouse node to the shape the platform expects:
 * database, the reader's settings profile, the writer and reader users, the row policies,
 * then every pending schema migration. Runs at boot beside `bootstrapEventStore()`.
 *
 * Everything here is idempotent, so the API and the ingest process can both run it at once.
 * Users, profile and policies are RE-APPLIED on every boot rather than created once: a
 * rotated password or a lowered memory ceiling in the environment takes effect on the next
 * restart instead of living only in a node someone configured by hand.
 */

const log = pino({ name: 'clickhouse-bootstrap', level: config.LOG_LEVEL })

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations')

export const READER_PROFILE = 'ibrahim_reader_profile'
export const WORKSPACE_POLICY = 'ibrahim_workspace'
export const ADMIN_POLICY = 'ibrahim_admin_all'
export const MIGRATIONS_TABLE = '_schema_migrations'

/** `3d` / `36h` → seconds; the format is enforced by the config schema. */
export const durationSeconds = (v: string): number => Number(v.slice(0, -1)) * (v.endsWith('d') ? 86_400 : 3_600)

/** sha256 of the password: the plaintext never crosses the wire or lands in system.query_log. */
const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex')

/**
 * The access statements, in order. Exported so the test can assert exactly what a node is
 * told. Identifiers come from the config schema (`^[a-z_][a-z0-9_]*$`), never from a request.
 */
export function accessStatements(): string[] {
  const db = config.CLICKHOUSE_DATABASE
  const writer = config.CLICKHOUSE_WRITER_USER
  const reader = config.CLICKHOUSE_READER_USER
  const admin = config.CLICKHOUSE_ADMIN_USER
  return [
    `CREATE DATABASE IF NOT EXISTS ${db}`,
    // §3: a ceiling no compiled query can raise — readonly=2 may change settings, but not
    // past a profile's max, and may never write
    `CREATE SETTINGS PROFILE OR REPLACE ${READER_PROFILE} SETTINGS
       readonly = 2,
       max_memory_usage = ${config.CLICKHOUSE_READER_MAX_MEMORY_BYTES} MAX ${config.CLICKHOUSE_READER_MAX_MEMORY_BYTES},
       max_execution_time = ${config.CLICKHOUSE_READER_MAX_EXECUTION_S} MAX ${config.CLICKHOUSE_READER_MAX_EXECUTION_S},
       max_threads = ${config.CLICKHOUSE_READER_MAX_THREADS} MAX ${config.CLICKHOUSE_READER_MAX_THREADS}`,
    `CREATE USER IF NOT EXISTS ${writer} IDENTIFIED WITH sha256_hash BY '${sha256(config.CLICKHOUSE_WRITER_PASSWORD)}'`,
    `ALTER USER ${writer} IDENTIFIED WITH sha256_hash BY '${sha256(config.CLICKHOUSE_WRITER_PASSWORD)}'`,
    `CREATE USER IF NOT EXISTS ${reader} IDENTIFIED WITH sha256_hash BY '${sha256(config.CLICKHOUSE_READER_PASSWORD)}'`,
    `ALTER USER ${reader} IDENTIFIED WITH sha256_hash BY '${sha256(config.CLICKHOUSE_READER_PASSWORD)}' SETTINGS PROFILE ${READER_PROFILE}`,
    `GRANT INSERT ON ${db}.* TO ${writer}`,
    `GRANT SELECT ON ${db}.* TO ${reader}`,
    // C3: the observe scraper's per-service retention sweep is a lightweight DELETE on metrics —
    // the one table the writer may delete from, and it still cannot read any of them
    `GRANT ALTER DELETE ON ${db}.metrics TO ${writer}`,
    // §3 defence in depth: the compiler writes `workspace_id = {ws}` AND the node refuses any
    // other row. An unset SQL_workspace_id is an error (UNKNOWN_SETTING), never "all rows".
    `CREATE ROW POLICY OR REPLACE ${WORKSPACE_POLICY} ON ${db}.* USING workspace_id = getSetting('SQL_workspace_id') TO ${reader}`,
    // once a table has a policy, a user no policy names reads nothing — the admin (migrations,
    // the C6 backfill check) is named explicitly rather than relying on a server default
    `CREATE ROW POLICY OR REPLACE ${ADMIN_POLICY} ON ${db}.* USING 1 TO ${admin}`,
    `CREATE TABLE IF NOT EXISTS ${db}.${MIGRATIONS_TABLE}
       (version String, name String, checksum String, applied_at DateTime64(3, 'UTC') DEFAULT now64(3))
       ENGINE = ReplacingMergeTree(applied_at) ORDER BY version`,
  ]
}

export interface BootstrapResult {
  ok: boolean
  /** versions applied by THIS call */
  applied: string[]
  error?: string
}

/**
 * Boot entry point. Not fatal while no signal writes ClickHouse: a failure is logged and the
 * platform keeps running on Elasticsearch. Once a `TELEMETRY_WRITE_<SIGNAL>` flag names it (C3),
 * an impossible flag or a failed bootstrap THROWS — a dual write into tables that were never
 * created would park every batch in the lag DLQ while looking healthy.
 */
export async function bootstrapTelemetryStore(opts: { migrationsDir?: string } = {}): Promise<BootstrapResult> {
  assertWriteModes()
  const result = await bootstrapNode(opts)
  const used = clickhouseSignals()
  if (!result.ok && used.length) {
    throw new Error(`telemetry store bootstrap failed and ${used.join(', ')} ${used.length > 1 ? 'are' : 'is'} written to ClickHouse: ${result.error}`)
  }
  return result
}

async function bootstrapNode(opts: { migrationsDir?: string }): Promise<BootstrapResult> {
  if (!clickhouseConfigured()) return { ok: true, applied: [] }
  const missing = (
    [
      ['CLICKHOUSE_ADMIN_PASSWORD', config.CLICKHOUSE_ADMIN_PASSWORD],
      ['CLICKHOUSE_WRITER_PASSWORD', config.CLICKHOUSE_WRITER_PASSWORD],
      ['CLICKHOUSE_READER_PASSWORD', config.CLICKHOUSE_READER_PASSWORD],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k)
  if (missing.length) {
    // a user created with an empty password would be an open door, so nothing is created
    const error = `ClickHouse is configured but ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} blank — telemetry store not bootstrapped`
    log.error(error)
    return { ok: false, applied: [], error }
  }

  const admin = clickhouse('admin')
  const db = config.CLICKHOUSE_DATABASE
  try {
    for (const query of accessStatements()) await admin.command({ query })

    const files = await loadMigrations(opts.migrationsDir ?? MIGRATIONS_DIR)
    const applied = await admin
      .query({ query: `SELECT version, checksum FROM ${db}.${MIGRATIONS_TABLE} FINAL`, format: 'JSONEachRow' })
      .then((r) => r.json<AppliedMigration>())
    const pending = pendingMigrations(files, applied)
    const vars = { database: db, coldAfterSeconds: durationSeconds(config.CLICKHOUSE_COLD_AFTER) }
    for (const m of pending) {
      for (const stmt of m.statements) await admin.command({ query: render(stmt, vars) })
      await admin.insert({
        table: `${db}.${MIGRATIONS_TABLE}`,
        values: [{ version: m.version, name: m.name, checksum: m.checksum }],
        format: 'JSONEachRow',
      })
      log.info({ version: m.version, name: m.name }, 'clickhouse migration applied')
    }
    return { ok: true, applied: pending.map((m) => m.version) }
  } catch (err) {
    const error = (err as Error).message
    log.error({ err: error }, 'telemetry store bootstrap failed — every signal stays on Elasticsearch')
    return { ok: false, applied: [], error }
  }
}
