import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { getTopologyGraph } from './service.js'

/** §10.3 derived topology graph — read-only, Viewer+. */

export async function topologyRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:dashboards')]

  app.get('/topology/graph', { preHandler: read }, async (req) => {
    return getTopologyGraph(app.redis, req.workspaceId!)
  })
}
