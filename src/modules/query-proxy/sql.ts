import type { Connection as MysqlCoreConnection } from 'mysql2'
import type { FieldPacket, PoolConnection, ResultSetHeader } from 'mysql2/promise'
import { errors } from '../../lib/errors.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { assertSelect } from '../data-sources/engines.js'
import { getPool } from '../data-sources/pools.js'

/**
 * SQL proxy (§6.2, §22.5): reads run with bound params only, inside a
 * read-only transaction, LIMIT-wrapped with a truncated flag; mutations are
 * built server-side from typed statements (identifier-escaped + bound values),
 * single transaction all-or-nothing, no DDL possible.
 */

interface Source {
  id: string
  type: string
  config: Config
}

export interface SqlColumn {
  name: string
  type: string
}

export interface SqlResult {
  columns: SqlColumn[]
  rows: unknown[][]
  rowCount: number
  truncated: boolean
  elapsedMs: number
}

export interface SqlExecuteRequest {
  query: string
  params?: unknown[]
  maxRows?: number
  timeoutMs?: number
}

export const DEFAULT_MAX_ROWS = 1000
export const MAX_ROWS_CAP = 10_000
export const TIMEOUT_CAP_MS = 30_000

function sqlPool(source: Source, secrets: Secrets) {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'postgresql' && pool.kind !== 'mysql') {
    throw errors.badRequest('wrong_source_type', 'Endpoint requires a postgresql or mysql source')
  }
  return pool
}

function prepareQuery(req: SqlExecuteRequest): { query: string; wrapped: string; limit: number; timeoutMs: number } {
  const query = req.query.trim().replace(/;+\s*$/, '')
  if (query.length === 0) throw errors.badRequest('empty_query', 'query is required')
  if (query.includes(';')) {
    throw errors.badRequest('multi_statement', 'Only a single statement is allowed per execute call')
  }
  const limit = Math.min(Math.max(1, req.maxRows ?? DEFAULT_MAX_ROWS), MAX_ROWS_CAP)
  const timeoutMs = Math.min(Math.max(1, req.timeoutMs ?? TIMEOUT_CAP_MS), TIMEOUT_CAP_MS)
  // LIMIT wrap (§6.2): fetch one extra row to detect truncation
  return { query, wrapped: `SELECT * FROM (${query}) AS _proxy_q LIMIT ${limit + 1}`, limit, timeoutMs }
}

// common pg type OIDs → readable names; anything else reports the raw OID
const PG_TYPES: Record<number, string> = {
  16: 'bool', 17: 'bytea', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text',
  114: 'json', 700: 'float4', 701: 'float8', 1042: 'char', 1043: 'varchar',
  1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz',
  1186: 'interval', 1700: 'numeric', 2950: 'uuid', 3802: 'jsonb',
}

const MYSQL_TYPES: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double',
  7: 'timestamp', 8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time',
  12: 'datetime', 13: 'year', 15: 'varchar', 16: 'bit', 245: 'json',
  246: 'decimal', 247: 'enum', 248: 'set', 249: 'tinyblob', 250: 'mediumblob',
  251: 'longblob', 252: 'blob', 253: 'varchar', 254: 'char', 255: 'geometry',
}

export async function executeSql(source: Source, secrets: Secrets, req: SqlExecuteRequest): Promise<SqlResult> {
  const anyPool = getPool(source.id, source.type, source.config, secrets)
  const { query, wrapped, limit, timeoutMs } = prepareQuery(req)
  const params = req.params ?? []
  const started = Date.now()

  // SQL Server, Oracle, Firebird: the statement goes through as written and the
  // driver bounds the rows — see `engines.ts` for why none of them is wrapped.
  if (anyPool.kind === 'readonly_sql') {
    assertSelect(query)
    const { columns, rows } = await anyPool.client.select(query, params, { maxRows: limit + 1, timeoutMs })
    return finishResult(columns, rows, limit, started)
  }

  const pool = sqlPool(source, secrets)

  if (pool.kind === 'postgresql') {
    const { columns, rows } = await pool.client.begin('read only', async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${Math.ceil(timeoutMs)}`)
      const res = await tx.unsafe(wrapped, params as never[]).values()
      return {
        columns: (res.columns ?? []).map((c) => ({ name: c.name, type: PG_TYPES[c.type] ?? String(c.type) })),
        rows: res as unknown as unknown[][],
      }
    })
    return finishResult(columns, rows, limit, started)
  }

  // mysql: read-only transaction on a dedicated connection
  const conn = await pool.client.getConnection()
  try {
    await conn.query('START TRANSACTION READ ONLY')
    const [rows, fields] = (await conn.query({
      sql: wrapped,
      values: params,
      rowsAsArray: true,
      timeout: timeoutMs,
    })) as [unknown[][], FieldPacket[]]
    await conn.query('COMMIT')
    const columns = (fields ?? []).map((f) => ({
      name: f.name,
      type: MYSQL_TYPES[f.type ?? -1] ?? String(f.type),
    }))
    return finishResult(columns, rows, limit, started)
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

function finishResult(columns: SqlColumn[], rows: unknown[][], limit: number, started: number): SqlResult {
  const truncated = rows.length > limit
  const page = truncated ? rows.slice(0, limit) : rows
  return { columns, rows: page, rowCount: page.length, truncated, elapsedMs: Date.now() - started }
}

// --- write (§15.2 write endpoints) --------------------------------------------

export interface WriteStatement {
  query: string
  params: unknown[]
}

export interface WriteResult {
  columns: SqlColumn[]
  rows: unknown[][]
  rowCount: number
  /** rows affected by the last statement (INSERT/UPDATE/DELETE without RETURNING) */
  affected: number
  elapsedMs: number
}

function prepareWrite(statements: WriteStatement[]): void {
  if (statements.length === 0) throw errors.badRequest('empty_query', 'at least one statement is required')
  for (const s of statements) {
    const q = s.query.trim().replace(/;+\s*$/, '')
    if (q.length === 0) throw errors.badRequest('empty_query', 'statement is required')
    if (q.includes(';')) throw errors.badRequest('multi_statement', 'Only a single statement is allowed per entry')
  }
}

/**
 * Run write-endpoint statements in one read-write transaction, bound params
 * only (§22.5). Returns the last statement's rows (e.g. a RETURNING clause) and
 * its affected-row count. All-or-nothing: any statement failing rolls back.
 */
export async function writeSql(source: Source, secrets: Secrets, statements: WriteStatement[]): Promise<WriteResult> {
  const pool = sqlPool(source, secrets)
  prepareWrite(statements)
  const started = Date.now()

  if (pool.kind === 'postgresql') {
    return await pool.client.begin(async (tx) => {
      let columns: SqlColumn[] = []
      let rows: unknown[][] = []
      let affected = 0
      for (const s of statements) {
        const q = s.query.trim().replace(/;+\s*$/, '')
        const res = await tx.unsafe(q, s.params as never[]).values()
        columns = (res.columns ?? []).map((c) => ({ name: c.name, type: PG_TYPES[c.type] ?? String(c.type) }))
        rows = res as unknown as unknown[][]
        affected = res.count ?? rows.length
      }
      return { columns, rows, rowCount: rows.length, affected, elapsedMs: Date.now() - started }
    })
  }

  const conn = await pool.client.getConnection()
  try {
    await conn.beginTransaction()
    let columns: SqlColumn[] = []
    let rows: unknown[][] = []
    let affected = 0
    for (const s of statements) {
      const q = s.query.trim().replace(/;+\s*$/, '')
      const [result, fields] = (await conn.query({ sql: q, values: s.params, rowsAsArray: true })) as [
        unknown,
        FieldPacket[] | undefined,
      ]
      if (Array.isArray(result)) {
        rows = result as unknown[][]
        affected = rows.length
        columns = (fields ?? []).map((f) => ({ name: f.name, type: MYSQL_TYPES[f.type ?? -1] ?? String(f.type) }))
      } else {
        rows = []
        columns = []
        affected = (result as ResultSetHeader).affectedRows ?? 0
      }
    }
    await conn.commit()
    return { columns, rows, rowCount: rows.length, affected, elapsedMs: Date.now() - started }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

// --- mutate (§6.2 row editor) -------------------------------------------------

export interface MutateStatement {
  type: 'insert' | 'update' | 'delete'
  schema: string
  table: string
  values?: Record<string, unknown>
  where?: Record<string, unknown>
}

export interface MutateResult {
  applied: number
  results: Array<{ type: string; rowCount: number }>
  elapsedMs: number
}

const quotePg = (ident: string): string => `"${ident.replaceAll('"', '""')}"`
const quoteMysql = (ident: string): string => `\`${ident.replaceAll('`', '``')}\``

interface BuiltStatement {
  text: string
  params: unknown[]
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * A binary cell edited in the row editor arrives as `{ $binary: "<base64>" }`.
 * A bare string bound to a BLOB/bytea column is not the same write — postgres-js
 * would parse it as bytea text format, so a backslash becomes an escape — and the
 * browser cannot send a Buffer. Only this exact one-key shape is decoded; any
 * other value is bound as it came.
 */
export function decodeBinaryParam(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== '$binary') return value
  const b64 = (value as { $binary: unknown }).$binary
  if (typeof b64 !== 'string' || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    throw errors.badRequest('invalid_binary', '$binary must be a base64 string')
  }
  return Buffer.from(b64, 'base64')
}

/** Statement builder — identifiers escaped, every value bound (§22.5, no DDL by construction). */
function buildStatement(st: MutateStatement, dialect: 'postgresql' | 'mysql'): BuiltStatement {
  const q = dialect === 'postgresql' ? quotePg : quoteMysql
  const target = `${q(st.schema)}.${q(st.table)}`
  const params: unknown[] = []
  const placeholder = (): string => (dialect === 'postgresql' ? `$${params.length}` : '?')

  const bind = (value: unknown): string => {
    params.push(decodeBinaryParam(value))
    return placeholder()
  }

  const whereClause = (where: Record<string, unknown>): string => {
    const conds = Object.entries(where).map(([col, val]) =>
      val === null ? `${q(col)} IS NULL` : `${q(col)} = ${bind(val)}`,
    )
    if (conds.length === 0) {
      throw errors.badRequest('unbounded_mutation', `${st.type} requires a non-empty where clause`)
    }
    return conds.join(' AND ')
  }

  switch (st.type) {
    case 'insert': {
      const entries = Object.entries(st.values ?? {})
      if (entries.length === 0) throw errors.badRequest('empty_values', 'insert requires values')
      const cols = entries.map(([col]) => q(col)).join(', ')
      const vals = entries.map(([, val]) => bind(val)).join(', ')
      return { text: `INSERT INTO ${target} (${cols}) VALUES (${vals})`, params }
    }
    case 'update': {
      const entries = Object.entries(st.values ?? {})
      if (entries.length === 0) throw errors.badRequest('empty_values', 'update requires values')
      const sets = entries.map(([col, val]) => `${q(col)} = ${bind(val)}`).join(', ')
      return { text: `UPDATE ${target} SET ${sets} WHERE ${whereClause(st.where ?? {})}`, params }
    }
    case 'delete':
      return { text: `DELETE FROM ${target} WHERE ${whereClause(st.where ?? {})}`, params }
  }
}

// --- DDL (§22.5) — the ONLY door for schema changes, reachable solely through the
// app installer flow. Never wired to /query/sql routes; `execute`/`mutate` above
// reject DDL by construction. Callers are the plan-14 installer/upgrade/uninstall.

export interface DdlResult {
  executed: number
  elapsedMs: number
}

/**
 * Run install DDL in order. `statements[0]` is expected to be the CREATE SCHEMA.
 * pg: one transaction (DDL is transactional → all-or-nothing, no partial schema).
 * mysql: DDL auto-commits per statement, so on failure we best-effort DROP the
 * database we just created (installer guarantees it did not pre-exist).
 */
export async function installDDL(source: Source, secrets: Secrets, schemaName: string, statements: string[]): Promise<DdlResult> {
  const pool = sqlPool(source, secrets)
  const started = Date.now()

  if (pool.kind === 'postgresql') {
    await pool.client.begin(async (tx) => {
      for (const stmt of statements) await tx.unsafe(stmt)
    })
    return { executed: statements.length, elapsedMs: Date.now() - started }
  }

  try {
    for (const stmt of statements) await pool.client.query(stmt)
    return { executed: statements.length, elapsedMs: Date.now() - started }
  } catch (err) {
    // best-effort cleanup: drop the freshly-created database (DDL non-transactional)
    await pool.client.query(`DROP DATABASE IF EXISTS ${quoteMysql(schemaName)}`).catch(() => {})
    throw err
  }
}

/** Additive migration statements (upgrade). pg: single transaction; mysql: sequential (auto-commit, may leave partial on error). */
export async function runDDLStatements(source: Source, secrets: Secrets, statements: string[]): Promise<DdlResult> {
  const pool = sqlPool(source, secrets)
  const started = Date.now()
  if (statements.length === 0) return { executed: 0, elapsedMs: Date.now() - started }

  if (pool.kind === 'postgresql') {
    await pool.client.begin(async (tx) => {
      for (const stmt of statements) await tx.unsafe(stmt)
    })
    return { executed: statements.length, elapsedMs: Date.now() - started }
  }
  for (const stmt of statements) await pool.client.query(stmt)
  return { executed: statements.length, elapsedMs: Date.now() - started }
}

/** DROP SCHEMA … CASCADE (uninstall with dropSchema). */
export async function dropSchemaDDL(source: Source, secrets: Secrets, schemaName: string): Promise<DdlResult> {
  const pool = sqlPool(source, secrets)
  const started = Date.now()
  if (pool.kind === 'postgresql') {
    await pool.client.unsafe(`DROP SCHEMA IF EXISTS ${quotePg(schemaName)} CASCADE`)
  } else {
    await pool.client.query(`DROP DATABASE IF EXISTS ${quoteMysql(schemaName)}`)
  }
  return { executed: 1, elapsedMs: Date.now() - started }
}

/** Tables present in a schema — install verification (introspect vs catalog). */
export async function listSchemaTables(source: Source, secrets: Secrets, schemaName: string): Promise<string[]> {
  const pool = sqlPool(source, secrets)
  if (pool.kind === 'postgresql') {
    const rows = await pool.client<Array<{ table: string }>>`
      SELECT table_name AS table FROM information_schema.tables
      WHERE table_schema = ${schemaName} AND table_type = 'BASE TABLE'`
    return rows.map((r) => r.table)
  }
  const [rows] = await pool.client.query<import('mysql2/promise').RowDataPacket[]>(
    `SELECT table_name AS \`table\` FROM information_schema.tables
     WHERE table_schema = ? AND table_type = 'BASE TABLE'`,
    [schemaName],
  )
  return (rows as Array<{ table: string }>).map((r) => r.table)
}

/** Does the schema already exist (with any table)? installer conflict guard. */
export async function schemaExists(source: Source, secrets: Secrets, schemaName: string): Promise<boolean> {
  const pool = sqlPool(source, secrets)
  if (pool.kind === 'postgresql') {
    const rows = await pool.client<Array<{ n: string }>>`
      SELECT schema_name AS n FROM information_schema.schemata WHERE schema_name = ${schemaName}`
    return rows.length > 0
  }
  const [rows] = await pool.client.query<import('mysql2/promise').RowDataPacket[]>(
    `SELECT schema_name AS n FROM information_schema.schemata WHERE schema_name = ?`,
    [schemaName],
  )
  return (rows as unknown[]).length > 0
}

export async function mutateSql(source: Source, secrets: Secrets, statements: MutateStatement[]): Promise<MutateResult> {
  const pool = sqlPool(source, secrets)
  const started = Date.now()

  if (pool.kind === 'postgresql') {
    const built = statements.map((st) => ({ st, ...buildStatement(st, 'postgresql') }))
    const results = await pool.client.begin(async (tx) => {
      const out: Array<{ type: string; rowCount: number }> = []
      for (const b of built) {
        const res = await tx.unsafe(b.text, b.params as never[])
        out.push({ type: b.st.type, rowCount: res.count ?? 0 })
      }
      return out
    })
    return { applied: results.length, results, elapsedMs: Date.now() - started }
  }

  const conn: PoolConnection = await pool.client.getConnection()
  try {
    await conn.beginTransaction()
    const results: Array<{ type: string; rowCount: number }> = []
    for (const st of statements) {
      const b = buildStatement(st, 'mysql')
      const [res] = await conn.execute<ResultSetHeader>(b.text, b.params as never[])
      results.push({ type: st.type, rowCount: res.affectedRows ?? 0 })
    }
    await conn.commit()
    return { applied: results.length, results, elapsedMs: Date.now() - started }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

// --- WORKFLOW_DAG W3: sql_transform ------------------------------------------
//
// Two shapes of "run this SELECT and keep the result":
//   materializeSql — CREATE TABLE AS / INSERT INTO inside the source database.
//                    Zero bytes move through Ibrahim; this is the right answer
//                    for a large join.
//   streamSql      — cursor the result out in batches so the caller can write it
//                    to object storage without ever holding it.
//
// Both refuse anything that is not a single SELECT/WITH, so the read guarantee
// of §22.5 still holds for the query itself — only the destination is a write,
// and it is built server-side from escaped identifiers.

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/

function assertIdent(kind: string, value: string): string {
  if (!IDENT_RE.test(value)) {
    throw errors.badRequest('invalid_identifier', `${kind} "${value}" is not a valid unquoted identifier`)
  }
  return value
}

/** A transform's body must be a single read — the write is the destination, never the query. */
function prepareSelect(query: string): string {
  const q = query.trim().replace(/;+\s*$/, '')
  if (q.length === 0) throw errors.badRequest('empty_query', 'query is required')
  if (q.includes(';')) throw errors.badRequest('multi_statement', 'Only a single statement is allowed')
  if (!/^\s*(select|with)\b/i.test(q)) {
    throw errors.badRequest('not_a_select', 'sql_transform runs a SELECT (or WITH …) — the destination is the write')
  }
  return q
}

export interface SqlMaterializeRequest {
  query: string
  /** target schema (pg) / database (mysql); defaults to the connection's own */
  schema?: string
  table: string
  mode: 'replace' | 'append'
}

export interface SqlMaterializeResult {
  target: string
  rows: number
  elapsedMs: number
}

export async function materializeSql(
  source: Source,
  secrets: Secrets,
  req: SqlMaterializeRequest,
): Promise<SqlMaterializeResult> {
  const pool = sqlPool(source, secrets)
  const select = prepareSelect(req.query)
  const table = assertIdent('table', req.table)
  const schema = req.schema ? assertIdent('schema', req.schema) : null
  const started = Date.now()

  if (pool.kind === 'postgresql') {
    const target = schema ? `${quotePg(schema)}.${quotePg(table)}` : quotePg(table)
    const rows = await pool.client.begin(async (tx) => {
      if (req.mode === 'replace') {
        await tx.unsafe(`DROP TABLE IF EXISTS ${target}`)
        const res = await tx.unsafe(`CREATE TABLE ${target} AS ${select}`)
        return res.count ?? 0
      }
      const res = await tx.unsafe(`INSERT INTO ${target} ${select}`)
      return res.count ?? 0
    })
    return { target, rows, elapsedMs: Date.now() - started }
  }

  const target = schema ? `${quoteMysql(schema)}.${quoteMysql(table)}` : quoteMysql(table)
  const conn: PoolConnection = await pool.client.getConnection()
  try {
    // mysql DDL auto-commits, so `replace` is drop-then-create and a failure
    // leaves the table absent rather than half-written
    if (req.mode === 'replace') await conn.query(`DROP TABLE IF EXISTS ${target}`)
    const [res] = (await conn.query(
      req.mode === 'replace' ? `CREATE TABLE ${target} AS ${select}` : `INSERT INTO ${target} ${select}`,
    )) as [ResultSetHeader, unknown]
    return { target, rows: res.affectedRows ?? 0, elapsedMs: Date.now() - started }
  } finally {
    conn.release()
  }
}

export interface SqlStreamRequest {
  query: string
  /** bound parameters — a dataset's `$variables`, or a pushed-down filter value */
  params?: unknown[]
  /** rows handed to the sink per batch — the memory ceiling of the whole walk */
  batchRows?: number
  /** hard stop; the sink is told the result was truncated */
  maxRows?: number
}

export interface SqlStreamResult {
  rows: number
  truncated: boolean
  elapsedMs: number
}

export const STREAM_BATCH_ROWS = 5000
export const STREAM_MAX_ROWS = 50_000_000

/**
 * Cursor a SELECT out of the source in batches. Nothing is buffered here: the
 * sink (a dataset writer) decides what the rows cost.
 */
export async function streamSql(
  source: Source,
  secrets: Secrets,
  req: SqlStreamRequest,
  sink: (rows: Record<string, unknown>[]) => Promise<void>,
): Promise<SqlStreamResult> {
  const pool = sqlPool(source, secrets)
  const select = prepareSelect(req.query)
  const batch = Math.min(Math.max(100, req.batchRows ?? STREAM_BATCH_ROWS), 50_000)
  const maxRows = Math.min(Math.max(1, req.maxRows ?? STREAM_MAX_ROWS), STREAM_MAX_ROWS)
  const started = Date.now()
  let count = 0
  let truncated = false

  if (pool.kind === 'postgresql') {
    await pool.client.begin('read only', async (tx) => {
      const cursor = tx.unsafe(select, (req.params ?? []) as never).cursor(batch)
      for await (const rows of cursor) {
        const slice = count + rows.length > maxRows ? rows.slice(0, maxRows - count) : rows
        count += slice.length
        await sink(slice as unknown as Record<string, unknown>[])
        if (count >= maxRows) {
          truncated = true
          break
        }
      }
    })
    return { rows: count, truncated, elapsedMs: Date.now() - started }
  }

  const conn: PoolConnection = await pool.client.getConnection()
  try {
    await conn.query('START TRANSACTION READ ONLY')
    // the promise wrapper has no streaming API — the core connection under it does
    const core = conn.connection as unknown as MysqlCoreConnection
    const stream = core.query(select, req.params ?? []).stream({ highWaterMark: batch })
    let pending: Record<string, unknown>[] = []
    await new Promise<void>((resolve, reject) => {
      const flush = (done: () => void) => {
        const rows = pending
        pending = []
        if (rows.length === 0) return done()
        stream.pause()
        sink(rows).then(
          () => {
            stream.resume()
            done()
          },
          (err) => reject(err as Error),
        )
      }
      stream.on('data', (row: Record<string, unknown>) => {
        if (truncated) return
        pending.push(row)
        count++
        if (count >= maxRows) {
          truncated = true
          flush(() => stream.destroy())
          return
        }
        if (pending.length >= batch) flush(() => {})
      })
      stream.on('error', reject)
      stream.on('end', () => flush(resolve))
      stream.on('close', () => flush(resolve))
    })
    await conn.query('COMMIT').catch(() => {})
    return { rows: count, truncated, elapsedMs: Date.now() - started }
  } finally {
    conn.release()
  }
}
