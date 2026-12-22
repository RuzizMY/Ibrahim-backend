import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * docs/CLICKHOUSE.md C0 — the telemetry store bootstrap against a REAL ClickHouse (the
 * docker-compose `clickhouse` service). The SQL is the thing under test, so there is no fake.
 * Skipped, loudly, when no node answers on CLICKHOUSE_TEST_URL.
 */

const URL = process.env.CLICKHOUSE_TEST_URL ?? 'http://localhost:8123'
const ADMIN_PASSWORD = process.env.CLICKHOUSE_TEST_ADMIN_PASSWORD ?? 'ibrahim-ch-admin'
const DB = 'telemetry_c0_test'

// config.ts parses process.env at import time, so the store's env is set before anything loads it
Object.assign(process.env, {
  CLICKHOUSE_URL: URL,
  CLICKHOUSE_DATABASE: DB,
  CLICKHOUSE_ADMIN_PASSWORD: ADMIN_PASSWORD,
  CLICKHOUSE_WRITER_USER: 'c0_test_writer',
  CLICKHOUSE_WRITER_PASSWORD: 'writer-secret',
  CLICKHOUSE_READER_USER: 'c0_test_reader',
  CLICKHOUSE_READER_PASSWORD: 'reader-secret',
  CLICKHOUSE_READER_MAX_THREADS: '2',
  CLICKHOUSE_COLD_AFTER: '3d',
})

const reachable = await fetch(`${URL}/ping`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false)
if (!reachable) console.warn(`clickhouse-bootstrap: no ClickHouse at ${URL} — run \`docker compose up -d clickhouse\`; integration cases skipped`)

const migrate = await import('../src/clickhouse/migrate.js')

describe('clickhouse migration format', () => {
  it('splits statements outside strings and drops comments', () => {
    const sql = `-- header\nCREATE TABLE IF NOT EXISTS a (x String DEFAULT 'a;b') ENGINE = Memory; -- trailing\n\nSELECT 'it''s -- not a comment';`
    expect(migrate.splitStatements(sql)).toEqual([
      `CREATE TABLE IF NOT EXISTS a (x String DEFAULT 'a;b') ENGINE = Memory`,
      `SELECT 'it''s -- not a comment'`,
    ])
  })

  it('refuses non-idempotent and destructive statements, but not keywords inside values', () => {
    expect(migrate.lintStatement('CREATE TABLE t (x UInt8) ENGINE = Memory')?.code).toBe('not_idempotent')
    expect(migrate.lintStatement('ALTER TABLE t ADD COLUMN y UInt8')?.code).toBe('not_idempotent')
    expect(migrate.lintStatement('ALTER TABLE t ADD INDEX IF NOT EXISTS i y TYPE minmax')).toBeNull()
    expect(migrate.lintStatement('DROP TABLE t')?.code).toBe('destructive')
    expect(migrate.lintStatement('ALTER TABLE t MODIFY TTL ts + INTERVAL 1 DAY')?.code).toBe('destructive')
    expect(migrate.lintStatement('ALTER TABLE t DELETE WHERE 1')?.code).toBe('destructive')
    expect(migrate.lintStatement('CREATE ROW POLICY OR REPLACE p ON d.* USING 1')?.code).toBe('destructive')
    expect(migrate.lintStatement('DROP TABLE t', { allowDestructive: true })).toBeNull()
    expect(migrate.lintStatement(`CREATE TABLE IF NOT EXISTS t (x String DEFAULT 'DROP') ENGINE = Memory`)).toBeNull()
  })

  it('names files NNNN_name.sql and refuses an edited applied migration', () => {
    expect(() => migrate.parseMigration('logs.sql', '')).toThrow(/NNNN_name/)
    const f = migrate.parseMigration('0001_logs.sql', 'CREATE DATABASE IF NOT EXISTS x')
    expect(migrate.pendingMigrations([f], [])).toEqual([f])
    expect(migrate.pendingMigrations([f], [{ version: '0001', checksum: f.checksum }])).toEqual([])
    expect(() => migrate.pendingMigrations([f], [{ version: '0001', checksum: 'other' }])).toThrow(/edited after it was applied/)
  })

  it('substitutes the database and the cold-volume age', () => {
    expect(migrate.render('CREATE TABLE IF NOT EXISTS {{database}}.t TTL ts + toIntervalSecond({{cold_after}})', { database: 'telemetry', coldAfterSeconds: 259200 })).toBe(
      'CREATE TABLE IF NOT EXISTS telemetry.t TTL ts + toIntervalSecond(259200)',
    )
  })
})

describe.skipIf(!reachable)('bootstrapTelemetryStore (live ClickHouse)', async () => {
  const { bootstrapTelemetryStore, durationSeconds, WORKSPACE_POLICY, ADMIN_POLICY } = await import('../src/clickhouse/bootstrap.js')
  const { clickhouse, closeClickHouse, pingClickHouse, readerSettings } = await import('../src/lib/clickhouse.js')
  let dir: string

  const TABLE = `CREATE TABLE IF NOT EXISTS {{database}}.probe
  (
    workspace_id LowCardinality(String),
    timestamp DateTime64(9, 'UTC'),
    body String,
    INDEX idx_body body TYPE text(tokenizer = splitByNonAlpha, preprocessor = lower(body)) GRANULARITY 1
  )
  ENGINE = MergeTree
  ORDER BY (workspace_id, timestamp)
  TTL toDateTime(timestamp) + toIntervalSecond({{cold_after}}) TO VOLUME 'cold'
  SETTINGS storage_policy = 'tiered';`

  const cleanup = async () => {
    const admin = clickhouse('admin')
    for (const q of [
      `DROP ROW POLICY IF EXISTS ${WORKSPACE_POLICY} ON ${DB}.*`,
      `DROP ROW POLICY IF EXISTS ${ADMIN_POLICY} ON ${DB}.*`,
      `DROP DATABASE IF EXISTS ${DB} SYNC`,
      'DROP USER IF EXISTS c0_test_writer',
      'DROP USER IF EXISTS c0_test_reader',
    ])
      await admin.command({ query: q })
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ch-migrations-'))
    await writeFile(join(dir, '0001_probe.sql'), TABLE)
    await cleanup()
  })

  afterAll(async () => {
    await cleanup().catch(() => {})
    await closeClickHouse()
    await rm(dir, { recursive: true, force: true })
  })

  it('creates database, users, policies and applies migrations — idempotently', async () => {
    expect(await bootstrapTelemetryStore({ migrationsDir: dir })).toEqual({ ok: true, applied: ['0001'] })
    expect(await bootstrapTelemetryStore({ migrationsDir: dir })).toEqual({ ok: true, applied: [] })
    expect(await pingClickHouse()).toBe(true)

    const ddl = await clickhouse('admin')
      .query({ query: `SELECT create_table_query FROM system.tables WHERE database = {db:String} AND name = 'probe'`, query_params: { db: DB }, format: 'JSONEachRow' })
      .then((r) => r.json<{ create_table_query: string }>())
    expect(ddl[0]?.create_table_query).toContain(`toIntervalSecond(${durationSeconds('3d')}) TO VOLUME 'cold'`)
    expect(ddl[0]?.create_table_query).toContain(`storage_policy = 'tiered'`)
  })

  it('refuses to boot past an applied migration that was edited', async () => {
    await writeFile(join(dir, '0001_probe.sql'), `${TABLE}\n-- edited`)
    const res = await bootstrapTelemetryStore({ migrationsDir: dir })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/edited after it was applied/)
    await writeFile(join(dir, '0001_probe.sql'), TABLE)
  })

  it('the writer can only insert; the reader can only read its own workspace', async () => {
    await clickhouse('writer').insert({
      table: 'probe',
      format: 'JSONEachRow',
      values: [
        { workspace_id: 'ws_a', timestamp: '2026-11-10 00:00:00', body: 'Dial tcp: Connection REFUSED' },
        { workspace_id: 'ws_b', timestamp: '2026-11-10 00:00:01', body: 'connection refused elsewhere' },
      ],
    })
    await expect(clickhouse('writer').query({ query: 'SELECT count() FROM probe' })).rejects.toThrow(/privileges/i)

    const reader = clickhouse('reader')
    const count = async (workspaceId: string, where = '1') =>
      reader
        .query({ query: `SELECT count() AS n FROM probe WHERE ${where}`, format: 'JSONEachRow', clickhouse_settings: readerSettings(workspaceId) })
        .then((r) => r.json<{ n: string }>())
        .then((rows) => Number(rows[0]?.n))

    expect(await count('ws_a')).toBe(1)
    // a compiler bug that forgot (or forged) the predicate still sees only the policy's rows
    expect(await count('ws_a', `workspace_id = 'ws_b'`)).toBe(0)
    // no workspace setting is an error, never "every row"
    await expect(reader.query({ query: 'SELECT count() FROM probe' })).rejects.toThrow(/SQL_workspace_id/)
    await expect(reader.command({ query: `INSERT INTO probe VALUES ('ws_a', now64(9), 'x')`, clickhouse_settings: readerSettings('ws_a') })).rejects.toThrow()
    // the profile is a ceiling: a query cannot raise max_threads past it
    await expect(
      reader.query({ query: 'SELECT 1', clickhouse_settings: readerSettings('ws_a', { max_threads: 64 }) }).then((r) => r.text()),
    ).rejects.toThrow(/max_threads/)
  })

  it('the text index answers with lowercased tokens and prunes granules', async () => {
    const reader = clickhouse('reader')
    const rows = await reader
      .query({
        query: `SELECT count() AS n FROM probe WHERE hasAllTokens(body, {tokens:Array(String)})`,
        query_params: { tokens: ['connection', 'refused'] },
        format: 'JSONEachRow',
        clickhouse_settings: readerSettings('ws_a'),
      })
      .then((r) => r.json<{ n: string }>())
    expect(Number(rows[0]?.n)).toBe(1)
    const explain = await reader
      .query({
        query: `EXPLAIN indexes = 1 SELECT count() FROM probe WHERE hasPhrase(body, {p:String})`,
        query_params: { p: 'connection refused' },
        format: 'TabSeparatedRaw',
        clickhouse_settings: readerSettings('ws_a'),
      })
      .then((r) => r.text())
    expect(explain).toContain('idx_body')
  })
})
