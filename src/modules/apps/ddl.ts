import { errors } from '../../lib/errors.js'
import type { AppDef, ColumnDef, ColumnDefault, TableDef } from './catalog.js'

/**
 * DDL generator (§18, plan 14 task 1). Turns catalog `TableDef`/`ColumnDef`
 * shapes into dialect-specific SQL, dependency-ordered by the FK graph
 * (topological sort). The same generator feeds the `/ddl` preview and the
 * installer, so preview === executed (acceptance criterion).
 */

export type Dialect = 'postgresql' | 'mysql'

const quote = (ident: string, dialect: Dialect): string =>
  dialect === 'postgresql' ? `"${ident.replaceAll('"', '""')}"` : `\`${ident.replaceAll('`', '``')}\``

const qualified = (schema: string, table: string, dialect: Dialect): string =>
  `${quote(schema, dialect)}.${quote(table, dialect)}`

/** identifier-safe schema/table/column names (installer also validates schemaName). */
export const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

// ---- types -------------------------------------------------------------------------

function columnType(col: ColumnDef, dialect: Dialect): string {
  switch (col.type) {
    case 'uuid':
      return dialect === 'postgresql' ? 'uuid' : 'char(36)'
    case 'text':
      return 'text'
    case 'varchar':
      return `varchar(${col.length ?? 255})`
    case 'integer':
      return dialect === 'postgresql' ? 'integer' : 'int'
    case 'bigint':
      return 'bigint'
    case 'serial':
      return dialect === 'postgresql' ? 'bigserial' : 'bigint'
    case 'boolean':
      return dialect === 'postgresql' ? 'boolean' : 'tinyint(1)'
    case 'timestamp':
      return dialect === 'postgresql' ? 'timestamptz' : 'datetime'
    case 'date':
      return 'date'
    case 'numeric': {
      const p = col.precision ?? 18
      const s = col.scale ?? 2
      return dialect === 'postgresql' ? `numeric(${p},${s})` : `decimal(${p},${s})`
    }
    case 'json':
      return dialect === 'postgresql' ? 'jsonb' : 'json'
  }
}

function defaultSql(def: ColumnDefault, dialect: Dialect): string {
  if (def === 'now') return dialect === 'postgresql' ? 'now()' : 'CURRENT_TIMESTAMP'
  if (def === 'uuid') return dialect === 'postgresql' ? 'gen_random_uuid()' : '(UUID())'
  const v = def.literal
  if (typeof v === 'boolean') return dialect === 'postgresql' ? String(v) : v ? '1' : '0'
  if (typeof v === 'number') return String(v)
  return `'${v.replaceAll("'", "''")}'`
}

interface ColumnOpts {
  /** emit inline PRIMARY KEY / UNIQUE / REFERENCES (CREATE TABLE); off for ADD COLUMN on mysql */
  inlineConstraints: boolean
}

function columnClause(col: ColumnDef, schema: string, tables: TableDef[], dialect: Dialect, opts: ColumnOpts): string {
  if (!IDENTIFIER_RE.test(col.name)) {
    throw errors.badRequest('bad_identifier', `invalid column name "${col.name}"`)
  }
  const parts = [quote(col.name, dialect), columnType(col, dialect)]
  const serialAuto = col.type === 'serial' && dialect === 'mysql'
  if (serialAuto) parts.push('AUTO_INCREMENT')
  if (col.default !== undefined) parts.push(`DEFAULT ${defaultSql(col.default, dialect)}`)
  if (!col.nullable) parts.push('NOT NULL')
  if (opts.inlineConstraints) {
    if (col.primaryKey) parts.push('PRIMARY KEY')
    if (col.unique && !col.primaryKey) parts.push('UNIQUE')
    if (col.references) {
      const refCol = col.references.column ?? primaryKeyName(tables, col.references.table)
      parts.push(`REFERENCES ${qualified(schema, col.references.table, dialect)} (${quote(refCol, dialect)})`)
    }
  }
  return parts.join(' ')
}

function primaryKeyName(tables: TableDef[], tableName: string): string {
  const table = tables.find((t) => t.name === tableName)
  const pkCol = table?.columns.find((c) => c.primaryKey)
  if (!pkCol) throw errors.badRequest('bad_reference', `FK targets "${tableName}" which has no primary key`)
  return pkCol.name
}

// ---- topological sort (FK dependency order) ----------------------------------------

/** Kahn's algorithm over the FK graph; self-references are ignored. Throws on a cycle. */
export function topoSort(tables: TableDef[]): TableDef[] {
  const byName = new Map(tables.map((t) => [t.name, t]))
  const deps = new Map<string, Set<string>>()
  for (const t of tables) {
    const set = new Set<string>()
    for (const c of t.columns) {
      if (c.references && c.references.table !== t.name && byName.has(c.references.table)) {
        set.add(c.references.table)
      }
    }
    deps.set(t.name, set)
  }
  const ordered: TableDef[] = []
  const done = new Set<string>()
  // deterministic: repeatedly take tables whose deps are all satisfied, catalog order
  while (ordered.length < tables.length) {
    const next = tables.find((t) => !done.has(t.name) && [...deps.get(t.name)!].every((d) => done.has(d)))
    if (!next) {
      const remaining = tables.filter((t) => !done.has(t.name)).map((t) => t.name)
      throw errors.badRequest('fk_cycle', `foreign-key cycle among tables: ${remaining.join(', ')}`)
    }
    ordered.push(next)
    done.add(next.name)
  }
  return ordered
}

// ---- statement builders ------------------------------------------------------------

function createTableSql(table: TableDef, schema: string, allTables: TableDef[], dialect: Dialect): string {
  if (!IDENTIFIER_RE.test(table.name)) throw errors.badRequest('bad_identifier', `invalid table name "${table.name}"`)
  const cols = table.columns.map((c) => `  ${columnClause(c, schema, allTables, dialect, { inlineConstraints: true })}`)
  return `CREATE TABLE ${qualified(schema, table.name, dialect)} (\n${cols.join(',\n')}\n)`
}

function indexStatements(table: TableDef, schema: string, dialect: Dialect): string[] {
  const out: string[] = []
  for (const idx of table.indexes ?? []) {
    for (const c of idx.columns) {
      if (!IDENTIFIER_RE.test(c)) throw errors.badRequest('bad_identifier', `invalid index column "${c}"`)
    }
    const name = `${table.name}_${idx.columns.join('_')}_idx`
    const cols = idx.columns.map((c) => quote(c, dialect)).join(', ')
    const unique = idx.unique ? 'UNIQUE ' : ''
    out.push(`CREATE ${unique}INDEX ${quote(name, dialect)} ON ${qualified(schema, table.name, dialect)} (${cols})`)
  }
  return out
}

export function createSchemaSql(schema: string, dialect: Dialect): string {
  return `CREATE SCHEMA IF NOT EXISTS ${quote(schema, dialect)}`
}

export interface GeneratedDDL {
  /** dependency-ordered, ready to run one at a time */
  statements: string[]
  /** the same statements joined for preview */
  sql: string
}

/** Full install DDL for an app: create schema → tables (FK order) → indexes. */
export function generateDDL(tables: TableDef[], dialect: Dialect, schema: string): GeneratedDDL {
  if (!IDENTIFIER_RE.test(schema)) throw errors.badRequest('bad_identifier', `invalid schema name "${schema}"`)
  const ordered = topoSort(tables)
  const statements = [createSchemaSql(schema, dialect)]
  for (const table of ordered) statements.push(createTableSql(table, schema, tables, dialect))
  for (const table of ordered) statements.push(...indexStatements(table, schema, dialect))
  return { statements, sql: statements.map((s) => `${s};`).join('\n\n') }
}

// ---- upgrade diff (plan 14 task 2) -------------------------------------------------

export interface UpgradeDiff {
  /** additive ALTER/CREATE statements to run, in order */
  statements: string[]
  /** human-readable summary of what changes */
  additions: string[]
}

/**
 * Diff the installed catalog snapshot against the current catalog and produce
 * ADDITIVE migrations only (new tables, new columns). Any destructive change
 * (dropped table/column, changed type, tightened nullability, or a new NOT NULL
 * column without a default) is rejected with the offending list.
 */
export function diffUpgrade(oldTables: TableDef[], newTables: TableDef[], dialect: Dialect, schema: string): UpgradeDiff {
  const oldByName = new Map(oldTables.map((t) => [t.name, t]))
  const newByName = new Map(newTables.map((t) => [t.name, t]))
  const destructive: string[] = []
  const statements: string[] = []
  const additions: string[] = []

  // dropped tables
  for (const t of oldTables) {
    if (!newByName.has(t.name)) destructive.push(`table "${t.name}" removed`)
  }

  // new tables — additive; ordered so new tables that depend on each other create in FK order
  const brandNew = topoSort(newTables).filter((t) => !oldByName.has(t.name))
  for (const t of brandNew) {
    statements.push(createTableSql(t, schema, newTables, dialect))
    statements.push(...indexStatements(t, schema, dialect))
    additions.push(`create table "${t.name}"`)
  }

  // existing tables — column-level diff
  for (const newT of newTables) {
    const oldT = oldByName.get(newT.name)
    if (!oldT) continue
    const oldCols = new Map(oldT.columns.map((c) => [c.name, c]))
    const newCols = new Map(newT.columns.map((c) => [c.name, c]))

    for (const oc of oldT.columns) {
      const nc = newCols.get(oc.name)
      if (!nc) {
        destructive.push(`column "${newT.name}.${oc.name}" removed`)
        continue
      }
      if (columnType(nc, dialect) !== columnType(oc, dialect)) {
        destructive.push(`column "${newT.name}.${oc.name}" type ${columnType(oc, dialect)} → ${columnType(nc, dialect)}`)
      }
      if (oc.nullable && !nc.nullable) {
        destructive.push(`column "${newT.name}.${oc.name}" tightened to NOT NULL`)
      }
    }

    for (const nc of newT.columns) {
      if (oldCols.has(nc.name)) continue
      if (!nc.nullable && nc.default === undefined) {
        destructive.push(`column "${newT.name}.${nc.name}" is NOT NULL without a default (unsafe on existing rows)`)
        continue
      }
      // mysql ignores inline REFERENCES on ADD COLUMN — keep additive columns constraint-light there
      const opts = { inlineConstraints: dialect === 'postgresql' }
      statements.push(
        `ALTER TABLE ${qualified(schema, newT.name, dialect)} ADD COLUMN ${columnClause(nc, schema, newTables, dialect, opts)}`,
      )
      additions.push(`add column "${newT.name}.${nc.name}"`)
    }
  }

  if (destructive.length > 0) {
    throw errors.badRequest('destructive_upgrade', 'Upgrade requires destructive changes', { changes: destructive })
  }
  return { statements, additions }
}
