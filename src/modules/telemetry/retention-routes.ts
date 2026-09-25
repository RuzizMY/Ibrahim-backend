import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import type { estypes } from '@elastic/elasticsearch'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { telemetrySampling } from '../../db/schema/workspace-limits.js'
import { esClient } from '../../events/index.js'
import {
  configuredLogTiers,
  ilmDeleteAfter,
  MIN_LIFECYCLE_VERSION,
  RETENTION_STREAMS,
  retentionForStream,
  supportsLifecycle,
} from '../../events/retention.js'
import { writeAudit } from '../../lib/audit.js'
import { telemetryLimits } from './guards.js'
import { invalidateTraceSampling } from './sampling.js'
import { putTelemetrySamplingSchema } from './schemas.js'
import { logStreamFor, logTierStream } from './store.js'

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

interface AppliedLifecycle {
  /** the stream exists in the cluster */
  exists: boolean
  /** data stream lifecycle manages it */
  managed: boolean
  /** retention as ES reports it; null = managed but kept forever, or not managed */
  retention: string | null
  /** the ILM policy managing it, on a cluster below 8.14 */
  policy?: string | null
}

const MISSING: AppliedLifecycle = { exists: false, managed: false, retention: null }

async function readLifecycles(): Promise<Map<string, AppliedLifecycle>> {
  const res = (await esClient.indices.getDataLifecycle({ name: 'ibrahim-*' }, { ignore: [404] })) as
    | estypes.IndicesGetDataLifecycleResponse
    | Record<string, unknown>
  const out = new Map<string, AppliedLifecycle>()
  for (const ds of (res as estypes.IndicesGetDataLifecycleResponse).data_streams ?? []) {
    const lifecycle = ds.lifecycle
    out.set(ds.name, {
      exists: true,
      managed: !!lifecycle && lifecycle.enabled !== false,
      retention: lifecycle?.data_retention !== undefined ? String(lifecycle.data_retention) : null,
    })
  }
  return out
}

/**
 * Below 8.14: which ILM policy each stream's template names, and what that policy deletes.
 * `_data_stream` reports the policy the stream's template sets, which is the one every
 * backing index created from here on gets.
 */
async function readIlmLifecycles(): Promise<Map<string, AppliedLifecycle>> {
  const res = (await esClient.indices.getDataStream({ name: 'ibrahim-*' }, { ignore: [404] })) as
    | estypes.IndicesGetDataStreamResponse
    | Record<string, unknown>
  const streams = (res as estypes.IndicesGetDataStreamResponse).data_streams ?? []
  const names = [...new Set(streams.map((ds) => ds.ilm_policy).filter((p): p is string => !!p))]
  const policies = names.length
    ? ((await esClient.ilm.getLifecycle({ name: names.join(',') }, { ignore: [404] })) as estypes.IlmGetLifecycleResponse)
    : {}
  const out = new Map<string, AppliedLifecycle>()
  for (const ds of streams) {
    const policy = ds.ilm_policy ?? null
    out.set(ds.name, {
      exists: true,
      managed: !!policy && !!policies[policy],
      retention: policy ? ilmDeleteAfter(policies[policy]?.policy) : null,
      policy,
    })
  }
  return out
}

export function registerTelemetryRetentionRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  app.get('/telemetry/retention', { preHandler: guards.read }, async (req) => {
    const workspaceId = req.workspaceId!
    const limits = await telemetryLimits(workspaceId, { fresh: true })
    const placement = logStreamFor(limits.logRetentionTier)

    let reachable = true
    let version: string | null = null
    let supported = false
    let applied = new Map<string, AppliedLifecycle>()
    try {
      const info = await esClient.info()
      version = info.version?.number ?? null
      supported = supportsLifecycle(version, info.version?.build_flavor)
      // an old cluster has no lifecycle API to read; retention there is ILM's
      applied = supported ? await readLifecycles() : await readIlmLifecycles()
    } catch {
      reachable = false
    }

    const tiers = configuredLogTiers()
    return {
      reachable,
      esVersion: version,
      supported,
      minVersion: MIN_LIFECYCLE_VERSION,
      /** what enforces retention on this cluster: data stream lifecycle, or ILM below 8.14 */
      mechanism: !reachable ? null : supported ? ('dsl' as const) : ('ilm' as const),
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
}
