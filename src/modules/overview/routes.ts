import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { getOverview } from './service.js'
import { hasModule } from '../teams/gate.js'

/** §19 GET /overview — backs the home page; poll-friendly (max-age matches the Redis TTL). */
export async function overviewRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:overview')]

  app.get('/overview', { preHandler: read }, async (req, reply) => {
    reply.header('cache-control', 'private, max-age=15')
    const out = await getOverview(app.redis, req.workspaceId!)
    // docs/TEAMS.md §6.2 — the cached overview is per workspace; what a reader may not open is dropped here
    return {
      ...out,
      recentAlerts: hasModule(req, 'alerts') ? out.recentAlerts : [],
      clusters: hasModule(req, 'data') ? out.clusters : [],
    }
  })
}
