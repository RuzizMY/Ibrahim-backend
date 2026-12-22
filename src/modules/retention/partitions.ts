import { sql } from 'drizzle-orm'
import { db } from '../../db/index.js'

/**
 * P1 retention, part 2 — monthly RANGE partitions (migration 0104).
 *
 * The append-only tables below are partitioned by month on their time column, so
 * retention DROPs a whole month instead of deleting it row by row. This module is
 * the maintenance half, run on the platform-retention schedule:
 *
 *  - `ensureMonthlyPartitions` keeps the current month + PARTITIONS_AHEAD months
 *    (and the DEFAULT catch-all) in place. A month whose rows already landed in
 *    DEFAULT — the job did not run for a while — is created by MOVING those rows
 *    out first, since Postgres refuses a new partition that DEFAULT overlaps.
 *  - `dropExpiredPartitions` drops month partitions whose UPPER bound is at or
 *    before the cutoff, i.e. only months wholly older than the retention window.
 *    The partly-expired month and DEFAULT are left to the batched DELETE in sweep.ts.
 *
 * Partitions are named `<table>_YYYY_MM` (UTC months) and `<table>_default`. Table
 * and column names are constants from PARTITIONED, never input.
 */

export type PartitionedTable = 'analytics_events' | 'audit_logs' | 'pentest_exchanges'

export const PARTITIONED: Record<PartitionedTable, { timeCol: string }> = {
  analytics_events: { timeCol: 'ts' },
  audit_logs: { timeCol: 'created_at' },
  pentest_exchanges: { timeCol: 'created_at' },
}

export const PARTITIONS_AHEAD = 3

const SCHEMA = 'ibrahim'
const LOCK_TIMEOUT_MS = 10_000

export const monthStart = (d: Date, offset = 0): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1))

export const partitionName = (table: PartitionedTable, month: Date): string =>
  `${table}_${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, '0')}`

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`
const rel = (name: string): string => `${q(SCHEMA)}.${q(name)}`

export interface PartitionInfo {
  name: string
  /** null for the DEFAULT partition */
  from: Date | null
  to: Date | null
}

/** `'2026-01-01 00:00:00+00'` (TimeZone UTC) → Date */
const parseBound = (s: string): Date => new Date(s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))

/** Is the table partitioned here? (A database that has not run 0104 yet is not.) */
export async function isPartitioned(table: PartitionedTable): Promise<boolean> {
  const rows = (await db.execute(sql`
    select c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${SCHEMA} and c.relname = ${table}`)) as unknown as Array<{ relkind: string }>
  return rows[0]?.relkind === 'p'
}

export async function listPartitions(table: PartitionedTable): Promise<PartitionInfo[]> {
  return db.transaction(async (tx) => {
    // bounds render in the session time zone; pin it so they parse unambiguously
    await tx.execute(sql.raw(`SET LOCAL TimeZone = 'UTC'`))
    const rows = (await tx.execute(sql`
      select c.relname as name, pg_get_expr(c.relpartbound, c.oid) as bound
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      join pg_namespace n on n.oid = p.relnamespace
      where n.nspname = ${SCHEMA} and p.relname = ${table}
      order by c.relname`)) as unknown as Array<{ name: string; bound: string }>
    return rows.map((r) => {
      const m = /FROM \('([^']+)'\) TO \('([^']+)'\)/.exec(r.bound)
      return { name: r.name, from: m ? parseBound(m[1]!) : null, to: m ? parseBound(m[2]!) : null }
    })
  })
}

/**
 * Create one month's partition. If DEFAULT already holds rows for that month, they
 * are moved into a standalone table which is then ATTACHed — all in one transaction.
 * Returns false when it already existed.
 */
export async function createMonthPartition(table: PartitionedTable, month: Date): Promise<boolean> {
  const { timeCol } = PARTITIONED[table]
  const from = monthStart(month)
  const to = monthStart(month, 1)
  const name = partitionName(table, from)
  const range = `FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`))
    const exists = (await tx.execute(sql`
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${SCHEMA} and c.relname = ${name}`)) as unknown as unknown[]
    if (exists.length > 0) return false

    const def = rel(`${table}_default`)
    const hasDefault = ((await tx.execute(sql`
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${SCHEMA} and c.relname = ${`${table}_default`}`)) as unknown as unknown[]).length > 0
    const inRange = `${q(timeCol)} >= '${from.toISOString()}' and ${q(timeCol)} < '${to.toISOString()}'`
    const stranded = hasDefault
      ? ((await tx.execute(sql.raw(`select 1 from ${def} where ${inRange} limit 1`))) as unknown as unknown[]).length > 0
      : false

    if (!stranded) {
      await tx.execute(sql.raw(`CREATE TABLE ${rel(name)} PARTITION OF ${rel(table)} ${range}`))
      return true
    }
    // DEFAULT overlaps the new range: move its rows out, then attach (indexes are
    // created on the attached table to match the parent's)
    await tx.execute(sql.raw(`LOCK TABLE ${def} IN ACCESS EXCLUSIVE MODE`))
    await tx.execute(sql.raw(`CREATE TABLE ${rel(name)} (LIKE ${rel(table)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`))
    await tx.execute(sql.raw(`INSERT INTO ${rel(name)} SELECT * FROM ${def} WHERE ${inRange}`))
    await tx.execute(sql.raw(`DELETE FROM ${def} WHERE ${inRange}`))
    await tx.execute(sql.raw(`ALTER TABLE ${rel(table)} ATTACH PARTITION ${rel(name)} ${range}`))
    return true
  })
}

/** Current month + `ahead` months, and DEFAULT. Returns the partitions created. */
export async function ensureMonthlyPartitions(table: PartitionedTable, now = new Date(), ahead = PARTITIONS_AHEAD): Promise<string[]> {
  if (!(await isPartitioned(table))) return []
  const created: string[] = []
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS ${rel(`${table}_default`)} PARTITION OF ${rel(table)} DEFAULT`))
  for (let i = 0; i <= ahead; i++) {
    const month = monthStart(now, i)
    try {
      if (await createMonthPartition(table, month)) created.push(partitionName(table, month))
    } catch (err) {
      // a concurrent creator won the race — the partition exists, which is the goal
      if ((err as { code?: string }).code !== '42P07') throw err
    }
  }
  return created
}

/** Drop month partitions that end at or before `cutoff`. DEFAULT is never dropped. */
export async function dropExpiredPartitions(table: PartitionedTable, cutoff: Date): Promise<string[]> {
  if (!(await isPartitioned(table))) return []
  const dropped: string[] = []
  for (const p of await listPartitions(table)) {
    if (!p.to || p.to.getTime() > cutoff.getTime()) continue
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`))
      await tx.execute(sql.raw(`DROP TABLE ${rel(p.name)}`))
    })
    dropped.push(p.name)
  }
  return dropped
}
