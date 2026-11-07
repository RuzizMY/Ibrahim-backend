import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { deployments } from '../../db/schema/deployments.js'
import { k8sOperations } from '../../db/schema/k8s.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { pentestFindings, pentestTargets } from '../../db/schema/pentest.js'
import { pipelineRuns, releases } from '../../db/schema/pipelines.js'
import type { estypes } from '@elastic/elasticsearch'
import { esClient } from '../../events/index.js'
import { APP_ENV_LABEL, APP_ID_LABEL } from '../applications/telemetry.js'
import { LOG_READ_INDEX, TRACE_READ_INDEX } from '../telemetry/store.js'
import { ownerRulesFor, resolveOwner, type ResolvedOwner } from './ownership.js'
import { listResources } from './reader.js'
import type { ResourceSummary } from './schemas.js'
import type { ClusterRow } from './service.js'

/**
 * docs/KUBE.md phase 5 — "Cross-product intelligence".
 *
 * For every workload in a cluster (or one namespace of it), the things the rest
 * of the platform knows about it, joined server-side so the cluster page never
 * fans out to six modules:
 *
 *   application   the Application whose pods carry `ibrahim.io/app-id`
 *   release       the platform deployment running there now + the one before
 *                 (version, commit, the release's own image-scan counts)
 *   ci            the latest build of the app's project
 *   loadTest      the latest run of a test watching the app
 *   security      open pentest findings on the app's environments
 *   traffic       requests/min, error rate, p95 from our own trace store,
 *                 matched by pod name (exact) or, failing that, by app id
 *   logs          error lines in the same window
 *   owner         the ownership rule (or label) that answers "who owns this"
 *   changes       one timeline: platform deploys, new ReplicaSets, operations
 *                 run here, autoscaler resizes — the "what changed recently"
 *
 * Each join is independent and best-effort: a source that could not be read is
 * named in `unread` and leaves its field null, which the page renders as "not
 * known" — never as "nothing there". The joins are workspace-scoped queries, so
 * a label naming another workspace's app finds nothing.
 */

export const INSIGHT_KINDS = ['deployments', 'statefulsets', 'daemonsets', 'cronjobs', 'jobs'] as const
const RECENT_HOURS = 24
export const TRAFFIC_WINDOW_MINUTES = 15
const SERVER_KINDS = ['server', 'SERVER', 'SPAN_KIND_SERVER', 'consumer', 'CONSUMER']

// ---- workload discovery (pure) -----------------------------------------------------------

export interface DiscoveredWorkload {
  key: string
  kind: string
  namespace: string
  name: string
  labels: Record<string, string>
  pods: string[]
  appId: string | null
  environmentSlot: string | null
  /** newest ReplicaSet (Deployment) — when the running version started */
  rolloutAt: string | null
  revision: string | null
}

const keyOf = (kind: string, namespace: string, name: string) => `${kind}/${namespace}/${name}`
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Group pods under the controller that owns them (ReplicaSet → Deployment, Job → CronJob). */
export function discoverWorkloads(lists: Partial<Record<string, ResourceSummary[]>>): DiscoveredWorkload[] {
  const rs = new Map((lists.replicasets ?? []).map((r) => [`${r.namespace}/${r.name}`, r]))
  const jobs = new Map((lists.jobs ?? []).map((j) => [`${j.namespace}/${j.name}`, j]))
  const out = new Map<string, DiscoveredWorkload>()

  for (const kind of INSIGHT_KINDS) {
    for (const s of lists[kind] ?? []) {
      if (kind === 'jobs' && s.ownerReferences.some((o) => o.kind === 'CronJob')) continue
      const ns = s.namespace ?? ''
      out.set(keyOf(kind, ns, s.name), {
        key: keyOf(kind, ns, s.name),
        kind,
        namespace: ns,
        name: s.name,
        labels: s.labels,
        pods: [],
        appId: null,
        environmentSlot: null,
        rolloutAt: null,
        revision: null,
      })
    }
  }

  for (const r of lists.replicasets ?? []) {
    const dep = r.ownerReferences.find((o) => o.kind === 'Deployment')
    const w = dep ? out.get(keyOf('deployments', r.namespace ?? '', dep.name)) : undefined
    if (!w || Number(r.detail.replicas ?? 0) === 0) continue
    const rev = String(r.detail.revision ?? '')
    if (!w.revision || Number(rev) > Number(w.revision)) {
      w.revision = rev || null
      w.rolloutAt = r.createdAt
    }
  }

  for (const pod of lists.pods ?? []) {
    const ns = pod.namespace ?? ''
    const owner = pod.ownerReferences.find((o) => o.controller) ?? pod.ownerReferences[0]
    let key: string | null = null
    if (owner?.kind === 'ReplicaSet') {
      const dep = rs.get(`${ns}/${owner.name}`)?.ownerReferences.find((o) => o.kind === 'Deployment')
      if (dep) key = keyOf('deployments', ns, dep.name)
    } else if (owner?.kind === 'StatefulSet') key = keyOf('statefulsets', ns, owner.name)
    else if (owner?.kind === 'DaemonSet') key = keyOf('daemonsets', ns, owner.name)
    else if (owner?.kind === 'Job') {
      const cron = jobs.get(`${ns}/${owner.name}`)?.ownerReferences.find((o) => o.kind === 'CronJob')
      key = cron ? keyOf('cronjobs', ns, cron.name) : keyOf('jobs', ns, owner.name)
    }
    const w = key ? out.get(key) : undefined
    if (!w) continue
    w.pods.push(pod.name)
    const appId = pod.labels[APP_ID_LABEL]
    if (!w.appId && appId && UUID_RE.test(appId)) {
      w.appId = appId
      w.environmentSlot = pod.labels[APP_ENV_LABEL] ?? null
    }
  }
  return [...out.values()]
}

// ---- telemetry (pure parsing) ---------------------------------------------------------------

export interface TrafficInsight {
  windowMinutes: number
  requests: number
  requestsPerMinute: number
  errorRatePct: number | null
  /** the slowest copy's p95 when matched by pod — a p95 does not sum across pods */
  p95Ms: number | null
  basis: 'pods' | 'application'
}

interface TermBucket {
  key: string
  doc_count: number
  errors?: { doc_count: number }
  p95?: { values?: Record<string, number | null> }
}

export function bucketsOf(raw: unknown): TermBucket[] {
  return ((raw as { buckets?: TermBucket[] } | undefined)?.buckets ?? []) as TermBucket[]
}

const p95Of = (b: TermBucket): number | null => {
  const v = b.p95?.values?.['95.0']
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** Fold per-pod (or per-app) buckets into one workload's traffic. Pods win; the app is the fallback. */
export function trafficFor(
  w: Pick<DiscoveredWorkload, 'pods' | 'appId'>,
  byPod: Map<string, TermBucket>,
  byApp: Map<string, TermBucket>,
  windowMinutes = TRAFFIC_WINDOW_MINUTES,
): TrafficInsight | null {
  const hits = w.pods.map((p) => byPod.get(p)).filter((b): b is TermBucket => Boolean(b))
  let requests = 0
  let errs = 0
  let p95: number | null = null
  let basis: TrafficInsight['basis'] = 'pods'
  if (hits.length > 0) {
    for (const b of hits) {
      requests += b.doc_count
      errs += b.errors?.doc_count ?? 0
      const p = p95Of(b)
      if (p != null) p95 = p95 == null ? p : Math.max(p95, p)
    }
  } else {
    const b = w.appId ? byApp.get(w.appId) : undefined
    if (!b) return null
    basis = 'application'
    requests = b.doc_count
    errs = b.errors?.doc_count ?? 0
    p95 = p95Of(b)
  }
  return {
    windowMinutes,
    requests,
    requestsPerMinute: Math.round((requests / windowMinutes) * 10) / 10,
    errorRatePct: requests > 0 ? Math.round((errs / requests) * 1000) / 10 : null,
    p95Ms: p95 == null ? null : Math.round(p95),
    basis,
  }
}

// ---- change timeline (pure) -----------------------------------------------------------------

export type ChangeSource = 'deployment' | 'rollout' | 'operation' | 'autoscale' | 'build'

export interface ChangeEntry {
  at: string
  source: ChangeSource
  text: string
  status?: string
}

export function mergeChanges(entries: ChangeEntry[], since: number, limit = 12): ChangeEntry[] {
  return entries
    .filter((e) => Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) >= since)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
}

// ---- response --------------------------------------------------------------------------------

export interface DeploymentRef {
  id: string
  version: string
  commitSha: string
  status: string
  releaseId: string | null
  finishedAt: string | null
  scan: { critical: number; high: number; medium: number; low: number } | null
}

export interface WorkloadInsight {
  key: string
  kind: string
  namespace: string
  name: string
  application: { id: string; name: string; slug: string; environment: string | null } | null
  owner: ResolvedOwner | null
  release: { current: DeploymentRef | null; previous: DeploymentRef | null } | null
  ci: { runId: string; number: number; status: string; commitSha: string | null; message: string | null; finishedAt: string | null } | null
  loadTest: {
    runId: string
    testId: string
    testName: string
    status: string
    finishedAt: string | null
    thresholdsPassed: boolean | null
    p95Ms: number | null
    failedRatePct: number | null
  } | null
  security: { open: number; critical: number; high: number; medium: number; low: number } | null
  traffic: TrafficInsight | null
  logs: { errorLines: number; windowMinutes: number } | null
  changes: ChangeEntry[]
}

export interface WorkloadInsightsResponse {
  clusterId: string
  namespace: string | null
  workloads: WorkloadInsight[]
  unread: Array<{ what: string; error: string }>
  generatedAt: string
}

const errorText = (err: unknown) => ((err as Error)?.message ?? String(err)).slice(0, 300)

async function telemetryAggs(
  workspaceId: string,
  pods: string[],
  appIds: string[],
  from: Date,
): Promise<{ traces: { byPod: Map<string, TermBucket>; byApp: Map<string, TermBucket> }; logs: Map<string, number> }> {
  const window: estypes.QueryDslQueryContainer = { range: { '@timestamp': { gte: from.toISOString() } } }
  const should: estypes.QueryDslQueryContainer[] = []
  if (pods.length) should.push({ terms: { 'k8s.pod.name': pods } })
  if (appIds.length) should.push({ terms: { appId: appIds } })
  const scope: estypes.QueryDslQueryContainer = { bool: { should, minimum_should_match: 1 } }
  const sub = {
    errors: { filter: { term: { status: 'error' } } },
    p95: { percentiles: { field: 'durationMs', percents: [95] } },
  }
  const [traces, logs] = await Promise.all([
    esClient.search({
      index: TRACE_READ_INDEX,
      size: 0,
      timeout: '10s',
      query: { bool: { filter: [{ term: { workspaceId } }, { terms: { kind: SERVER_KINDS } }, window, scope] } },
      aggregations: {
        byPod: { terms: { field: 'k8s.pod.name', size: Math.min(2000, pods.length || 1) }, aggregations: sub },
        byApp: { terms: { field: 'appId', size: Math.min(500, appIds.length || 1) }, aggregations: sub },
      },
    }),
    esClient.search({
      index: LOG_READ_INDEX,
      size: 0,
      timeout: '10s',
      query: {
        bool: {
          filter: [{ term: { workspaceId } }, { terms: { severity: ['ERROR', 'FATAL'] } }, window, ...(pods.length ? [{ terms: { 'k8s.pod.name': pods } }] : [{ match_none: {} }])],
        },
      },
      aggregations: { byPod: { terms: { field: 'k8s.pod.name', size: Math.min(2000, pods.length || 1) } } },
    }),
  ])
  const t = traces.aggregations as Record<string, unknown> | undefined
  const l = logs.aggregations as Record<string, unknown> | undefined
  return {
    traces: {
      byPod: new Map(bucketsOf(t?.byPod).map((b) => [b.key, b])),
      byApp: new Map(bucketsOf(t?.byApp).map((b) => [b.key, b])),
    },
    logs: new Map(bucketsOf(l?.byPod).map((b) => [b.key, b.doc_count])),
  }
}

const scanCounts = (raw: unknown): DeploymentRef['scan'] => {
  const s = raw as { critical?: number; high?: number; medium?: number; low?: number } | null
  if (!s) return null
  return { critical: s.critical ?? 0, high: s.high ?? 0, medium: s.medium ?? 0, low: s.low ?? 0 }
}

export async function workloadInsights(cluster: ClusterRow, namespace?: string): Promise<WorkloadInsightsResponse> {
  const ws = cluster.workspaceId
  const unread: WorkloadInsightsResponse['unread'] = []
  const query = { ...(namespace ? { namespace } : {}), limit: 1000 }
  const kinds = [...INSIGHT_KINDS, 'replicasets', 'pods', 'events'] as const
  const lists: Partial<Record<string, ResourceSummary[]>> = {}
  await Promise.all(
    kinds.map(async (kind) => {
      try {
        lists[kind] = (await listResources(cluster, kind, query)).items
      } catch (err) {
        unread.push({ what: kind, error: errorText(err) })
      }
    }),
  )
  const found = discoverWorkloads(lists)
  const now = Date.now()
  const since = now - RECENT_HOURS * 3600_000

  // ---- applications ----
  const appIds = [...new Set(found.map((w) => w.appId).filter((x): x is string => Boolean(x)))]
  const apps = appIds.length
    ? await db.select().from(applications).where(and(eq(applications.workspaceId, ws), inArray(applications.id, appIds)))
    : []
  const appById = new Map(apps.map((a) => [a.id, a]))
  const envs = apps.length
    ? await db.select().from(appEnvironments).where(and(eq(appEnvironments.workspaceId, ws), inArray(appEnvironments.appId, apps.map((a) => a.id))))
    : []

  const settle = async <T>(what: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      unread.push({ what, error: errorText(err) })
      return fallback
    }
  }

  const serviceIds = apps.map((a) => a.serviceId).filter((x): x is string => Boolean(x))
  const projectIds = apps.map((a) => a.projectId).filter((x): x is string => Boolean(x))

  const [deployRows, runRows, loadRows, findingRows, opRows, telemetry] = await Promise.all([
    settle(
      'deployments',
      async () =>
        serviceIds.length
          ? db
              .select({ d: deployments, scan: releases.scanSummary })
              .from(deployments)
              .leftJoin(releases, eq(releases.id, deployments.releaseId))
              .where(and(eq(deployments.workspaceId, ws), inArray(deployments.serviceId, serviceIds)))
              .orderBy(desc(deployments.createdAt))
              .limit(serviceIds.length * 20)
          : [],
      [],
    ),
    settle(
      'builds',
      async () =>
        projectIds.length
          ? db
              .select()
              .from(pipelineRuns)
              .where(and(eq(pipelineRuns.workspaceId, ws), inArray(pipelineRuns.projectId, projectIds)))
              .orderBy(desc(pipelineRuns.createdAt))
              .limit(projectIds.length * 10)
          : [],
      [],
    ),
    settle(
      'load tests',
      async () =>
        appIds.length
          ? db
              .select({ run: loadTestRuns, appId: sql<string>`${loadTests.definition}->'watch'->>'appId'` })
              .from(loadTestRuns)
              .innerJoin(loadTests, eq(loadTests.id, loadTestRuns.testId))
              .where(
                and(
                  eq(loadTestRuns.workspaceId, ws),
                  inArray(sql<string>`${loadTests.definition}->'watch'->>'appId'`, appIds),
                ),
              )
              .orderBy(desc(loadTestRuns.createdAt))
              .limit(appIds.length * 5)
          : [],
      [],
    ),
    settle(
      'security findings',
      async () =>
        envs.length
          ? db
              .select({ severity: pentestFindings.severity, envId: pentestTargets.sourceRef })
              .from(pentestFindings)
              .innerJoin(pentestTargets, eq(pentestTargets.id, pentestFindings.targetId))
              .where(
                and(
                  eq(pentestFindings.workspaceId, ws),
                  eq(pentestFindings.status, 'open'),
                  eq(pentestTargets.sourceKind, 'application_environment'),
                  inArray(pentestTargets.sourceRef, envs.map((e) => e.id)),
                ),
              )
          : [],
      [],
    ),
    settle(
      'operations',
      () =>
        db
          .select()
          .from(k8sOperations)
          .where(and(eq(k8sOperations.clusterId, cluster.id), gte(k8sOperations.createdAt, new Date(since).toISOString())))
          .orderBy(desc(k8sOperations.createdAt))
          .limit(500),
      [],
    ),
    settle(
      'telemetry',
      () =>
        telemetryAggs(
          ws,
          found.flatMap((w) => w.pods),
          appIds,
          new Date(now - TRAFFIC_WINDOW_MINUTES * 60_000),
        ),
      null,
    ),
  ])
  const owners = await settle('owners', () => ownerRulesFor(ws, cluster.id), [])

  const rescales = (lists.events ?? []).filter((e) => e.detail.reason === 'SuccessfulRescale' || e.detail.reason === 'ScalingReplicaSet')

  const workloads = found.map<WorkloadInsight>((w) => {
    const app = w.appId ? appById.get(w.appId) : undefined
    const appEnvs = app ? envs.filter((e) => e.appId === app.id) : []
    const env = appEnvs.find((e) => e.slot === w.environmentSlot) ?? null

    const deploys = app?.serviceId
      ? deployRows.filter((r) => r.d.serviceId === app.serviceId && (!w.environmentSlot || r.d.environment === w.environmentSlot))
      : []
    const ref = (r: (typeof deployRows)[number] | undefined): DeploymentRef | null =>
      r
        ? {
            id: r.d.id,
            version: r.d.version,
            commitSha: r.d.commitSha,
            status: r.d.status,
            releaseId: r.d.releaseId,
            finishedAt: r.d.finishedAt,
            scan: scanCounts(r.scan),
          }
        : null
    // `healthy` is the only status that means it is what runs there now
    const live = deploys.filter((r) => r.d.status === 'healthy')
    const current = live[0] ?? deploys[0]
    const previous = (live.length ? live : deploys).find((r) => r !== current)

    const run = app?.projectId ? runRows.find((r) => r.projectId === app.projectId) : undefined
    const commit = run?.commit as { sha?: string; message?: string } | null | undefined
    const load = app ? loadRows.find((r) => r.appId === app.id) : undefined
    const loadSummary = load?.run.summary as { latency?: { p95?: number | null }; failedRate?: number } | null | undefined
    const thresholds = load?.run.thresholds as Array<{ ok: boolean }> | null | undefined

    const findings = app ? findingRows.filter((f) => appEnvs.some((e) => e.id === f.envId) && (!env || f.envId === env.id)) : []
    const sev = (s: string) => findings.filter((f) => f.severity.toLowerCase() === s).length

    const changes: ChangeEntry[] = [
      ...deploys.slice(0, 5).map((r) => ({
        at: r.d.finishedAt ?? r.d.startedAt ?? r.d.createdAt,
        source: 'deployment' as const,
        text: `Platform deploy of ${r.d.version}${r.d.commitSha ? ` (${r.d.commitSha.slice(0, 7)})` : ''}`,
        status: r.d.status,
      })),
      ...(w.rolloutAt ? [{ at: w.rolloutAt, source: 'rollout' as const, text: `New version started rolling out${w.revision ? ` (revision ${w.revision})` : ''}` }] : []),
      ...opRows
        .filter((o) => o.namespace === w.namespace && o.name === w.name)
        .map((o) => ({ at: o.createdAt, source: 'operation' as const, text: `${o.verb} run ${o.actorType === 'user' ? 'by a person' : `by ${o.actorType}`}`, status: o.status })),
      ...rescales
        .filter((e) => {
          const io = e.detail.involvedObject as { name?: string | null } | undefined
          return io?.name === w.name
        })
        .map((e) => ({
          at: String(e.detail.lastTimestamp ?? e.createdAt ?? ''),
          source: 'autoscale' as const,
          text: String(e.detail.message ?? 'Replica count changed'),
        })),
      ...(run && (run.finishedAt ?? run.createdAt)
        ? [{ at: run.finishedAt ?? run.createdAt, source: 'build' as const, text: `Build #${run.number} ${run.status}`, status: run.status }]
        : []),
    ]

    const errorLines = telemetry ? w.pods.reduce((n, p) => n + (telemetry.logs.get(p) ?? 0), 0) : null
    return {
      key: w.key,
      kind: w.kind,
      namespace: w.namespace,
      name: w.name,
      application: app ? { id: app.id, name: app.name, slug: app.slug, environment: w.environmentSlot } : null,
      owner: resolveOwner(owners, { clusterId: cluster.id, namespace: w.namespace, kind: w.kind, name: w.name, labels: w.labels }),
      release: app?.serviceId ? { current: ref(current), previous: ref(previous) } : null,
      ci: run
        ? { runId: run.id, number: run.number, status: run.status, commitSha: commit?.sha ?? null, message: commit?.message ?? null, finishedAt: run.finishedAt }
        : null,
      loadTest: load
        ? {
            runId: load.run.id,
            testId: load.run.testId,
            testName: load.run.testName,
            status: load.run.status,
            finishedAt: load.run.finishedAt,
            thresholdsPassed: Array.isArray(thresholds) && thresholds.length ? thresholds.every((t) => t.ok) : null,
            p95Ms: loadSummary?.latency?.p95 ?? null,
            failedRatePct: typeof loadSummary?.failedRate === 'number' ? Math.round(loadSummary.failedRate * 1000) / 10 : null,
          }
        : null,
      security: app ? { open: findings.length, critical: sev('critical'), high: sev('high'), medium: sev('medium'), low: sev('low') } : null,
      traffic: telemetry ? trafficFor(w, telemetry.traces.byPod, telemetry.traces.byApp) : null,
      logs: errorLines == null ? null : { errorLines, windowMinutes: TRAFFIC_WINDOW_MINUTES },
      changes: mergeChanges(changes, since),
    }
  })

  return { clusterId: cluster.id, namespace: namespace ?? null, workloads, unread, generatedAt: new Date().toISOString() }
}
