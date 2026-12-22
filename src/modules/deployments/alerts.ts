import { and, count, eq, inArray, lt, sql, type SQL } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { deployments } from '../../db/schema/deployments.js'
import { applications } from '../../db/schema/applications.js'
import { parseDuration, type DeployAlertQuery } from '../alerts/schemas.js'

/**
 * Application deployments as an alert condition — one more own-store kind, the
 * way `loadtest` and `ci` were added: no second engine, no table, no data
 * source. The notification fan-out, escalation, silencing and incidents are all
 * already attached to `fireAlert`; this only answers "how many".
 */

const FAILED = ['failed', 'unhealthy'] as const
const RUNNING = ['pending', 'in_progress'] as const

export async function evaluateDeployCheck(workspaceId: string, query: DeployAlertQuery): Promise<number> {
  const conds: SQL[] = [eq(deployments.workspaceId, workspaceId)]

  if (query.appId) {
    const [app] = await db
      .select({ serviceId: applications.serviceId })
      .from(applications)
      .where(and(eq(applications.id, query.appId), eq(applications.workspaceId, workspaceId)))
      .limit(1)
    // a deleted app is an eval error ("no answer"); one that never deployed has nothing to count
    if (!app) throw new Error('this application no longer exists')
    if (!app.serviceId) return 0
    conds.push(eq(deployments.serviceId, app.serviceId))
  }
  if (query.environment) conds.push(eq(deployments.environment, query.environment))

  if (query.check === 'stuck') {
    const before = new Date(Date.now() - query.stuckMinutes * 60_000).toISOString()
    conds.push(inArray(deployments.status, [...RUNNING]))
    conds.push(lt(sql`coalesce(${deployments.startedAt}, ${deployments.createdAt})`, before))
  } else {
    const since = new Date(Date.now() - parseDuration(query.window)).toISOString()
    conds.push(inArray(deployments.status, query.check === 'failed' ? [...FAILED] : ['rolled_back']))
    // when it ENDED: a deploy that started two hours ago and failed a minute ago is news now
    conds.push(sql`coalesce(${deployments.finishedAt}, ${deployments.createdAt}) >= ${since}`)
  }

  const [row] = await db
    .select({ n: count() })
    .from(deployments)
    .where(and(...conds))
  return Number(row?.n ?? 0)
}
