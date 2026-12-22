import type { FastifyInstance, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { rumStoreAvailable, rumTraffic } from '../../telemetry-store/index.js'
import { loadApplication } from '../applications/service.js'
import { checkTimeRange, runGuardedQuery } from '../telemetry/query-guard.js'

/**
 * docs/ANALYTICS.md R5 — the Traffic tab's questions (sessions, page views, bounce, top pages,
 * referrers, devices, countries) answered from real-user monitoring, replacing the Postgres
 * `analytics_events` counter the beacon used to fill.
 *
 * A session, not a visitor: RUM stores no cross-visit id (§5.1), so "unique visitors" is not
 * a number this can give. Through the O7 query guard like every RUM read: range required,
 * ≤ 30 days.
 */

const params = z.object({ id: z.string().uuid() })
const query = z.object({
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  env: z.string().max(64).optional(),
  version: z.string().max(128).optional(),
})

export async function rumTrafficRoutes(base: FastifyInstance, read: preValidationHookHandler[]): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()

  app.get(
    '/applications/:id/rum/traffic',
    { preValidation: read, schema: { tags: ['rum'], params, querystring: query } },
    async (req, reply) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      if (!rumStoreAvailable()) throw errors.badRequest('rum_store_unavailable', 'Real-user monitoring needs the platform Elasticsearch')
      const range = { from: req.query.from, to: req.query.to }
      const bounds = checkTimeRange('rum', range, 'required')!
      return runGuardedQuery(
        { redis: app.redis, workspaceId: req.workspaceId!, signal: 'rum', op: 'traffic', range, rule: 'required', reply },
        () =>
          rumTraffic({
            workspaceId: req.workspaceId!,
            appId: application.id,
            fromMs: bounds.fromMs,
            toMs: bounds.toMs,
            ...(req.query.env ? { env: req.query.env } : {}),
            ...(req.query.version ? { version: req.query.version } : {}),
          }),
      )
    },
  )
}
