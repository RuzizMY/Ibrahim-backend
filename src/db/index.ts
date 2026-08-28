import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { config } from '../config.js'
import * as schema from './schema.js'

// Supabase Postgres: all app tables live in the `ibrahim` schema. search_path is
// set as a startup connection parameter so every pooled connection sees it (falls
// back to public for anything unqualified we don't own).
export const sql = postgres(config.DATABASE_URL, {
  // per process — see DB_POOL_MAX in config.ts for why this is not 10
  max: config.DB_POOL_MAX,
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
  onnotice: () => {},
  connection: { search_path: config.DB_SCHEMA + ',public' },
})
export const db = drizzle(sql, { schema })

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
