import type { FastifyInstance, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { config, telemetryIngestUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { rumAppSettings, rumKeys } from '../../db/schema/rum.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { rumStore, rumStoreAvailable } from '../../telemetry-store/index.js'
import { loadApplication } from '../applications/service.js'
import { readRumUsage } from './guards.js'
import { rumReadRoutes } from './read-routes.js'
import { rumTrafficRoutes } from './traffic-routes.js'
import { canViewReplay, rumReplayReadRoutes } from './replay-read-routes.js'
import { eraseReplays } from './replay-store.js'
import { s3Configured } from '../../lib/storage.js'
import { invalidateRumKeys, newRumKey, normalizeOrigin } from './keys.js'
import { DEFAULT_QUERY_ALLOW_LIST } from './scrub.js'

/**
 * docs/ANALYTICS.md R0 — the management side of RUM: keys, per-app settings, usage beside
 * the quota, and erasure. Reads Viewer+, writes Editor+, erasure Admin+. Rides the
 * application module's `read:deployments` / `write:deployments` scopes, like every other
 * per-application route.
 *
 * What is deliberately NOT here: a write route for the quota columns (operators set them —
 * the O2 reasoning). Event reads (R2) are `read-routes.ts`, registered from here.
 */

const tags = ['rum']

const originsSchema = z.array(z.string().max(300)).min(1).max(20)

const createKeySchema = z.object({
  name: z.string().min(1).max(80).default('Browser'),
  origins: originsSchema,
})
const patchKeySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  origins: originsSchema.optional(),
})

const QUERY_KEY_RE = /^[A-Za-z0-9_.\-[\]]{1,64}\*?$/
const settingsSchema = z.object({
  /** null restores the default (`utm_*`) */
  queryAllowList: z.array(z.string().regex(QUERY_KEY_RE, 'a query key, optionally ending in *')).max(50).nullable(),
})

/**
 * R4 — the replay switch and its rates. Admin-only and audited: turning on a recording of
 * people's screens is the site owner's legal decision (§7.6), and every widening of it
 * (on, a higher rate, honouring data-rum-unmask, more roles allowed to watch) is an act.
 */
const replaySettingsSchema = z
  .object({
    enabled: z.boolean(),
    sampleRate: z.number().min(0).max(1),
    onErrorSampleRate: z.number().min(0).max(1),
    allowUnmask: z.boolean(),
    viewerRole: z.enum(['admin', 'editor']),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'nothing to change')

const eraseSchema = z
  .object({
    applicationId: z.string().uuid().optional(),
    userId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(64).optional(),
  })
  .refine((v) => Boolean(v.userId) !== Boolean(v.sessionId), 'exactly one of userId or sessionId')

const appParams = z.object({ id: z.string().uuid() })
const keyParams = z.object({ id: z.string().uuid(), keyId: z.string().uuid() })

/** Every entry normalised, or a 400 naming the one that is not an origin. */
function cleanOrigins(raw: string[]): string[] {
  const out = new Set<string>()
  for (const entry of raw) {
    const o = normalizeOrigin(entry)
    if (!o) {
      throw errors.badRequest('invalid_origin', `"${entry}" is not an origin — use https://host[:port] or https://*.host`, {
        origin: entry,
      })
    }
    out.add(o)
  }
  return [...out]
}

type KeyRow = typeof rumKeys.$inferSelect
const serializeKey = (row: KeyRow) => ({
  id: row.id,
  applicationId: row.applicationId,
  name: row.name,
  // a public value — it is in the customer's page source — so it is shown again
  key: row.key,
  origins: row.origins,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  revokedAt: row.revokedAt,
})

const limit = (column: number | null | undefined, fallback: number) =>
  column === null || column === undefined
    ? { value: fallback > 0 ? fallback : null, source: 'default' as const }
    : { value: column > 0 ? column : null, source: 'application' as const }

export async function rumRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  const read: preValidationHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preValidationHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]
  const admin: preValidationHookHandler[] = [app.requireRole('admin'), app.requireScope('write:deployments')]

  await rumReadRoutes(base, read)
  await rumReplayReadRoutes(base, read)
  // R5 — the Traffic tab's breakdowns, read from RUM instead of analytics_events
  await rumTrafficRoutes(base, read)

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceId: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType: 'rum',
      resourceId,
      metadata,
      ip: req.ip,
    })

  async function loadKey(workspaceId: string, appId: string, keyId: string): Promise<KeyRow> {
    const [row] = await db
      .select()
      .from(rumKeys)
      .where(and(eq(rumKeys.id, keyId), eq(rumKeys.applicationId, appId), eq(rumKeys.workspaceId, workspaceId)))
      .limit(1)
    if (!row) throw errors.notFound('rum_key', keyId)
    return row
  }

  /** Install page: keys, settings, the resolved limits and the last 7 days beside them. */
  app.get('/applications/:id/rum', { preValidation: read, schema: { tags, params: appParams } }, async (req) => {
    const application = await loadApplication(req.workspaceId!, req.params.id)
    const [keys, [settings], usage] = await Promise.all([
      db
        .select()
        .from(rumKeys)
        .where(and(eq(rumKeys.applicationId, application.id), eq(rumKeys.workspaceId, req.workspaceId!)))
        .orderBy(desc(rumKeys.createdAt)),
      db.select().from(rumAppSettings).where(eq(rumAppSettings.applicationId, application.id)).limit(1),
      readRumUsage(application.id, 7).catch(() => []),
    ])
    return {
      applicationId: application.id,
      storeAvailable: rumStoreAvailable(),
      // where the SDK posts — the ingest host, which in a split deployment is not the API's
      ingestEndpoint: `${telemetryIngestUrl()}/rum/v1/events`,
      keys: keys.map(serializeKey),
      settings: {
        queryAllowList: settings?.queryAllowList ?? null,
        defaultQueryAllowList: [...DEFAULT_QUERY_ALLOW_LIST],
      },
      limits: {
        eventsPerDay: limit(settings?.eventsPerDay, config.RUM_DEFAULT_EVENTS_PER_DAY),
        eventsPerSecond: limit(settings?.eventsPerSecond, config.RUM_DEFAULT_EVENTS_PER_SECOND),
        enforced: config.TELEMETRY_ENFORCE_LIMITS,
      },
      retention: config.TELEMETRY_RETENTION_RUM || null,
      usage,
      // R4 — session replay: off unless an admin turned it on
      replay: {
        enabled: settings?.replayEnabled ?? false,
        sampleRate: settings?.replaySampleRate ?? 0,
        onErrorSampleRate: settings?.replayOnErrorSampleRate ?? 0.1,
        allowUnmask: settings?.replayAllowUnmask ?? false,
        viewerRole: settings?.replayViewerRole === 'editor' ? 'editor' : 'admin',
        storageAvailable: s3Configured(),
        canView: await canViewReplay(req, application.id),
        retentionDays: config.RUM_REPLAY_RETENTION_DAYS,
        limits: {
          sessionsPerDay: limit(settings?.replaySessionsPerDay, config.RUM_DEFAULT_REPLAY_SESSIONS_PER_DAY),
          bytesPerDay: limit(settings?.replayBytesPerDay, config.RUM_DEFAULT_REPLAY_BYTES_PER_DAY),
          sessionMaxBytes: config.RUM_REPLAY_SESSION_MAX_BYTES,
          sessionMaxMs: config.RUM_REPLAY_SESSION_MAX_MS,
        },
      },
    }
  })

  app.post(
    '/applications/:id/rum/keys',
    { preValidation: write, schema: { tags, params: appParams, body: createKeySchema } },
    async (req, reply) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      const [row] = await db
        .insert(rumKeys)
        .values({
          workspaceId: req.workspaceId!,
          applicationId: application.id,
          name: req.body.name,
          key: newRumKey(),
          origins: cleanOrigins(req.body.origins),
          createdBy: req.auth?.userId ?? null,
        })
        .returning()
      await audit(req, 'rum.key_create', row!.id, { applicationId: application.id, origins: row!.origins })
      return reply.status(201).send(serializeKey(row!))
    },
  )

  app.patch(
    '/applications/:id/rum/keys/:keyId',
    { preValidation: write, schema: { tags, params: keyParams, body: patchKeySchema } },
    async (req) => {
      const key = await loadKey(req.workspaceId!, req.params.id, req.params.keyId)
      if (key.revokedAt) throw errors.conflict('rum_key_revoked', 'A revoked key cannot be edited — create a new one')
      const patch: Partial<typeof rumKeys.$inferInsert> = {}
      if (req.body.name !== undefined) patch.name = req.body.name
      if (req.body.origins !== undefined) patch.origins = cleanOrigins(req.body.origins)
      if (!Object.keys(patch).length) return serializeKey(key)
      const [row] = await db.update(rumKeys).set(patch).where(eq(rumKeys.id, key.id)).returning()
      invalidateRumKeys()
      await audit(req, 'rum.key_update', key.id, { before: { origins: key.origins }, after: { origins: row!.origins } })
      return serializeKey(row!)
    },
  )

  /** Revoke. Rotation = create a new key, ship the snippet, then revoke the old one. */
  app.delete(
    '/applications/:id/rum/keys/:keyId',
    { preValidation: write, schema: { tags, params: keyParams } },
    async (req) => {
      const key = await loadKey(req.workspaceId!, req.params.id, req.params.keyId)
      if (key.revokedAt) return serializeKey(key)
      const [row] = await db
        .update(rumKeys)
        .set({ revokedAt: new Date().toISOString() })
        .where(and(eq(rumKeys.id, key.id), isNull(rumKeys.revokedAt)))
        .returning()
      invalidateRumKeys()
      await audit(req, 'rum.key_revoke', key.id, { applicationId: key.applicationId })
      return serializeKey(row ?? key)
    },
  )

  app.patch(
    '/applications/:id/rum/settings',
    { preValidation: write, schema: { tags, params: appParams, body: settingsSchema } },
    async (req) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      const queryAllowList = req.body.queryAllowList ? [...new Set(req.body.queryAllowList)] : null
      // insert-or-update on the app; never touches the operator-owned limit columns
      await db
        .insert(rumAppSettings)
        .values({ workspaceId: req.workspaceId!, applicationId: application.id, queryAllowList })
        .onConflictDoUpdate({ target: rumAppSettings.applicationId, set: { queryAllowList, updatedAt: new Date().toISOString() } })
      invalidateRumKeys()
      await audit(req, 'rum.settings_update', application.id, { queryAllowList })
      return { queryAllowList, defaultQueryAllowList: [...DEFAULT_QUERY_ALLOW_LIST] }
    },
  )

  app.patch(
    '/applications/:id/rum/replay',
    { preValidation: admin, schema: { tags, params: appParams, body: replaySettingsSchema } },
    async (req) => {
      const application = await loadApplication(req.workspaceId!, req.params.id)
      const b = req.body
      if (b.enabled && !s3Configured()) {
        throw errors.badRequest('replay_storage_unavailable', 'Session replay needs object storage (S3_*) configured on the platform')
      }
      const patch: Partial<typeof rumAppSettings.$inferInsert> = {}
      if (b.enabled !== undefined) patch.replayEnabled = b.enabled
      if (b.sampleRate !== undefined) patch.replaySampleRate = b.sampleRate
      if (b.onErrorSampleRate !== undefined) patch.replayOnErrorSampleRate = b.onErrorSampleRate
      if (b.allowUnmask !== undefined) patch.replayAllowUnmask = b.allowUnmask
      if (b.viewerRole !== undefined) patch.replayViewerRole = b.viewerRole
      const [before] = await db.select().from(rumAppSettings).where(eq(rumAppSettings.applicationId, application.id)).limit(1)
      const [row] = await db
        .insert(rumAppSettings)
        .values({ workspaceId: req.workspaceId!, applicationId: application.id, ...patch })
        .onConflictDoUpdate({ target: rumAppSettings.applicationId, set: { ...patch, updatedAt: new Date().toISOString() } })
        .returning()
      invalidateRumKeys()
      await audit(req, 'rum.replay_settings_update', application.id, {
        before: before
          ? {
              enabled: before.replayEnabled,
              sampleRate: before.replaySampleRate,
              onErrorSampleRate: before.replayOnErrorSampleRate,
              allowUnmask: before.replayAllowUnmask,
              viewerRole: before.replayViewerRole,
            }
          : null,
        after: b,
      })
      return {
        enabled: row!.replayEnabled,
        sampleRate: row!.replaySampleRate,
        onErrorSampleRate: row!.replayOnErrorSampleRate,
        allowUnmask: row!.replayAllowUnmask,
        viewerRole: row!.replayViewerRole === 'editor' ? 'editor' : 'admin',
      }
    },
  )

  /**
   * §7.8 erasure of one subject (a user id or a session id), across every backing index of
   * `ibrahim-rum`, in this workspace, optionally narrowed to one application. Audited. The
   * answer states what it cannot reach: snapshots expire by their SLM policy, not here.
   */
  app.delete('/rum/subjects', { preValidation: admin, schema: { tags, body: eraseSchema } }, async (req) => {
    const { applicationId, userId, sessionId } = req.body
    if (applicationId) await loadApplication(req.workspaceId!, applicationId)
    if (!rumStoreAvailable()) {
      throw errors.badRequest('rum_store_unavailable', 'Real-user monitoring needs the platform Elasticsearch')
    }
    // recordings first: their `replay_segment` events are how the objects are found
    const replays = await eraseReplays({ workspaceId: req.workspaceId!, appId: applicationId, userId, sessionId })
    const result = await rumStore.erase({ workspaceId: req.workspaceId!, appId: applicationId, userId, sessionId })
    await audit(req, 'rum.erase', applicationId ?? req.workspaceId!, {
      subject: userId ? 'user' : 'session',
      applicationId: applicationId ?? null,
      deleted: result.deleted,
      failures: result.failures,
      replayObjects: replays.objects,
    })
    return {
      deleted: result.deleted,
      failures: result.failures,
      // the subject's id is deliberately not echoed into the audit metadata above
      snapshots: config.ES_SLM_SCHEDULE
        ? `Copies in snapshots are not edited; they expire with the backup policy (${config.ES_SLM_EXPIRE_AFTER || 'its retention'}).`
        : 'No snapshot backup is configured, so no other copy exists.',
      replay: { sessions: replays.sessions, objectsDeleted: replays.objects },
    }
  })
}
