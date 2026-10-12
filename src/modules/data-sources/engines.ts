import Firebird from 'node-firebird'
import mssql from 'mssql'
import oracledb from 'oracledb'
import { errors } from '../../lib/errors.js'
import type { Config, Secrets } from './drivers.js'
import type { ReadonlySqlEngine } from './registry.js'

/**
 * SQL Server, Oracle and Firebird behind one read-only shape.
 *
 * These three share nothing at the wire — a transaction is begun, bounded and
 * abandoned differently in each — so the difference is kept in here and the
 * rest of the platform sees `select()`: one statement in, at most `maxRows`
 * arrays out. The row bound is applied by the DRIVER (a cancelled stream, a
 * `maxRows` fetch, a counted fetch) rather than by wrapping the statement,
 * because none of the three accepts the `SELECT * FROM (…) LIMIT n` wrap the
 * Postgres and MySQL paths use: T-SQL refuses an ORDER BY inside a derived
 * table, and Firebird refuses a derived table with an unnamed column.
 *
 * Nothing here commits. Every statement runs in a transaction that is rolled
 * back, read-only where the engine has such a thing, and `assertSelect` refuses
 * anything that does not start as a query — which is what covers Oracle, where
 * DDL commits on its own. A database user with read-only grants is still the
 * real boundary and the connector form says so.
 */

export interface EngineColumn {
  name: string
  type: string
}

export interface EngineResult {
  columns: EngineColumn[]
  rows: unknown[][]
}

export interface SelectOptions {
  /** rows are cut off here; the caller asks for one more than it will show */
  maxRows: number
  timeoutMs: number
}

export interface EngineClient {
  engine: ReadonlySqlEngine
  select(sql: string, params: unknown[], opts: SelectOptions): Promise<EngineResult>
  close(): Promise<void>
}

const CONNECT_TIMEOUT_MS = 5_000
const REQUEST_TIMEOUT_CAP_MS = 30_000

/** Comments and opening parentheses in front of the first keyword. */
const LEADING_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/

/** A query, not a command: these engines get no statement that is not a read. */
export function assertSelect(sql: string): void {
  if (!/^(select|with)\b/i.test(sql.replace(LEADING_NOISE, ''))) {
    throw errors.badRequest('read_only', 'This connection is read-only here — the statement must start with SELECT or WITH')
  }
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/** The date as the database wrote it: local components, no zone, no shift. */
function wallClock(d: Date, dateOnly: boolean): string {
  const day = `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  if (dateOnly) return day
  const ms = d.getMilliseconds()
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? `.${pad(ms, 3)}` : ''}`
}

/**
 * A DATE or TIMESTAMP carries no zone, and the Oracle and Firebird drivers
 * build them as local-time Dates — serialized as-is, an invoice dated the 1st
 * reads as the day before wherever this process runs east of UTC. They are
 * written back out as the wall-clock text the database holds instead.
 * `dateHasTime` is Oracle, whose DATE keeps a time of day.
 */
function zonelessDates(columns: EngineColumn[], rows: unknown[][], dateHasTime: boolean): void {
  columns.forEach((col, i) => {
    if (col.type !== 'date' && col.type !== 'timestamp') return
    for (const row of rows) {
      const d = row[i]
      if (!(d instanceof Date)) continue
      const midnight = d.getHours() + d.getMinutes() + d.getSeconds() + d.getMilliseconds() === 0
      row[i] = wallClock(d, col.type === 'date' && (!dateHasTime || midnight))
    }
  })
}

const timedOut = (ms: number) => errors.badRequest('query_timeout', `The query was cancelled after ${ms}ms`)

// --- SQL Server -----------------------------------------------------------

function mssqlConfig(config: Config, secrets: Secrets, max: number): mssql.config {
  return {
    server: config.host ?? '',
    port: Number(config.port || 1433),
    database: config.database,
    user: config.username,
    password: secrets.password ?? '',
    options: {
      encrypt: config.encrypt !== 'false',
      trustServerCertificate: config.trustServerCertificate === 'true',
    },
    pool: { max, min: 0, idleTimeoutMillis: 60_000 },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_CAP_MS,
  }
}

/** `mssql` hands a column's type over as its constructor — `sql.Int` — not a name. */
function mssqlTypeName(type: unknown): string {
  const t = typeof type === 'function' ? type : (type as { type?: unknown } | undefined)?.type
  const name = typeof t === 'function' ? t.name : ''
  return name ? name.toLowerCase() : 'unknown'
}

function buildMssql(config: Config, secrets: Secrets, max: number): EngineClient {
  const pool = new mssql.ConnectionPool(mssqlConfig(config, secrets, max))
  // a pool that failed before it ever connected must not be left to throw unhandled
  pool.on('error', () => {})
  let connecting: Promise<mssql.ConnectionPool> | null = null
  const connected = () => {
    connecting ??= pool.connect().catch((err) => {
      connecting = null
      throw err
    })
    return connecting
  }

  return {
    engine: 'mssql',
    async select(sql, params, opts) {
      const tx = new mssql.Transaction(await connected())
      await tx.begin()
      try {
        return await new Promise<EngineResult>((resolve, reject) => {
          const request = new mssql.Request(tx)
          request.stream = true
          request.arrayRowMode = true
          params.forEach((value, i) => request.input(`p${i + 1}`, value))

          let columns: EngineColumn[] = []
          const rows: unknown[][] = []
          let settled: 'full' | 'timeout' | null = null
          const timer = setTimeout(() => {
            settled = 'timeout'
            request.cancel()
          }, opts.timeoutMs)

          // only the FIRST result set is the answer; a batch that returns more is cut there
          let sets = 0
          request.on('recordset', (cols: Array<{ name: string; type: unknown }>) => {
            sets += 1
            if (sets === 1) columns = cols.map((c) => ({ name: c.name, type: mssqlTypeName(c.type) }))
          })
          request.on('row', (row: unknown[]) => {
            if (sets !== 1 || settled) return
            rows.push(row)
            if (rows.length >= opts.maxRows) {
              settled = 'full'
              request.cancel()
            }
          })
          let failure: unknown = null
          request.on('error', (err: unknown) => {
            // the cancel we sent comes back as an error of its own
            if (!settled) failure = err
          })
          request.on('done', () => {
            clearTimeout(timer)
            if (settled === 'timeout') reject(timedOut(opts.timeoutMs))
            else if (failure) reject(failure)
            else resolve({ columns, rows })
          })
          request.query(sql)
        })
      } finally {
        await tx.rollback().catch(() => {})
      }
    },
    async close() {
      await pool.close()
    },
  }
}

// --- Oracle ---------------------------------------------------------------

// LOBs arrive as values, not as streams somebody has to remember to drain.
oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB]
oracledb.fetchAsBuffer = [oracledb.BLOB]

function oracleAttrs(config: Config, secrets: Secrets): oracledb.ConnectionAttributes {
  return {
    user: config.username,
    password: secrets.password ?? '',
    connectString: `${config.host}:${config.port || 1521}/${config.serviceName}`,
    connectTimeout: CONNECT_TIMEOUT_MS / 1000,
  }
}

function buildOracle(config: Config, secrets: Secrets, max: number): EngineClient {
  let pooling: Promise<oracledb.Pool> | null = null
  const pooled = () => {
    pooling ??= oracledb
      .createPool({ ...oracleAttrs(config, secrets), poolMin: 0, poolMax: max, poolTimeout: 60 })
      .catch((err) => {
        pooling = null
        throw err
      })
    return pooling
  }

  return {
    engine: 'oracle',
    async select(sql, params, opts) {
      const conn = await (await pooled()).getConnection()
      try {
        conn.callTimeout = opts.timeoutMs
        // must be the first statement of the transaction, and the rollback below ends it
        await conn.execute('SET TRANSACTION READ ONLY')
        const res = await conn.execute<unknown[]>(sql, params as oracledb.BindParameters, {
          maxRows: opts.maxRows,
          outFormat: oracledb.OUT_FORMAT_ARRAY,
        })
        const columns = (res.metaData ?? []).map((m) => ({ name: m.name, type: (m.dbTypeName ?? 'unknown').toLowerCase() }))
        const rows = res.rows ?? []
        zonelessDates(columns, rows, true)
        return { columns, rows }
      } finally {
        await conn.rollback().catch(() => {})
        await conn.close().catch(() => {})
      }
    },
    async close() {
      if (!pooling) return
      const pool = await pooling.catch(() => null)
      await pool?.close(0)
    },
  }
}

// --- Firebird (and SQL Account) --------------------------------------------

function firebirdOptions(config: Config, secrets: Secrets): Firebird.Options {
  return {
    host: config.host,
    port: Number(config.port || 3050),
    database: config.database,
    user: config.username || 'SYSDBA',
    password: secrets.password ?? '',
    encoding: (config.charset || 'UTF8') as Firebird.Options['encoding'],
    lowercase_keys: false,
    blobAsText: true,
  }
}

// RDB$FIELD_TYPE codes, as `RDB$FIELDS` stores them
const FIREBIRD_FIELD_TYPES: Record<number, string> = {
  7: 'smallint', 8: 'integer', 10: 'float', 12: 'date', 13: 'time', 14: 'char',
  16: 'bigint', 23: 'boolean', 24: 'decfloat', 25: 'decfloat', 26: 'int128',
  27: 'double precision', 28: 'time with time zone', 29: 'timestamp with time zone',
  35: 'timestamp', 37: 'varchar', 261: 'blob',
}

export function firebirdTypeName(code: number, subType = 0): string {
  // an exact numeric is stored as an integer type with a sub-type saying which
  if ((code === 7 || code === 8 || code === 16 || code === 26) && subType === 1) return 'numeric'
  if ((code === 7 || code === 8 || code === 16 || code === 26) && subType === 2) return 'decimal'
  if (code === 261 && subType === 1) return 'blob sub_type text'
  return FIREBIRD_FIELD_TYPES[code] ?? `type ${code}`
}

/** SQLDA type codes, as a prepared statement describes its output (low bit = nullable). */
const FIREBIRD_SQLDA_TYPES: Record<number, string> = {
  448: 'varchar', 452: 'char', 480: 'double precision', 482: 'float', 496: 'integer',
  500: 'smallint', 510: 'timestamp', 520: 'blob', 560: 'time', 570: 'date', 580: 'bigint',
  32750: 'decfloat', 32752: 'int128', 32754: 'timestamp with time zone',
  32756: 'time with time zone', 32760: 'decfloat', 32762: 'decfloat', 32764: 'boolean',
}

interface FirebirdOutput {
  alias?: string
  field?: string
  type: number
  scale?: number
}

interface FirebirdFetch {
  data?: unknown[][]
  /** true once the cursor is exhausted */
  fetched?: boolean
}

function firebirdColumn(out: FirebirdOutput): EngineColumn {
  const base = FIREBIRD_SQLDA_TYPES[out.type & ~1] ?? `type ${out.type}`
  // a scaled integer is how NUMERIC and DECIMAL travel
  return { name: out.alias || out.field || '', type: (out.scale ?? 0) < 0 ? 'numeric' : base }
}

function buildFirebird(config: Config, secrets: Secrets, max: number): EngineClient {
  const pool = Firebird.pool(max, firebirdOptions(config, secrets))
  pool.on('error', () => {})

  return {
    engine: 'firebird',
    select(sql, params, opts) {
      return pool.withConnection(async (db: Firebird.Database) => {
        const tx = await db.transactionAsync({ readOnly: true })
        try {
          // A prepared statement rather than `query()`, which reads the cursor
          // to its end: this stops asking once it has `maxRows`.
          const statement = await tx.newStatementAsync(sql)
          try {
            await statement.executeAsync(tx, params, { signal: AbortSignal.timeout(opts.timeoutMs) })
            const output = ((statement as unknown as { output?: FirebirdOutput[] }).output ?? [])
            const rows: unknown[][] = []
            while (rows.length < opts.maxRows) {
              const page = (await statement.fetchAsync(tx, opts.maxRows - rows.length)) as FirebirdFetch
              rows.push(...(page.data ?? []))
              if (page.fetched || !page.data?.length) break
            }
            // a BLOB arrives as a reader for the transaction it was fetched in
            for (const row of rows) {
              for (let i = 0; i < row.length; i++) {
                const cell = row[i]
                if (typeof cell === 'function') {
                  row[i] = ((await (cell as (t: unknown) => Promise<{ value: unknown }>)(tx)) ?? {}).value ?? null
                }
              }
            }
            const columns = output.map(firebirdColumn)
            zonelessDates(columns, rows, false)
            return { columns, rows: rows.slice(0, opts.maxRows) }
          } finally {
            await statement.closeAsync().catch(() => {})
          }
        } finally {
          await tx.rollbackAsync().catch(() => {})
        }
      })
    },
    close() {
      return pool.destroyAsync()
    },
  }
}

// --- factory + ping -------------------------------------------------------

export function buildEngineClient(engine: ReadonlySqlEngine, config: Config, secrets: Secrets, max = 3): EngineClient {
  if (engine === 'mssql') return buildMssql(config, secrets, max)
  if (engine === 'oracle') return buildOracle(config, secrets, max)
  return buildFirebird(config, secrets, max)
}

const PING_SQL: Record<ReadonlySqlEngine, string> = {
  mssql: 'SELECT @@VERSION',
  oracle: 'SELECT banner FROM v$version FETCH FIRST 1 ROWS ONLY',
  firebird: "SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') FROM rdb$database",
}

/** One connection, one statement, closed again — the message is the server's own version line. */
export async function pingEngine(engine: ReadonlySqlEngine, config: Config, secrets: Secrets): Promise<string> {
  const client = buildEngineClient(engine, config, secrets, 1)
  try {
    const { rows } = await client.select(PING_SQL[engine], [], { maxRows: 1, timeoutMs: CONNECT_TIMEOUT_MS })
    const version = String(rows[0]?.[0] ?? '').split('\n')[0]!.trim()
    return engine === 'firebird' ? `Firebird ${version}` : version || 'connected'
  } finally {
    await client.close().catch(() => {})
  }
}

// --- introspection --------------------------------------------------------

/** The catalog queries run with their own bounds, not a caller's. */
const CATALOG: SelectOptions = { maxRows: 50_000, timeoutMs: REQUEST_TIMEOUT_CAP_MS }

/** Firebird has no schemas below 6.0; its tables are listed under this one name. */
export const FIREBIRD_SCHEMA = 'main'

export async function listEngineTables(client: EngineClient): Promise<Array<{ schema: string; table: string }>> {
  if (client.engine === 'firebird') {
    const { rows } = await client.select(
      `SELECT TRIM(RDB$RELATION_NAME) FROM RDB$RELATIONS
       WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VIEW_BLR IS NULL
       ORDER BY 1`,
      [],
      CATALOG,
    )
    return rows.map((r) => ({ schema: FIREBIRD_SCHEMA, table: String(r[0]) }))
  }
  const sql =
    client.engine === 'mssql'
      ? `SELECT TABLE_SCHEMA, TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME`
      : `SELECT owner, table_name FROM all_tables
         WHERE owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y')
         ORDER BY owner, table_name`
  const { rows } = await client.select(sql, [], CATALOG)
  return rows.map((r) => ({ schema: String(r[0]), table: String(r[1]) }))
}

export interface EngineColumnRow {
  name: string
  type: string
  /** 'YES' | 'NO', the information_schema spelling the other drivers already answer in */
  nullable: string
  defaultValue: string | null
}

export interface EngineConstraintRow {
  type: string
  column: string
  refTable: string | null
  refColumn: string | null
}

const text = (v: unknown): string | null => (v == null ? null : String(v).trim())

export async function describeEngineTable(
  client: EngineClient,
  schema: string,
  table: string,
): Promise<{ columns: EngineColumnRow[]; constraints: EngineConstraintRow[] }> {
  if (client.engine === 'mssql') {
    const cols = await client.select(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = @p1 AND TABLE_NAME = @p2 ORDER BY ORDINAL_POSITION`,
      [schema, table],
      CATALOG,
    )
    const keys = await client.select(
      `SELECT tc.CONSTRAINT_TYPE, kcu.COLUMN_NAME, ref.TABLE_NAME, ref.COLUMN_NAME
       FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
         ON kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND kcu.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
       LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
         ON rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
       LEFT JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ref
         ON ref.CONSTRAINT_NAME = rc.UNIQUE_CONSTRAINT_NAME AND ref.CONSTRAINT_SCHEMA = rc.UNIQUE_CONSTRAINT_SCHEMA
        AND ref.ORDINAL_POSITION = kcu.ORDINAL_POSITION
       WHERE tc.TABLE_SCHEMA = @p1 AND tc.TABLE_NAME = @p2
         AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')`,
      [schema, table],
      CATALOG,
    )
    return {
      columns: cols.rows.map((r) => ({ name: String(r[0]), type: String(r[1]), nullable: String(r[2]), defaultValue: text(r[3]) })),
      constraints: keys.rows.map((r) => ({ type: String(r[0]), column: String(r[1]), refTable: text(r[2]), refColumn: text(r[3]) })),
    }
  }

  if (client.engine === 'oracle') {
    const cols = await client.select(
      `SELECT column_name, data_type, nullable, data_default FROM all_tab_columns
       WHERE owner = :1 AND table_name = :2 ORDER BY column_id`,
      [schema, table],
      CATALOG,
    )
    const keys = await client.select(
      `SELECT c.constraint_type, cc.column_name, rcc.table_name, rcc.column_name
       FROM all_constraints c
       JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
       LEFT JOIN all_cons_columns rcc
         ON rcc.owner = c.r_owner AND rcc.constraint_name = c.r_constraint_name AND rcc.position = cc.position
       WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type IN ('P', 'R', 'U')`,
      [schema, table],
      CATALOG,
    )
    const kinds: Record<string, string> = { P: 'PRIMARY KEY', R: 'FOREIGN KEY', U: 'UNIQUE' }
    return {
      columns: cols.rows.map((r) => ({
        name: String(r[0]),
        type: String(r[1]).toLowerCase(),
        nullable: r[2] === 'Y' ? 'YES' : 'NO',
        defaultValue: text(r[3]),
      })),
      constraints: keys.rows.map((r) => ({
        type: kinds[String(r[0])] ?? String(r[0]),
        column: String(r[1]),
        refTable: text(r[2]),
        refColumn: text(r[3]),
      })),
    }
  }

  const cols = await client.select(
    `SELECT TRIM(rf.RDB$FIELD_NAME), f.RDB$FIELD_TYPE, COALESCE(f.RDB$FIELD_SUB_TYPE, 0),
            COALESCE(rf.RDB$NULL_FLAG, f.RDB$NULL_FLAG, 0),
            CAST(COALESCE(rf.RDB$DEFAULT_SOURCE, f.RDB$DEFAULT_SOURCE) AS VARCHAR(1000))
     FROM RDB$RELATION_FIELDS rf
     JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
     WHERE rf.RDB$RELATION_NAME = ?
     ORDER BY rf.RDB$FIELD_POSITION`,
    [table],
    CATALOG,
  )
  const keys = await client.select(
    `SELECT TRIM(rc.RDB$CONSTRAINT_TYPE), TRIM(seg.RDB$FIELD_NAME), TRIM(target.RDB$RELATION_NAME), TRIM(tseg.RDB$FIELD_NAME)
     FROM RDB$RELATION_CONSTRAINTS rc
     JOIN RDB$INDEX_SEGMENTS seg ON seg.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
     LEFT JOIN RDB$REF_CONSTRAINTS ref ON ref.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
     LEFT JOIN RDB$RELATION_CONSTRAINTS target ON target.RDB$CONSTRAINT_NAME = ref.RDB$CONST_NAME_UQ
     LEFT JOIN RDB$INDEX_SEGMENTS tseg
       ON tseg.RDB$INDEX_NAME = target.RDB$INDEX_NAME AND tseg.RDB$FIELD_POSITION = seg.RDB$FIELD_POSITION
     WHERE rc.RDB$RELATION_NAME = ? AND rc.RDB$CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')`,
    [table],
    CATALOG,
  )
  return {
    columns: cols.rows.map((r) => ({
      name: String(r[0]),
      type: firebirdTypeName(Number(r[1]), Number(r[2])),
      nullable: Number(r[3]) === 1 ? 'NO' : 'YES',
      // stored with its keyword: `DEFAULT 0`
      defaultValue: text(r[4])?.replace(/^default\s+/i, '') ?? null,
    })),
    constraints: keys.rows.map((r) => ({ type: String(r[0]), column: String(r[1]), refTable: text(r[2]), refColumn: text(r[3]) })),
  }
}
