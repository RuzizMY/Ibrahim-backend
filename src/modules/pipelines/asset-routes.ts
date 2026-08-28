import type { FastifyInstance } from 'fastify'
import { contentTypeFor, openStaticAsset, resolveStaticAsset } from './staticassets.js'

/**
 * PLAN_11 R6 §30 — the public asset door, mounted at the root (no `/api/v1`, no
 * session). These are files a browser downloads from a public web page; the
 * capability is the path, exactly as it is on the origin the page came from.
 *
 * It answers from the newest RETAINED bundle holding the path, so a tab still
 * running the previous release keeps getting its own hashed chunks instead of a
 * 404 (which is the entire point — see `staticassets.ts`).
 *
 * Assets are content-hashed by every bundler that produces them, so the response
 * is `immutable`; a stale hit says so in a header rather than in the body, since
 * the bytes must be identical either way.
 */

export async function staticAssetRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/assets/:projectId/*',
    {
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const { projectId } = req.params as { projectId: string }
      const path = (req.params as Record<string, string>)['*'] ?? ''
      if (!/^[0-9a-f-]{36}$/i.test(projectId)) return reply.status(404).type('text/plain').send('not found')

      const asset = await resolveStaticAsset(projectId, path)
      if (!asset) {
        // short negative caching: a miss is usually a bundle that aged out, and
        // that answer does not change for as long as the page keeps asking
        return reply.status(404).header('cache-control', 'public, max-age=60').type('text/plain').send('not found')
      }

      const stream = await openStaticAsset(asset.key).catch(() => null)
      if (!stream) return reply.status(404).type('text/plain').send('not found')

      return reply
        .header('content-type', asset.contentType || contentTypeFor(path))
        .header('content-length', String(asset.sizeBytes))
        .header('cache-control', 'public, max-age=31536000, immutable')
        // a page served from the app's own domain fetches these cross-origin;
        // no credential is involved, so a wildcard grants nothing
        .header('access-control-allow-origin', '*')
        .header('x-ibrahim-release-run', asset.runId)
        .header('x-ibrahim-asset-stale', asset.stale ? 'true' : 'false')
        .send(stream)
    },
  )
}
