import { createHash } from 'node:crypto'
import type { Client as EsClient } from '@elastic/elasticsearch'
import type { Pool as MysqlPool } from 'mysql2/promise'
import type { MongoClient } from 'mongodb'
import type postgres from 'postgres'
import { buildEsClient, buildMongoClient, buildMysqlPool, buildPgClient, buildSupabaseClient, type Config, type Secrets } from './drivers.js'
import { buildEngineClient, type EngineClient } from './engines.js'
import { READONLY_SQL_ENGINES } from './registry.js'

/**
 * Per-source lazy connection pools keyed by source id, invalidated when the
 * config hash changes (§5 "Connection pooling"). Capped size + idle eviction
 * are set in the driver factories. Query proxy (plan 03) reuses these.
 */

const POOL_MAX = 5

type PoolClient =
  | { kind: 'elasticsearch'; client: EsClient }
  | { kind: 'postgresql'; client: postgres.Sql }
  | { kind: 'mysql'; client: MysqlPool }
  | { kind: 'mongodb'; client: MongoClient }
  /** SQL Server, Oracle, Firebird — one read-only shape, see `engines.ts` */
  | { kind: 'readonly_sql'; client: EngineClient }

interface PoolEntry {
  hash: string
  pool: PoolClient
}

const pools = new Map<string, PoolEntry>()

const hashOf = (type: string, config: Config, secrets: Secrets): string =>
  createHash('sha256').update(JSON.stringify([type, config, secrets])).digest('hex')

async function closePool(pool: PoolClient): Promise<void> {
  try {
    if (pool.kind === 'postgresql') await pool.client.end({ timeout: 5 })
    else if (pool.kind === 'mysql') await pool.client.end()
    else if (pool.kind === 'mongodb') await pool.client.close()
    else if (pool.kind === 'readonly_sql') await pool.client.close()
    else await pool.client.close()
  } catch {
    // eviction is best-effort
  }
}

export function getPool(sourceId: string, type: string, config: Config, secrets: Secrets): PoolClient {
  const hash = hashOf(type, config, secrets)
  const existing = pools.get(sourceId)
  if (existing && existing.hash === hash) return existing.pool
  if (existing) void closePool(existing.pool) // config changed → rebuild

  let pool: PoolClient
  switch (type) {
    case 'elasticsearch':
      pool = { kind: 'elasticsearch', client: buildEsClient(config, secrets) }
      break
    case 'postgresql':
    case 'cockroachdb':
    case 'timescaledb':
      pool = { kind: 'postgresql', client: buildPgClient(config, secrets, POOL_MAX) }
      break
    // Supabase is Postgres: the pool reports `postgresql`, so every kind-based
    // branch downstream (query proxy, introspection, machine actions) is reached
    // by it without a line of its own.
    case 'supabase':
      pool = { kind: 'postgresql', client: buildSupabaseClient(config, secrets, POOL_MAX) }
      break
    case 'mysql':
    case 'mariadb':
      pool = { kind: 'mysql', client: buildMysqlPool(config, secrets, POOL_MAX) }
      break
    case 'mongodb':
      pool = { kind: 'mongodb', client: buildMongoClient(config, secrets, POOL_MAX) }
      break
    default: {
      const engine = READONLY_SQL_ENGINES[type]
      if (!engine) throw new Error(`Connector type "${type}" has no pooled client`)
      pool = { kind: 'readonly_sql', client: buildEngineClient(engine, config, secrets, POOL_MAX) }
    }
  }
  pools.set(sourceId, { hash, pool })
  return pool
}

export async function invalidatePool(sourceId: string): Promise<void> {
  const entry = pools.get(sourceId)
  if (!entry) return
  pools.delete(sourceId)
  await closePool(entry.pool)
}

export async function closeAllPools(): Promise<void> {
  const entries = [...pools.values()]
  pools.clear()
  await Promise.all(entries.map((e) => closePool(e.pool)))
}
