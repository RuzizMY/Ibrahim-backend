import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { getOverview } from './service.js'

/** §19 GET /overview — backs the home page; poll-friendly (max-age matches the Redis TTL). */
export async function overviewRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:overview')]

  app.get('/overview', { preHandler: read }, async (req, reply) => {
    reply.header('cache-control', 'private, max-age=15')
    return getOverview(app.redis, req.workspaceId!)
  })
}
