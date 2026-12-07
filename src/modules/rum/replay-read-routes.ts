import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { rumAppSettings } from '../../db/schema/rum.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { getObjectStream, s3Configured } from '../../lib/storage.js'
import { ROLE_ORDER } from '../../plugins/auth.js'
import { rumReplaySegments, rumStoreAvailable } from '../../telemetry-store/index.js'
import { loadApplication } from '../applications/service.js'
import { replayObjectKey } from './replay-store.js'

/**
 * docs/ANALYTICS.md R4 — watching a recording.
 *
 *   GET /applications/:id/rum/sessions/:sessionId/replay          → the manifest (+ a view grant)
 *   GET /applications/:id/rum/sessions/:sessionId/replay/:seq?view=… → one segment's bytes
 *
 * §7.6 "separate permission, every view audited":
 *   - a person needs the workspace role the app's `replay_viewer_role` names (admin by
 *     default, or editor) — reading the rest of RUM needs only viewer;
 *   - a token needs `view:replay`, which `read:*` does NOT include;
 *   - opening the manifest IS the view, and writes `rum.replay_view` to the audit log. It
 *     hands back a short-lived grant bound to that person + session, and a segment is only
 *     served against it — so there is no path to the bytes that skips the audit row.
 *
 * Segments are streamed through the API rather than handed out as presigned URLs: the
 * bucket is often an internal MinIO the browser cannot reach and has no CORS for the UI's
 * origin, and the player cannot fetch anything itself (its CSP forbids it). The object key is
 * derived from the segment's `replay_segment` event — never from the request.
 */

const tags = ['rum']
const sessionParams = z.object({ id: z.string().uuid(), sessionId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/) })
const segmentParams = sessionParams.extend({ seq: z.coerce.number().int().min(0).max(9_999) })
const GRANT_TTL_SECONDS = 15 * 60

export type ReplayViewerRole = 'admin' | 'editor'

async function viewerRoleFor(appId: string): Promise<ReplayViewerRole> {
  const [row] = await db
    .select({ role: rumAppSettings.replayViewerRole })
    .from(rumAppSettings)
    .where(eq(rumAppSettings.applicationId, appId))
    .limit(1)
  return row?.role === 'editor' ? 'editor' : 'admin'
}

/** May this request watch recordings of this app? Throws a 403 that says what is missing. */
export async function assertReplayViewer(req: FastifyRequest, appId: string): Promise<void> {
  const need = await viewerRoleFor(appId)
  if (req.auth?.kind === 'token') {
    const scopes = req.auth.scopes ?? []
    if (!scopes.includes('view:replay') && !scopes.includes('view:*')) {
      throw new AppError('replay_forbidden', 'Watching a session replay needs a token with the view:replay scope', 403)
    }
  }
  const role = req.memberRole
  if (!role || ROLE_ORDER[role] < ROLE_ORDER[need]) {
    throw new AppError('replay_forbidden', `Watching session replays of this application needs the ${need} role`, 403, { need })
  }
}

export async function rumReplayReadRoutes(base: FastifyInstance, read: preValidationHookHandler[]): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  const grantKey = (grant: string) => `rum:replay:view:${grant}`

  const ready = () => {
    if (!s3Configured() || !rumStoreAvailable()) {
      throw new AppError('replay_storage_unavailable', 'Session replay needs object storage and the platform Elasticsearch', 503)
    }
  }
  const sinceMs = () => Date.now() - (config.RUM_REPLAY_RETENTION_DAYS + 1) * 86_400_000

  app.get(
    '/applications/:id/rum/sessions/:sessionId/replay',
    { preValidation: read, schema: { tags, params: sessionParams } },
    async (req) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      await assertReplayViewer(req, application.id)
      ready()
      const segments = await rumReplaySegments({
        workspaceId: req.workspaceId!,
        appId: application.id,
        sessionIds: [req.params.sessionId],
        sinceMs: sinceMs(),
      })
      if (!segments.length) throw errors.notFound('rum_replay', req.params.sessionId)

      const grant = randomBytes(18).toString('base64url')
      await app.redis.set(
        grantKey(grant),
        JSON.stringify({ userId: req.auth?.userId ?? null, workspaceId: req.workspaceId, appId: application.id, sessionId: req.params.sessionId }),
        'EX',
        GRANT_TTL_SECONDS,
      )
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth?.userId ?? null,
        action: 'rum.replay_view',
        resourceType: 'rum',
        resourceId: application.id,
        metadata: { sessionId: req.params.sessionId, segments: segments.length },
        ip: req.ip,
      })

      // a segment the browser never delivered is a GAP the player marks, never spliced over
      const seqs = new Set(segments.map((s) => s.seq))
      const last = Math.max(...seqs)
      const gaps: number[] = []
      for (let i = 0; i <= last && gaps.length < 200; i++) if (!seqs.has(i)) gaps.push(i)
      const stopped = segments.find((s) => s.stopped)?.stopped ?? null
      return {
        sessionId: req.params.sessionId,
        grant,
        grantExpiresInSeconds: GRANT_TTL_SECONDS,
        segments: segments.map((s) => ({ seq: s.seq, bytes: s.bytes, enc: s.enc, at: s.at, final: s.final })),
        gaps,
        stopped,
        totalBytes: segments.reduce((n, s) => n + s.bytes, 0),
      }
    },
  )

  app.get(
    '/applications/:id/rum/sessions/:sessionId/replay/:seq',
    {
      preValidation: read,
      schema: { tags, params: segmentParams, querystring: z.object({ view: z.string().min(10).max(64) }) },
    },
    async (req, reply) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      // the role / scope again — a grant does not outlive a demotion
      await assertReplayViewer(req, application.id)
      ready()
      const raw = await app.redis.get(grantKey(req.query.view))
      const grant = raw ? (JSON.parse(raw) as { userId: string | null; workspaceId: string; appId: string; sessionId: string }) : null
      if (
        !grant ||
        grant.workspaceId !== req.workspaceId ||
        grant.appId !== application.id ||
        grant.sessionId !== req.params.sessionId ||
        grant.userId !== (req.auth?.userId ?? null)
      ) {
        throw new AppError('replay_grant_invalid', 'Open the recording again — this view has expired', 403)
      }
      const segment = (
        await rumReplaySegments({ workspaceId: req.workspaceId!, appId: application.id, sessionIds: [req.params.sessionId], sinceMs: sinceMs() })
      ).find((s) => s.seq === req.params.seq)
      if (!segment) throw errors.notFound('rum_replay_segment', String(req.params.seq))
      const key = replayObjectKey({ workspaceId: req.workspaceId!, ...segment })
      let stream
      try {
        stream = await getObjectStream(key)
      } catch (err) {
        const name = (err as { name?: string }).name
        // expired by the lifecycle, or erased, while its event was still listed
        if (name === 'NoSuchKey' || name === 'NotFound') throw errors.notFound('rum_replay_segment', String(req.params.seq))
        throw err
      }
      return reply
        .header('content-type', 'application/octet-stream')
        .header('x-replay-encoding', segment.enc)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', 'attachment')
        .send(stream)
    },
  )
}

/** Used by the session list/detail: whether the caller could open a recording at all. */
export async function canViewReplay(req: FastifyRequest, appId: string): Promise<boolean> {
  try {
    await assertReplayViewer(req, appId)
    return true
  } catch {
    return false
  }
}

