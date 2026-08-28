import type { FastifyInstance } from 'fastify'

declare module 'fastify' {
  interface FastifyRequest {
    workspaceId: string | null
  }
}

/**
 * Attaches X-Workspace-Id (§3.1) as req.workspaceId.
 * Membership validation is layered on by the auth/RBAC plugin (plan 01).
 */
export function registerWorkspaceScope(app: FastifyInstance): void {
  app.decorateRequest('workspaceId', null)
  app.addHook('onRequest', async (req) => {
    const header = req.headers['x-workspace-id']
    req.workspaceId = typeof header === 'string' && header.length > 0 ? header : null
  })
}
