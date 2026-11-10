import { createClient, type ClickHouseClient, type ClickHouseSettings } from '@clickhouse/client'
import { config } from '../config.js'
import { breakerFor, isDependencyFailure } from './breaker.js'

/**
 * docs/CLICKHOUSE.md §3 — the platform telemetry store's clients. One per role, never shared:
 *
 *   admin   schema bootstrap only (users, profile, row policy, migrations)
 *   writer  INSERT on the telemetry database, nothing else
 *   reader  readonly=2 behind the workspace row policy; every read sets SQL_workspace_id
 *
 * No function here accepts SQL text built from caller input. Statements are compiled by the
 * store and every value travels as a bound `{name:Type}` parameter (§0 rule 3).
 */

export type ClickHouseRole = 'admin' | 'writer' | 'reader'

export const CLICKHOUSE_READ_BREAKER = 'clickhouse:read'

export const clickhouseConfigured = (): boolean => config.CLICKHOUSE_URL !== ''

const credentials: Record<ClickHouseRole, () => { username: string; password: string }> = {
  admin: () => ({ username: config.CLICKHOUSE_ADMIN_USER, password: config.CLICKHOUSE_ADMIN_PASSWORD }),
  writer: () => ({ username: config.CLICKHOUSE_WRITER_USER, password: config.CLICKHOUSE_WRITER_PASSWORD }),
  reader: () => ({ username: config.CLICKHOUSE_READER_USER, password: config.CLICKHOUSE_READER_PASSWORD }),
}

const clients = new Map<ClickHouseRole, ClickHouseClient>()

/**
 * The client for a role, created on first use. Throws when ClickHouse is not configured —
 * callers decide per signal whether ClickHouse is in play (the C3/C4 flags), so reaching
 * here unconfigured is a wiring bug, not a runtime condition to degrade around.
 */
export function clickhouse(role: ClickHouseRole): ClickHouseClient {
  if (!clickhouseConfigured()) throw new Error('ClickHouse is not configured (CLICKHOUSE_URL is blank)')
  let client = clients.get(role)
  if (!client) {
    client = createClient({
      url: config.CLICKHOUSE_URL,
      ...credentials[role](),
      // the admin creates the database, so it cannot name it as its session default
      ...(role === 'admin' ? {} : { database: config.CLICKHOUSE_DATABASE }),
      request_timeout: config.CLICKHOUSE_REQUEST_TIMEOUT_MS,
      application: `ibrahim-${role}`,
      compression: { request: role === 'writer', response: true },
    })
    clients.set(role, client)
  }
  return client
}

/**
 * Settings every reader statement carries: the workspace the row policy reads (§3 — the
 * compiled WHERE says it too; both must hold) and the overflow modes that turn a ceiling
 * into a partial answer rather than an error (§4.6), which maps onto `timedOut`/`partial`.
 */
export function readerSettings(workspaceId: string, extra: ClickHouseSettings = {}): ClickHouseSettings {
  return {
    SQL_workspace_id: workspaceId,
    timeout_overflow_mode: 'break',
    read_overflow_mode: 'break',
    ...extra,
  } as ClickHouseSettings
}

/** Reads fail fast while the store is down, the way the ES read path does (lib/es-breaker.ts). */
export function readBreaker() {
  return breakerFor(CLICKHOUSE_READ_BREAKER, { failureThreshold: 5, cooldownMs: 15_000, isFailure: isDependencyFailure })
}

/** /readyz: `null` when not configured, so "not in use" never reads as "down". */
export async function pingClickHouse(): Promise<boolean | null> {
  if (!clickhouseConfigured()) return null
  try {
    const res = await clickhouse('reader').ping()
    return res.success
  } catch {
    return false
  }
}

export async function closeClickHouse(): Promise<void> {
  const open = [...clients.values()]
  clients.clear()
  await Promise.allSettled(open.map((c) => c.close()))
}
