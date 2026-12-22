import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { sqlScripts } from '../../db/schema/sql-scripts.js'
import { errors } from '../../lib/errors.js'

/**
 * Saved SQL scripts — the SQL console's library of previously written queries.
 *
 * There is no `execute()` here on purpose: a script is text, and running it is
 * the SAME `POST /query/sql/:sourceId/execute` the console already calls. A
 * second execution path would be a second place for the read-only transaction,
 * the LIMIT wrap and the statement timeout to drift.
 */

export type SqlScriptRow = typeof sqlScripts.$inferSelect

export async function loadSqlScript(workspaceId: string, id: string): Promise<SqlScriptRow> {
  const [row] = await db
    .select()
    .from(sqlScripts)
    .where(and(eq(sqlScripts.id, id), eq(sqlScripts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('sql script', id)
  return row
}

/** Postgres unique-violation on (workspace_id, name) → a named 409, not a 500. */
export function isDuplicateName(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { code?: string }).code === '23505'
}
