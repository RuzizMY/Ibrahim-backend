import type { RowDataPacket } from 'mysql2/promise'
import type { Config, Secrets } from './drivers.js'
import { describeEngineTable, listEngineTables } from './engines.js'
import { getPool } from './pools.js'

/** Schema introspection (§5.3) — feeds sidebar tree, SQL Discover, app installer. */

export interface EsIndexInfo {
  name: string
  health: string
  docsCount: number
  sizeBytes: number
  updatedAt: string | null
}

export interface SchemaInfo {
  name: string
  tables: string[]
}

export interface ColumnInfo {
  name: string
  type: string
  nullable: boolean
  defaultValue: string | null
  isPrimaryKey: boolean
  isForeignKey: boolean
  references?: { table: string; column: string }
  isUnique: boolean
}

export interface MongoCollectionInfo {
  name: string
  count: number
  sizeBytes: number
}

interface Source {
  id: string
  type: string
  config: Config
}

export async function listEsIndices(source: Source, secrets: Secrets): Promise<EsIndexInfo[]> {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'elasticsearch') throw new Error('not an elasticsearch source')
  const rows = (await pool.client.cat.indices({
    format: 'json',
    bytes: 'b',
    h: 'index,health,docs.count,store.size,creation.date.string',
  })) as Array<Record<string, string>>
  const prefix = source.config.indexPrefix ?? ''
  return rows
    .filter((r) => !prefix || (r.index ?? '').startsWith(prefix))
    .map((r) => ({
      name: r.index ?? '',
      health: r.health ?? 'unknown',
      docsCount: Number(r['docs.count'] ?? 0),
      sizeBytes: Number(r['store.size'] ?? 0),
      updatedAt: r['creation.date.string'] ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

const PG_SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast']
const MYSQL_SYSTEM_SCHEMAS = ['mysql', 'information_schema', 'performance_schema', 'sys']

export async function listSqlSchemas(source: Source, secrets: Secrets): Promise<SchemaInfo[]> {
  const pool = getPool(source.id, source.type, source.config, secrets)
  let rows: Array<{ schema: string; table: string }>
  if (pool.kind === 'postgresql') {
    rows = await pool.client<Array<{ schema: string; table: string }>>`
      SELECT table_schema AS schema, table_name AS table
      FROM information_schema.tables
      WHERE table_schema NOT IN ${pool.client(PG_SYSTEM_SCHEMAS)} AND table_type = 'BASE TABLE'
      ORDER BY table_schema, table_name`
  } else if (pool.kind === 'mysql') {
    const [result] = await pool.client.query<RowDataPacket[]>(
      `SELECT table_schema AS \`schema\`, table_name AS \`table\`
       FROM information_schema.tables
       WHERE table_schema NOT IN (?) AND table_type = 'BASE TABLE'
       ORDER BY table_schema, table_name`,
      [MYSQL_SYSTEM_SCHEMAS],
    )
    rows = result as Array<{ schema: string; table: string }>
  } else if (pool.kind === 'readonly_sql') {
    rows = await listEngineTables(pool.client)
  } else {
    throw new Error('not a sql source')
  }
  const bySchema = new Map<string, string[]>()
  for (const row of rows) {
    const tables = bySchema.get(row.schema) ?? []
    tables.push(row.table)
    bySchema.set(row.schema, tables)
  }
  return [...bySchema.entries()].map(([name, tables]) => ({ name, tables }))
}

export async function describeSqlTable(
  source: Source,
  secrets: Secrets,
  schema: string,
  table: string,
): Promise<{ columns: ColumnInfo[] }> {
  const pool = getPool(source.id, source.type, source.config, secrets)

  if (pool.kind === 'postgresql') {
    const sql = pool.client
    const cols = await sql<Array<{ name: string; type: string; nullable: string; defaultValue: string | null }>>`
      SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS "defaultValue"
      FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = ${table}
      ORDER BY ordinal_position`
    const constraints = await sql<
      Array<{ type: string; column: string; refTable: string | null; refColumn: string | null }>
    >`
      SELECT tc.constraint_type AS type, kcu.column_name AS column,
             CASE WHEN tc.constraint_type = 'FOREIGN KEY' THEN ccu.table_name END AS "refTable",
             CASE WHEN tc.constraint_type = 'FOREIGN KEY' THEN ccu.column_name END AS "refColumn"
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      LEFT JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
      WHERE tc.table_schema = ${schema} AND tc.table_name = ${table}
        AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')`
    return { columns: mergeColumns(cols, constraints) }
  }

  if (pool.kind === 'mysql') {
    const [cols] = await pool.client.query<RowDataPacket[]>(
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable,
              column_default AS defaultValue, column_key AS columnKey
       FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ?
       ORDER BY ordinal_position`,
      [schema, table],
    )
    const [fks] = await pool.client.query<RowDataPacket[]>(
      `SELECT column_name AS \`column\`, referenced_table_name AS refTable, referenced_column_name AS refColumn
       FROM information_schema.key_column_usage
       WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL`,
      [schema, table],
    )
    const constraints = [
      ...(cols as Array<{ name: string; columnKey: string }>)
        .filter((c) => c.columnKey === 'PRI')
        .map((c) => ({ type: 'PRIMARY KEY', column: c.name, refTable: null, refColumn: null })),
      ...(cols as Array<{ name: string; columnKey: string }>)
        .filter((c) => c.columnKey === 'UNI')
        .map((c) => ({ type: 'UNIQUE', column: c.name, refTable: null, refColumn: null })),
      ...(fks as Array<{ column: string; refTable: string; refColumn: string }>).map((f) => ({
        type: 'FOREIGN KEY',
        column: f.column,
        refTable: f.refTable,
        refColumn: f.refColumn,
      })),
    ]
    return {
      columns: mergeColumns(
        cols as Array<{ name: string; type: string; nullable: string; defaultValue: string | null }>,
        constraints,
      ),
    }
  }

  if (pool.kind === 'readonly_sql') {
    const { columns, constraints } = await describeEngineTable(pool.client, schema, table)
    return { columns: mergeColumns(columns, constraints) }
  }

  throw new Error('not a sql source')
}

function mergeColumns(
  cols: Array<{ name: string; type: string; nullable: string; defaultValue: string | null }>,
  constraints: Array<{ type: string; column: string; refTable: string | null; refColumn: string | null }>,
): ColumnInfo[] {
  return cols.map((c) => {
    const mine = constraints.filter((k) => k.column === c.name)
    const fk = mine.find((k) => k.type === 'FOREIGN KEY')
    return {
      name: c.name,
      type: c.type,
      nullable: c.nullable === 'YES',
      defaultValue: c.defaultValue,
      isPrimaryKey: mine.some((k) => k.type === 'PRIMARY KEY'),
      isForeignKey: !!fk,
      ...(fk?.refTable ? { references: { table: fk.refTable, column: fk.refColumn ?? '' } } : {}),
      isUnique: mine.some((k) => k.type === 'UNIQUE' || k.type === 'PRIMARY KEY'),
    }
  })
}

export async function listMongoCollections(source: Source, secrets: Secrets): Promise<MongoCollectionInfo[]> {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'mongodb') throw new Error('not a mongodb source')
  const dbo = pool.client.db(source.config.database || undefined)
  const collections = await dbo.listCollections({}, { nameOnly: true }).toArray()
  const out: MongoCollectionInfo[] = []
  for (const coll of collections) {
    const [stats] = await dbo
      .collection(coll.name)
      .aggregate<{ storageStats?: { count?: number; size?: number } }>([{ $collStats: { storageStats: {} } }])
      .toArray()
      .catch(() => [undefined])
    out.push({
      name: coll.name,
      count: stats?.storageStats?.count ?? 0,
      sizeBytes: stats?.storageStats?.size ?? 0,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}
