import type { FastifyRequest } from 'fastify'
import { inArray, notInArray, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { hiddenObjectIds, isResourceType } from './access.js'
import { loadRequestAccess } from './gate.js'
import { ownerFilter, type OwnableType } from './ownership.js'

/**
 * What a list route adds to its WHERE for docs/TEAMS.md:
 *  - `?team=mine | <slug> | unowned` (TM1 §8 — the "My team" filter), and
 *  - the objects this caller may not see (TM3), excluded in SQL so a page is never
 *    shorter than it claims and a cursor never skips past a hidden row's neighbours.
 */
export async function listScope(
  req: FastifyRequest,
  type: OwnableType,
  idColumn: AnyColumn,
): Promise<SQL[]> {
  const out: SQL[] = []
  const team = (req.query as Record<string, unknown> | undefined)?.team
  const filter = typeof team === 'string' && team.length > 0 && team.length <= 60 ? team : undefined
  const owned = await ownerFilter(req.workspaceId!, req.auth!.userId, type, filter)
  if (owned?.include) out.push(owned.include.length ? inArray(idColumn, owned.include) : sql`false`)
  if (owned?.exclude?.length) out.push(notInArray(idColumn, owned.exclude))
  if (isResourceType(type)) {
    const hidden = hiddenObjectIds(await loadRequestAccess(req), type)
    if (hidden.length) out.push(notInArray(idColumn, hidden))
  }
  return out
}
