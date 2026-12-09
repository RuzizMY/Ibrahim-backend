import { AppsV1Api, CoreV1Api, Metrics } from '@kubernetes/client-node'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { deployments } from '../../db/schema/deployments.js'
import { infraNodes } from '../../db/schema/infra.js'
import { loadTestRuns } from '../../db/schema/loadtests.js'
import { k8sClusterHealth, k8sClusters } from '../../db/schema/k8s.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { telemetryServices } from '../../db/schema/telemetry.js'
import { vault } from '../../lib/vault.js'
import { telemetryWriter } from '../../telemetry-store/index.js'
import { kubeClientFor } from '../deployments/drivers.js'
import type { DeployEnvironment, TargetSecrets } from '../deployments/schemas.js'
import {
  DEFAULT_PROBE_MAPPING,
  EMPTY_DASHBOARD,
  RANGES,
  defaultTelemetryMapping,
  scrapeSchema,
  type RangeKey,
  type ScrapeConfig,
} from '../observe/schemas.js'
import { defaultDashboardForScrape } from '../observe/templates.js'
import { syncScrapeSchedule } from '../observe/scheduling.js'
import { getMetricSeriesMulti, uniqueServiceSlug, type SeriesPoint } from '../observe/service.js'
import { listDomains } from './domains.js'
import {
  appIdentityForService,
  detectedServiceForApp,
  signalsOf,
  telemetryServiceName,
} from './telemetry.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 A6 — application metrics (§21).
 *
 * **No new collector, one new sampler.** The two things that already collect are
 * reused as-is: the observe HTTP probe (requests, latency, errors — the shipped
 * scraper writes them) and the cluster's own metrics API. What did not exist was
 * anything turning a cluster's *current* CPU/memory/instances/restarts into a
 * series, so `sampleAppRuntime` reads those four gauges on the existing
 * applications queue tick and writes them through the SHIPPED metric write path
 * (`ibrahim-metrics`, same document shape as node metrics). No agent, no
 * exporter, no second store.
 *
 * Series are keyed on the ENVIRONMENT id, not the app id: production and staging
 * are different numbers, and the shipped `getMetricSeriesMulti` filters on one
 * `serviceId` term. Probe series stay keyed on the monitored service the shipped
 * scraper writes, so nothing about observe changes either.
 */

/** §21's seven series. `requests`/`errors` are probe checks when the source is a probe. */
export const APP_METRIC_KEYS = [
  'cpu',
  'memory',
  'instances',
  'restarts',
  'requests',
  'latency',
  'errors',
] as const
export type AppMetricKey = (typeof APP_METRIC_KEYS)[number]

/** Which of the seven come from the runtime sampler vs the observe probe. */
const RUNTIME_KEYS = ['cpu', 'memory', 'instances', 'restarts'] as const
const PROBE_KEYS = ['requests', 'latency', 'errors'] as const

export interface RuntimeSample {
  /** millicores across every pod of the app */
  cpu: number | null
  /** bytes across every pod of the app */
  memory: number | null
  instances: number | null
  restarts: number | null
}

/**
 * Why CPU and memory are empty, when they are. Instances and restarts come from
 * the Deployment and the pods; usage needs `metrics.k8s.io`, which is an add-on
 * (metrics-server) that a vanilla cluster does not ship. A blank chart that says
 * "nothing is measuring this" sends somebody looking at the app, when the fix is
 * one install on the cluster.
 */
export type UsageGapReason =
  | 'not_cluster' // the target is not Kubernetes — an ssh/agent host has no pod metrics
  | 'unreachable' // the cluster or the Deployment could not be read
  | 'metrics_server_missing' // metrics.k8s.io answered 404 / 503: metrics-server not installed or not ready
  | 'metrics_forbidden' // 403: the target's credential may not read metrics.k8s.io
  | 'no_samples' // metrics-server answered, but has no sample for these pods yet (~1 min after start)
  | 'metrics_error'

export interface UsageGap {
  reason: UsageGapReason
  message: string
}

const USAGE_GAP_MESSAGE: Record<UsageGapReason, string> = {
  not_cluster: 'CPU and memory are read from Kubernetes; this environment does not deploy to a cluster.',
  unreachable: 'The cluster could not be reached, so nothing was sampled.',
  metrics_server_missing:
    'The cluster has no metrics-server, so it does not report CPU or memory. Install it once and these charts fill in.',
  metrics_forbidden:
    "The cluster's credential is not allowed to read pod metrics (metrics.k8s.io). Grant get/list on pods.metrics.k8s.io.",
  no_samples: 'metrics-server has no sample for these pods yet — it reports about a minute after a pod starts.',
  metrics_error: 'The cluster refused the metrics request.',
}

const usageGap = (reason: UsageGapReason, detail?: string): UsageGap => ({
  reason,
  message: detail ? `${USAGE_GAP_MESSAGE[reason]} (${detail})` : USAGE_GAP_MESSAGE[reason],
})

/** ApiException carries `code`; anything else is a transport failure. */
function classifyMetricsError(err: unknown): UsageGap {
  const code = Number((err as { code?: unknown })?.code)
  if (code === 404 || code === 503) return usageGap('metrics_server_missing')
  if (code === 401 || code === 403) return usageGap('metrics_forbidden')
  // @kubernetes/client-node parses the body BEFORE it looks at the status, so the
  // API server's plain-text "404 page not found" (no metrics.k8s.io registered) or
  // "service unavailable" (APIService registered, metrics-server down) never
  // arrives as a 404/503 — it arrives as a 500 "invalid json response body". The
  // metrics API only ever answers JSON when it exists, so a non-JSON body means
  // it is missing or not ready.
  if (err instanceof Error && /invalid json response body/i.test(err.message)) {
    return usageGap('metrics_server_missing')
  }
  const message = err instanceof Error ? err.message.slice(0, 160) : undefined
  return usageGap('metrics_error', message)
}

// ---- the sampler ---------------------------------------------------------------------------

const kubeFor = async (ctx: AppDeployContext) =>
  kubeClientFor(ctx.target, (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets)

const labelSelector = (labels: Record<string, string>): string =>
  Object.entries(labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')

/** Parse a k8s CPU quantity (`250m`, `1`, `1500000n`) into millicores. */
export function cpuToMillicores(quantity: string): number {
  const match = /^(\d+(?:\.\d+)?)([munk]?)$/.exec(quantity.trim())
  if (!match) return 0
  const value = Number(match[1])
  switch (match[2]) {
    case 'n':
      return value / 1e6
    case 'u':
      return value / 1e3
    case 'm':
      return value
    default:
      return value * 1000
  }
}

/** Parse a k8s memory quantity (`512Mi`, `1Gi`, `1024`) into bytes. */
export function memoryToBytes(quantity: string): number {
  const match = /^(\d+(?:\.\d+)?)(Ei|Pi|Ti|Gi|Mi|Ki|E|P|T|G|M|K)?$/.exec(quantity.trim())
  if (!match) return 0
  const value = Number(match[1])
  const unit = match[2] ?? ''
  const binary: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 }
  const decimal: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 }
  return value * (binary[unit] ?? decimal[unit] ?? 1)
}

/**
 * One live read of what the app is running. Null when the target is not a
 * cluster (an ssh host runs one container and has no pod metrics to read) or
 * when the cluster is unreachable — a metrics page must never be the reason a
 * request fails.
 */
export async function sampleAppRuntime(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<RuntimeSample | null> {
  return (await sampleAppRuntimeDetailed(app, environment)).sample
}

/** The sample plus, when CPU/memory are empty, the reason — what the metrics page explains. */
export async function sampleAppRuntimeDetailed(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<{ sample: RuntimeSample | null; usageGap: UsageGap | null }> {
  let ctx: AppDeployContext
  try {
    ctx = await resolveAppTarget(app, environment)
  } catch {
    return { sample: null, usageGap: usageGap('unreachable') }
  }
  if (ctx.target.type !== 'kubernetes') return { sample: null, usageGap: usageGap('not_cluster') }

  try {
    const kc = await kubeFor(ctx)
    const deployment = await kc
      .makeApiClient(AppsV1Api)
      .readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
    const selector = deployment.spec?.selector?.matchLabels ?? {}
    if (Object.keys(selector).length === 0) return { sample: null, usageGap: usageGap('unreachable') }

    const pods = await kc
      .makeApiClient(CoreV1Api)
      .listNamespacedPod({ namespace: ctx.namespace, labelSelector: labelSelector(selector) })

    const restarts = pods.items.reduce(
      (sum, pod) => sum + (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0),
      0,
    )

    // metrics.k8s.io is optional: a cluster without metrics-server still reports
    // instances and restarts rather than nothing at all — and says why the rest is empty
    let cpu: number | null = null
    let memory: number | null = null
    let gap: UsageGap | null = null
    try {
      const podMetrics = await new Metrics(kc).getPodMetrics(ctx.namespace)
      const names = new Set(pods.items.map((p) => p.metadata?.name))
      let cpuTotal = 0
      let memTotal = 0
      let seen = 0
      for (const item of podMetrics.items) {
        if (!names.has(item.metadata?.name)) continue
        seen += 1
        for (const container of item.containers ?? []) {
          cpuTotal += cpuToMillicores(container.usage?.cpu ?? '0')
          memTotal += memoryToBytes(container.usage?.memory ?? '0')
        }
      }
      if (seen > 0) {
        cpu = Math.round(cpuTotal)
        memory = memTotal
      } else if (pods.items.length > 0) {
        gap = usageGap('no_samples')
      }
    } catch (err) {
      // never invent a zero — leave the two gauges null and name the cause
      gap = classifyMetricsError(err)
    }

    return {
      sample: {
        cpu,
        memory,
        instances: deployment.status?.readyReplicas ?? deployment.spec?.replicas ?? 0,
        restarts,
      },
      usageGap: gap,
    }
  } catch {
    return { sample: null, usageGap: usageGap('unreachable') }
  }
}

/**
 * Write a sample into the shared datastream, in the same document shape the node
 * agent writes. Best-effort: a metric point lost to an unreachable ES is a gap
 * in a chart, never a failed deploy.
 */
export async function writeRuntimeSample(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  sample: RuntimeSample,
): Promise<void> {
  const ts = new Date().toISOString()
  const docs = Object.entries(sample)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([metric, value]) => ({
      '@timestamp': ts,
      workspaceId: app.workspaceId,
      // the environment IS the series: production and staging are not one number
      serviceId: environment.id,
      metric,
      value,
      labels: { kind: 'app', appId: app.id, environment: environment.slot },
    }))
  if (docs.length === 0) return
  await telemetryWriter.write('metrics', docs).catch(() => undefined)
}

/**
 * One pass of the sampler over every environment of every non-archived app.
 * Runs on the existing applications queue, concurrency 1, so two ticks cannot
 * double-write the same second.
 */
export async function runAppMetricTick(): Promise<{ sampled: number }> {
  const rows = await db
    .select({ app: applications, environment: appEnvironments })
    .from(appEnvironments)
    .innerJoin(applications, eq(applications.id, appEnvironments.appId))
    .limit(500)

  let sampled = 0
  for (const { app, environment } of rows) {
    if (app.archivedAt || !app.serviceId) continue
    // §21 "for free": the probe service can only be created once the app has a
    // live hostname, which happens long after the deploy — so the tick is where
    // it gets noticed, not the deploy path
    await ensureMonitoredService(app, environment).catch(() => null)
    const sample = await sampleAppRuntime(app, environment)
    if (!sample) continue
    await writeRuntimeSample(app, environment, sample)
    sampled += 1
  }
  return { sampled }
}

// ---- the observe service behind an app (§21 "for free") --------------------------------------

/** Deterministic, so the link needs no column: one service per app+environment. */
export const monitoredSlugFor = (app: ApplicationRow, environment: AppEnvironmentRow): string =>
  `app-${app.slug}-${environment.slot}`

export type MonitoredServiceRow = typeof monitoredServices.$inferSelect

export async function findMonitoredService(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<MonitoredServiceRow | null> {
  const [row] = await db
    .select()
    .from(monitoredServices)
    .where(
      and(
        eq(monitoredServices.workspaceId, app.workspaceId),
        eq(monitoredServices.slug, monitoredSlugFor(app, environment)),
      ),
    )
    .limit(1)
  return row ?? null
}

/** observe's env enum has two values; `dev` monitors alongside staging. */
const observeEnvFor = (environment: AppEnvironmentRow): 'production' | 'staging' =>
  environment.slot === 'production' ? 'production' : 'staging'

/**
 * Register the app+environment with the shipped observe module so probes, SLO
 * and alert rules work without the user configuring anything (§21).
 *
 * It needs a URL to probe, which only exists once a domain is live — so this is
 * called after a deploy and after a domain goes active, and does nothing (rather
 * than creating a service that can never scrape) when there is no address yet.
 */
export async function ensureMonitoredService(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<MonitoredServiceRow | null> {
  const existing = await findMonitoredService(app, environment)
  if (existing) return existing

  const domains = await listDomains(app).catch(() => [])
  const live = domains.find((d) => d.environmentId === environment.id && d.status === 'active')
  // PLAN_7 seam: no public address yet does not mean nothing is measurable. If the
  // app is already shipping logs, traces or OTLP metrics (it is, as soon as it
  // deploys — the deploy stamps the identity), monitor OUR OWN telemetry on the
  // shipped `telemetry` scrape type instead of waiting for a domain that may never
  // exist for an internal service or a worker.
  const detected = live ? null : await detectedServiceForApp(app, environment).catch(() => null)
  if (!live && !detected) return null

  const scrape: ScrapeConfig = live
    ? {
        type: 'http',
        url: `https://${live.domain}${live.pathPrefix}`,
        method: 'GET',
        expectStatus: '2xx',
        timeoutMs: 10_000,
        intervalSeconds: 60,
        mapping: { ...DEFAULT_PROBE_MAPPING },
      }
    : scrapeSchema.parse({
        type: 'telemetry',
        service: telemetryServiceName(app),
        // an unknown environment monitors the app across all of them rather than
        // filtering on a value no document carries — same rule T4 promotion uses
        ...(detected!.environment && detected!.environment !== 'unknown'
          ? { environment: detected!.environment }
          : {}),
        intervalSeconds: 60,
        mapping: defaultTelemetryMapping(signalsOf(detected)),
      })

  const name = `${app.name} (${environment.name})`
  const [row] = await db
    .insert(monitoredServices)
    .values({
      workspaceId: app.workspaceId,
      // the deterministic slug is the link; uniqueServiceSlug only guards a
      // collision with a hand-made service of the same name
      slug: await uniqueServiceSlug(app.workspaceId, monitoredSlugFor(app, environment)),
      name,
      env: observeEnvFor(environment),
      scrape,
      slo: { p95LatencyMs: 1000, errorRatePct: 1, uptimePct: 99 },
      dashboard: defaultDashboardForScrape(scrape) ?? EMPTY_DASHBOARD,
      createdBy: app.createdBy,
    })
    .returning()
  if (!row) return null
  // the detected row keeps reporting which signals arrive; linking it is what stops
  // `/observe` → Detected from offering to promote a service we just promoted
  if (detected && !detected.monitoredServiceId) {
    await db
      .update(telemetryServices)
      .set({ monitoredServiceId: row.id })
      .where(eq(telemetryServices.id, detected.id))
      .catch(() => undefined)
  }
  await syncScrapeSchedule(row).catch(() => undefined)
  return row
}

/**
 * Called by the deploy runner the moment a deployment goes healthy.
 *
 * The metric tick would get there within a minute anyway; doing it here is what
 * makes the app appear on `/observe` at the same moment it appears live, which is
 * when the user is looking. Best-effort by construction: observability wiring must
 * never be the reason a healthy deploy reports as failed.
 */
export async function onAppDeploymentHealthy(
  serviceId: string,
  slot: DeployEnvironment,
): Promise<void> {
  const identity = await appIdentityForService(serviceId, slot).catch(() => null)
  if (!identity) return
  // the workload this deploy may have just created is what its domain's Ingress
  // needs; re-sync every environment's routing so the hostnames land on the right one
  await import('./domains.js')
    .then((m) => m.syncAppRouting(identity.app))
    .catch(() => undefined)
  await ensureMonitoredService(identity.app, identity.environment).catch(() => null)
  const sample = await sampleAppRuntime(identity.app, identity.environment).catch(() => null)
  if (sample) await writeRuntimeSample(identity.app, identity.environment, sample).catch(() => undefined)
}

// ---- reading -------------------------------------------------------------------------------

export interface AppMetrics {
  environmentId: string
  range: RangeKey
  step: number
  /** key → points; a series with no source is present and empty, never missing */
  series: Record<AppMetricKey, SeriesPoint[]>
  /** where each series came from, so the UI can explain an empty chart */
  sources: Record<AppMetricKey, 'runtime' | 'probe' | 'none'>
  current: RuntimeSample
  /** why CPU/memory are empty right now; null when they were read */
  usageGap: UsageGap | null
  /** the observe service backing the probe series, when one exists */
  monitoredServiceId: string | null
  /** deployments into this environment inside the window — chart annotations */
  deployMarkers: { id: string; at: string; version: string; status: string }[]
  /** K6_TESTING L2 — load tests that watched this application inside the window */
  loadTestMarkers: { id: string; at: string; endedAt: string | null; name: string; number: number; status: string }[]
}

const emptySeries = (): Record<AppMetricKey, SeriesPoint[]> =>
  Object.fromEntries(APP_METRIC_KEYS.map((k) => [k, [] as SeriesPoint[]])) as unknown as Record<
    AppMetricKey,
    SeriesPoint[]
  >

/**
 * All seven series for one environment. Every source is optional and degrades to
 * an empty series with a `source` of `none`, because "we are not collecting this
 * yet" is a different statement from "this is zero" and the UI has to make it.
 */
export async function appMetrics(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  range: RangeKey,
): Promise<AppMetrics> {
  const series = emptySeries()
  const sources = Object.fromEntries(APP_METRIC_KEYS.map((k) => [k, 'none'])) as AppMetrics['sources']

  const monitored = await findMonitoredService(app, environment)

  const [runtime, probe, current, markers, loadTestMarkers] = await Promise.all([
    getMetricSeriesMulti(
      app.workspaceId,
      environment.id,
      RUNTIME_KEYS.map((key) => ({ key, agg: key === 'restarts' ? ('max' as const) : ('avg' as const) })),
      range,
    ),
    monitored
      ? getMetricSeriesMulti(
          app.workspaceId,
          monitored.id,
          [
            { key: 'requests', agg: 'sum' as const },
            { key: 'latency', agg: 'p95' as const },
            { key: 'errors', agg: 'sum' as const },
          ],
          range,
        )
      : Promise.resolve({ series: {} as Record<string, SeriesPoint[]>, step: 0 }),
    sampleAppRuntimeDetailed(app, environment),
    deployMarkers(app, environment, range),
    loadTestRunMarkers(app, range),
  ])

  for (const key of RUNTIME_KEYS) {
    const points = runtime.series[key] ?? []
    series[key] = points
    if (points.some((p) => p.value !== null)) sources[key] = 'runtime'
  }
  for (const key of PROBE_KEYS) {
    const points = probe.series[key] ?? []
    series[key] = points
    if (monitored) sources[key] = 'probe'
  }

  return {
    environmentId: environment.id,
    range,
    step: runtime.step,
    series,
    sources,
    current: current.sample ?? { cpu: null, memory: null, instances: null, restarts: null },
    usageGap: current.usageGap,
    monitoredServiceId: monitored?.id ?? null,
    deployMarkers: markers,
    loadTestMarkers,
  }
}

// ---- §20 infrastructure summary --------------------------------------------------------------

export interface InfrastructureSummary {
  applications: { total: number; healthy: number; deploying: number; failed: number; neverDeployed: number }
  /** deploys in the last 24h, and how many of them failed */
  deployments: { last24h: number; failed24h: number; healthy: number }
  clusters: { total: number; connected: number; nodes: number; nodesReady: number; pods: number }
  nodes: { total: number; online: number; offline: number }
  /** fleet averages, null when nothing reports them */
  utilization: { cpuPct: number | null; memoryPct: number | null }
}

const pctOf = (used: number, total: number): number | null =>
  total > 0 ? Math.round((used / total) * 1000) / 10 : null

/**
 * §20 — one card over what the K3 fleet views and the agent registry already
 * hold. Every source is optional: a workspace with no cluster and no agent still
 * gets its application counts rather than an error.
 */
export async function infrastructureSummary(workspaceId: string): Promise<InfrastructureSummary> {
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString()

  const [appRows, deployRows, clusterRows, nodeRows] = await Promise.all([
    db
      .select({ status: applications.status, archivedAt: applications.archivedAt })
      .from(applications)
      .where(eq(applications.workspaceId, workspaceId)),
    db
      .select({ status: deployments.status, createdAt: deployments.createdAt })
      .from(deployments)
      .where(eq(deployments.workspaceId, workspaceId))
      .orderBy(desc(deployments.createdAt))
      .limit(500),
    db
      .select({ id: k8sClusters.id, status: k8sClusters.status })
      .from(k8sClusters)
      .where(eq(k8sClusters.workspaceId, workspaceId)),
    db
      .select({ status: infraNodes.status })
      .from(infraNodes)
      .where(eq(infraNodes.workspaceId, workspaceId)),
  ])

  const live = appRows.filter((a) => !a.archivedAt)
  const recent = deployRows.filter((d) => d.createdAt >= dayAgo)

  // the newest health row per cluster — the fleet numbers K1 already collected
  let nodes = 0
  let nodesReady = 0
  let pods = 0
  let cpuUsed = 0
  let cpuTotal = 0
  let memUsed = 0
  let memTotal = 0
  for (const cluster of clusterRows) {
    const [health] = await db
      .select()
      .from(k8sClusterHealth)
      .where(eq(k8sClusterHealth.clusterId, cluster.id))
      .orderBy(desc(k8sClusterHealth.checkedAt))
      .limit(1)
    if (!health) continue
    nodes += health.nodeCount
    nodesReady += health.nodeReady
    pods += health.podCount
    const capacity = (health.capacity ?? {}) as Record<string, unknown>
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    cpuTotal += num(capacity.cpuAllocatable ?? capacity.cpuCapacity)
    cpuUsed += num(capacity.cpuRequested ?? capacity.cpuUsed)
    memTotal += num(capacity.memoryAllocatable ?? capacity.memoryCapacity)
    memUsed += num(capacity.memoryRequested ?? capacity.memoryUsed)
  }

  return {
    applications: {
      total: live.length,
      healthy: live.filter((a) => a.status === 'healthy').length,
      deploying: live.filter((a) => a.status === 'deploying').length,
      failed: live.filter((a) => a.status === 'failed').length,
      neverDeployed: live.filter((a) => a.status === 'never_deployed').length,
    },
    deployments: {
      last24h: recent.length,
      failed24h: recent.filter((d) => d.status === 'failed' || d.status === 'unhealthy').length,
      healthy: deployRows.filter((d) => d.status === 'healthy').length,
    },
    clusters: {
      total: clusterRows.length,
      connected: clusterRows.filter((c) => c.status === 'connected').length,
      nodes,
      nodesReady,
      pods,
    },
    nodes: {
      total: nodeRows.length,
      online: nodeRows.filter((n) => n.status === 'online').length,
      offline: nodeRows.filter((n) => n.status !== 'online').length,
    },
    utilization: { cpuPct: pctOf(cpuUsed, cpuTotal), memoryPct: pctOf(memUsed, memTotal) },
  }
}

/** §21 — a chart is worth much more when it says which spike was a deploy. */
/**
 * K6_TESTING L2 — runs of a load test whose definition names this application.
 * Read off the run's own snapshot, so a test re-pointed elsewhere later still
 * marks the charts of what it loaded at the time.
 */
async function loadTestRunMarkers(app: ApplicationRow, range: RangeKey): Promise<AppMetrics['loadTestMarkers']> {
  const from = new Date(Date.now() - RANGES[range]).toISOString()
  const rows = await db
    .select({
      id: loadTestRuns.id,
      startedAt: loadTestRuns.startedAt,
      finishedAt: loadTestRuns.finishedAt,
      testName: loadTestRuns.testName,
      number: loadTestRuns.number,
      status: loadTestRuns.status,
    })
    .from(loadTestRuns)
    .where(
      and(
        eq(loadTestRuns.workspaceId, app.workspaceId),
        gte(loadTestRuns.startedAt, from),
        sql`${loadTestRuns.definition} -> 'watch' ->> 'appId' = ${app.id}`,
      ),
    )
    .orderBy(loadTestRuns.startedAt)
    .limit(100)
    .catch(() => [])
  return rows.flatMap((row) =>
    row.startedAt
      ? [{ id: row.id, at: row.startedAt, endedAt: row.finishedAt, name: row.testName, number: row.number, status: row.status }]
      : [],
  )
}

async function deployMarkers(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  range: RangeKey,
): Promise<AppMetrics['deployMarkers']> {
  if (!app.serviceId) return []
  const rows = await db
    .select({
      id: deployments.id,
      createdAt: deployments.createdAt,
      version: deployments.version,
      status: deployments.status,
    })
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, app.serviceId),
        eq(deployments.workspaceId, app.workspaceId),
        eq(deployments.environment, environment.slot),
      ),
    )
    .orderBy(deployments.createdAt)
    .limit(200)

  const from = Date.now() - RANGES[range]
  return rows
    .filter((row) => new Date(row.createdAt).getTime() >= from)
    .map((row) => ({ id: row.id, at: row.createdAt, version: row.version, status: row.status }))
}
