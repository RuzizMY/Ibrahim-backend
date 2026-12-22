import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { telemetrySampling } from '../../db/schema/workspace-limits.js'
import { MISSING, readRetentionState } from '../../telemetry-store/index.js'
import {
  configuredLogTiers,
  ilmDeleteAfter,
  MIN_LIFECYCLE_VERSION,
  platformIlmTiers,
  platformTieringEnabled,
  RETENTION_STREAMS,
  retentionForStream,
  SLM_POLICY_ID,
  supportsLifecycle,
} from '../../events/retention.js'
import { config } from '../../config.js'
import { writeAudit } from '../../lib/audit.js'
import { telemetryLimits } from './guards.js'
import { invalidateTraceSampling } from './sampling.js'
import { putTelemetrySamplingSchema } from './schemas.js'
import { logStreamFor, logTierStream } from './store.js'
import { storeStatus } from '../../telemetry-store/clickhouse/routing.js'
import { pingClickHouse } from '../../lib/clickhouse.js'
import { platformEsInUse } from '../../telemetry-store/modes.js'

/**
 * DATADOG_IMPLT_2 O3 — what the settings page reads about retention and sampling.
 *
 * Retention is read-only here, for the reason limits are: the deployment's operator pays
 * for the storage, so the durations are env and the tier is a `workspace_limits` row.
 * The page shows BOTH what is configured and what Elasticsearch actually applied, because
 * a config that never reached a stream (an old cluster, a boot that could not reach ES)
 * would otherwise read as a promise that data expires.
 *
 * Direct-OTLP sampling is the workspace's own choice about its own data, so its admins
 * write it — the drop-rules precedent.
 */

export function registerTelemetryRetentionRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  app.get('/telemetry/retention', { preHandler: guards.read }, async (req) => {
    const workspaceId = req.workspaceId!
    const limits = await telemetryLimits(workspaceId, { fresh: true })
    const placement = logStreamFor(limits.logRetentionTier)

    // configured warm/cold tiers move the event store onto ILM even where DSL exists
    const tiering = platformTieringEnabled()
    // TELEMETRY_STORE=clickhouse: retention is the ClickHouse tables' TTL (§8.1), and the platform
    // ES is not dialled at all — `esInUse: false` tells the page to stop asking about it
    const esInUse = platformEsInUse()
    const { reachable, version, supported, applied, backup } = esInUse
      ? await readRetentionState()
      : { reachable: false, version: null, supported: false, applied: new Map<string, never>(), backup: null }
    const storageTiers = platformIlmTiers()

    const tiers = configuredLogTiers()
    return {
      esInUse,
      reachable,
      esVersion: version,
      supported,
      minVersion: MIN_LIFECYCLE_VERSION,
      /** what enforces retention on this cluster: data stream lifecycle, or ILM below 8.14 */
      mechanism: !reachable ? null : supported && !tiering ? ('dsl' as const) : ('ilm' as const),
      /** warm/cold ILM phases as configured (the cold phase needs an Enterprise licence) */
      storage: {
        enabled: tiering,
        warmAfter: storageTiers.warmAfter ?? null,
        coldAfter: storageTiers.snapshotRepo ? (storageTiers.coldAfter ?? null) : null,
        snapshotRepo: storageTiers.snapshotRepo ?? null,
      },
      /** the SLM backup into object storage; null = unreachable or no snapshot API */
      backup,
      signals: RETENTION_STREAMS.map(({ stream, signal }) => ({
        signal,
        stream,
        // '' in env is keep-forever; null says the same on the wire
        configured: retentionForStream(stream) || null,
        applied: applied.get(stream) ?? MISSING,
      })),
      tiers: tiers.map((tier) => ({ tier, stream: logTierStream(tier), applied: applied.get(logTierStream(tier)) ?? MISSING })),
      logs: {
        tier: placement.tier,
        tierUnknown: placement.tierUnknown,
        stream: placement.stream,
        configured: placement.stream === logTierStream(placement.tier ?? '') ? placement.tier : retentionForStream('ibrahim-logs') || null,
      },
    }
  })

  const readSampling = async (workspaceId: string) => {
    const [row] = await db.select().from(telemetrySampling).where(eq(telemetrySampling.workspaceId, workspaceId)).limit(1)
    return {
      traces: {
        /** null = no policy, every direct-OTLP span is kept */
        percent: row?.tracePercent ?? null,
        updatedAt: row?.updatedAt ?? null,
      },
    }
  }

  app.get('/telemetry/sampling', { preHandler: guards.read }, async (req) => readSampling(req.workspaceId!))

  app.put('/telemetry/sampling', { preHandler: guards.admin }, async (req) => {
    const { tracePercent } = putTelemetrySamplingSchema.parse(req.body)
    const workspaceId = req.workspaceId!
    const before = await readSampling(workspaceId)

    if (tracePercent === null) {
      await db.delete(telemetrySampling).where(eq(telemetrySampling.workspaceId, workspaceId))
    } else {
      await db
        .insert(telemetrySampling)
        .values({ workspaceId, tracePercent, updatedBy: req.auth!.userId })
        .onConflictDoUpdate({
          target: telemetrySampling.workspaceId,
          set: { tracePercent, updatedBy: req.auth!.userId, updatedAt: new Date().toISOString() },
        })
    }
    // this process from the next batch; other ingest processes within TELEMETRY_LIMITS_CACHE_MS
    invalidateTraceSampling(workspaceId)

    await writeAudit({
      workspaceId,
      actorId: req.auth!.userId,
      action: 'telemetry.sampling.update',
      resourceType: 'workspace',
      resourceId: workspaceId,
      metadata: { from: before.traces.percent, to: tracePercent },
      ip: req.ip,
    })
    return readSampling(workspaceId)
  })

  /**
   * docs/CLICKHOUSE.md §2.2 / §9 — which store holds each signal: the live write/read pair, and
   * since when ClickHouse has been collecting it. Deployment configuration, the same for every
   * workspace; read-only, like the retention it sits beside.
   */
  app.get('/telemetry/store', { preHandler: guards.read }, async () => {
    const [signals, clickhouse] = await Promise.all([storeStatus(app.redis), pingClickHouse()])
    return { signals, clickhouse: { configured: clickhouse !== null, reachable: clickhouse === true } }
  })
}
