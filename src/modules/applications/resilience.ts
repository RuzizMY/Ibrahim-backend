import { AppsV1Api, AutoscalingV2Api, CoreV1Api, PolicyV1Api, type V1Node, type V1Pod, type V1Toleration } from '@kubernetes/client-node'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import {
  applyResilience,
  floorReplicas,
  isManagedDeployment,
  pdbNameFor,
  RESILIENCE_TOLERATION_SECONDS,
  selectorMatches,
  templateState,
} from '../deployments/resilience.js'
import type { DeployEnvironment, TargetSecrets } from '../deployments/schemas.js'
import { resolveAppTarget, type AppEnvironmentRow, type ApplicationRow } from './service.js'

/**
 * R2 — "would this environment survive losing a server?", answered from the
 * cluster, plus the one fix that matters (a second copy) when there is room for
 * it. The fix itself is the ordinary Scaling save; nothing here scales anything.
 *
 * Two settings ride on `applications.config.resilience` (no migration):
 * - `off`: environment ids that opted out of the R1 defaults
 * - `singleInstance`: the app must run as exactly one copy (a scheduler, a
 *   migrator) — never told to add a second
 */

export interface ResilienceSettings {
  off: string[]
  singleInstance: boolean
}

export function resilienceSettings(app: Pick<ApplicationRow, 'config'>): ResilienceSettings {
  const raw = ((app.config ?? {}) as Record<string, unknown>).resilience as Partial<ResilienceSettings> | undefined
  return {
    off: Array.isArray(raw?.off) ? raw!.off.filter((x): x is string => typeof x === 'string') : [],
    singleInstance: raw?.singleInstance === true,
  }
}

export const resilienceEnabled = (app: Pick<ApplicationRow, 'config'>, environmentId: string): boolean =>
  !resilienceSettings(app).off.includes(environmentId)

/** For the deploy runner: is this environment of the service's application opted in? Absent app = on. */
export async function resilienceForService(serviceId: string, slot: DeployEnvironment): Promise<boolean> {
  const [row] = await db
    .select({ config: applications.config, environmentId: appEnvironments.id })
    .from(applications)
    .innerJoin(appEnvironments, and(eq(appEnvironments.appId, applications.id), eq(appEnvironments.slot, slot)))
    .where(eq(applications.serviceId, serviceId))
    .limit(1)
  return row ? resilienceEnabled(row, row.environmentId) : true
}

export async function saveResilienceSettings(
  app: ApplicationRow,
  environmentId: string,
  patch: { enabled?: boolean; singleInstance?: boolean },
): Promise<ResilienceSettings> {
  const current = resilienceSettings(app)
  const off = new Set(current.off)
  if (patch.enabled === true) off.delete(environmentId)
  if (patch.enabled === false) off.add(environmentId)
  const next: ResilienceSettings = {
    off: [...off],
    singleInstance: patch.singleInstance ?? current.singleInstance,
  }
  const config = { ...((app.config ?? {}) as Record<string, unknown>), resilience: next }
  await db
    .update(applications)
    .set({ config, updatedAt: new Date().toISOString() })
    .where(and(eq(applications.id, app.id), eq(applications.workspaceId, app.workspaceId)))
  app.config = config
  return next
}

/** Apply the switch to the running workload now (template + budget). Null when there is nothing to apply to. */
export async function applyResilienceNow(app: ApplicationRow, environment: AppEnvironmentRow) {
  const ctx = await resolveAppTarget(app, environment).catch(() => null)
  if (!ctx || ctx.target.type !== 'kubernetes') return null
  const kc = kubeClientFor(ctx.target, (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets)
  return applyResilience(kc, ctx.namespace, ctx.deploymentName, resilienceEnabled(app, environment.id)).catch(
    (err: unknown) => {
      // not deployed yet: the setting is stored and the next deploy writes it
      const code = (err as { code?: number })?.code
      if (code === 404) return null
      throw err
    },
  )
}

// ---- the assessment ---------------------------------------------------------------------------

export interface ResilienceFinding {
  id: 'single_copy' | 'same_node' | 'no_requests' | 'not_applied' | 'not_managed' | 'off'
  severity: 'error' | 'warn' | 'info'
  title: string
  detail: string
}

export type FitVerdict = 'other_node' | 'same_node' | 'none' | 'unknown'

export interface ResilienceView {
  supported: boolean
  reason: string | null
  enabled: boolean
  singleInstance: boolean
  production: boolean
  managed: boolean | null
  copies: { desired: number; ready: number; floor: number; autoscale: boolean } | null
  /** nodes the running copies are on */
  nodes: string[]
  template: { spread: boolean; fastEviction: boolean } | null
  budget: { name: string; ours: boolean } | null
  requestsSet: boolean | null
  findings: ResilienceFinding[]
  /** the one-click fix, through the Scaling save */
  fix: {
    field: 'instances' | 'minInstances'
    to: number
    fits: FitVerdict
    reason: string
  } | null
}

const base = (app: ApplicationRow, env: AppEnvironmentRow): ResilienceView => ({
  supported: false,
  reason: null,
  enabled: resilienceEnabled(app, env.id),
  singleInstance: resilienceSettings(app).singleInstance,
  production: env.slot === 'production',
  managed: null,
  copies: null,
  nodes: [],
  template: null,
  budget: null,
  requestsSet: null,
  findings: [],
  fix: null,
})

/** "250m" → 250, "1" → 1000, "0.5" → 500 */
export function cpuMillis(q: string | undefined): number {
  if (!q) return 0
  if (q.endsWith('m')) return Number(q.slice(0, -1)) || 0
  if (q.endsWith('n')) return (Number(q.slice(0, -1)) || 0) / 1e6
  if (q.endsWith('u')) return (Number(q.slice(0, -1)) || 0) / 1e3
  return (Number(q) || 0) * 1000
}

const MEM_UNITS: Record<string, number> = {
  Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40,
  k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12,
}

/** "512Mi" → bytes */
export function memBytes(q: string | undefined): number {
  if (!q) return 0
  const m = /^([0-9.eE+-]+)([A-Za-z]*)$/.exec(q)
  if (!m) return 0
  const n = Number(m[1]) || 0
  return m[2] ? n * (MEM_UNITS[m[2]] ?? 0) : n
}

interface Req {
  cpu: number
  mem: number
}

const podRequests = (containers: Array<{ resources?: { requests?: Record<string, string> } }> | undefined): Req =>
  (containers ?? []).reduce(
    (acc, c) => ({ cpu: acc.cpu + cpuMillis(c.resources?.requests?.cpu), mem: acc.mem + memBytes(c.resources?.requests?.memory) }),
    { cpu: 0, mem: 0 },
  )

const tolerates = (tolerations: V1Toleration[], taint: { key: string; value?: string; effect: string }): boolean =>
  tolerations.some(
    (t) =>
      (t.effect === undefined || t.effect === '' || t.effect === taint.effect) &&
      ((t.operator === 'Exists' && (t.key === undefined || t.key === '' || t.key === taint.key)) ||
        (t.key === taint.key && (t.value ?? '') === (taint.value ?? ''))),
  )

const nodeReady = (n: V1Node): boolean =>
  !n.spec?.unschedulable && (n.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')

/**
 * Where could one more copy go? Free room per node is its allocatable minus
 * what the pods on it request — the scheduler's own arithmetic, not usage.
 */
export function fitFor(
  want: Req,
  nodes: V1Node[],
  pods: V1Pod[],
  tolerations: V1Toleration[],
  current: Set<string>,
): { fits: FitVerdict; reason: string } {
  const used = new Map<string, Req>()
  for (const p of pods) {
    const node = p.spec?.nodeName
    if (!node) continue
    const r = podRequests(p.spec?.containers)
    const u = used.get(node) ?? { cpu: 0, mem: 0 }
    used.set(node, { cpu: u.cpu + r.cpu, mem: u.mem + r.mem })
  }
  const candidates = nodes.filter(
    (n) =>
      nodeReady(n) &&
      (n.spec?.taints ?? [])
        .filter((t) => t.effect === 'NoSchedule' || t.effect === 'NoExecute')
        .every((t) => tolerates(tolerations, { key: t.key, value: t.value, effect: t.effect })),
  )
  const room = candidates.map((n) => {
    const u = used.get(n.metadata?.name ?? '') ?? { cpu: 0, mem: 0 }
    const free = {
      cpu: cpuMillis(n.status?.allocatable?.cpu) - u.cpu,
      mem: memBytes(n.status?.allocatable?.memory) - u.mem,
    }
    return { name: n.metadata?.name ?? '', free, fits: free.cpu >= want.cpu && free.mem >= want.mem }
  })
  const elsewhere = room.filter((r) => r.fits && !current.has(r.name))
  const sameOnly = room.filter((r) => r.fits && current.has(r.name))
  const noRequests = want.cpu === 0 && want.mem === 0
  if (elsewhere.length) {
    return {
      fits: noRequests ? 'unknown' : 'other_node',
      reason: noRequests
        ? `This app reserves no CPU or memory, so the scheduler cannot check room for it — it will be placed on one of ${elsewhere.length} other server${elsewhere.length === 1 ? '' : 's'} without a guarantee`
        : `Room for one more copy on ${elsewhere.length} other server${elsewhere.length === 1 ? '' : 's'} (${elsewhere
            .slice(0, 3)
            .map((r) => r.name)
            .join(', ')})`,
    }
  }
  if (sameOnly.length) {
    return {
      fits: 'same_node',
      reason: `The only room is on ${sameOnly[0]!.name}, the server the current copy is already on — a second copy there helps with load and restarts, not with that server failing`,
    }
  }
  return {
    fits: 'none',
    reason: `No server has ${want.cpu}m CPU and ${Math.round(want.mem / 2 ** 20)} MB free for another copy — it would wait as Pending. Add a server or free room first`,
  }
}

export async function assessResilience(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  opts: { capacity?: boolean } = {},
): Promise<ResilienceView> {
  const view = base(app, environment)
  let ctx
  try {
    ctx = await resolveAppTarget(app, environment)
  } catch {
    view.reason = 'Not deployed yet.'
    return view
  }
  if (ctx.target.type !== 'kubernetes') {
    view.reason = `A ${ctx.target.type} target runs one copy on one host. Running copies on several servers needs a Kubernetes target.`
    return view
  }
  const kc = kubeClientFor(ctx.target, (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets)
  const apps = kc.makeApiClient(AppsV1Api)
  const core = kc.makeApiClient(CoreV1Api)
  const dep = await apps.readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace }).catch((err: unknown) => {
    if ((err as { code?: number })?.code === 404) return null
    throw err
  })
  if (!dep) {
    view.reason = 'Not deployed yet.'
    return view
  }
  view.supported = true
  view.managed = isManagedDeployment(dep)

  const selector = dep.spec?.selector?.matchLabels ?? {}
  const labelSelector = Object.entries(selector)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
  const [pods, floor, budgets] = await Promise.all([
    core.listNamespacedPod({ namespace: ctx.namespace, labelSelector }).then((r) => r.items),
    floorReplicas(kc, ctx.namespace, dep),
    kc
      .makeApiClient(PolicyV1Api)
      .listNamespacedPodDisruptionBudget({ namespace: ctx.namespace })
      .then((r) => r.items)
      .catch(() => null),
  ])
  const running = pods.filter((p) => p.status?.phase === 'Running' && !p.metadata?.deletionTimestamp)
  view.copies = {
    desired: dep.spec?.replicas ?? 1,
    ready: dep.status?.readyReplicas ?? 0,
    floor,
    autoscale: await hasHpa(kc, ctx.namespace, ctx.deploymentName),
  }
  view.nodes = [...new Set(running.map((p) => p.spec?.nodeName).filter((n): n is string => !!n))]
  const t = templateState(dep)
  view.template = { spread: t.spread, fastEviction: t.tolerations }
  const podLabels = dep.spec?.template.metadata?.labels ?? {}
  const covering = budgets?.find((b) => selectorMatches(b.spec?.selector, podLabels))
  view.budget = covering
    ? { name: covering.metadata?.name ?? '', ours: covering.metadata?.name === pdbNameFor(ctx.deploymentName) }
    : null
  const want = podRequests(dep.spec?.template.spec?.containers)
  view.requestsSet = want.cpu > 0 || want.mem > 0

  const where = view.production ? 'Production' : environment.name
  const worker = app.kind === 'worker'
  if (!view.enabled) {
    view.findings.push({
      id: 'off',
      severity: 'info',
      title: 'Resilience defaults are off for this environment',
      detail: 'Copies are not spread across servers and a copy on a dead server waits the cluster default of 5 minutes before it is replaced.',
    })
  } else if (!view.managed) {
    view.findings.push({
      id: 'not_managed',
      severity: 'info',
      title: 'This Deployment was not created by Ibrahim',
      detail: 'Spread, fast eviction and the disruption budget are only written to Deployments Ibrahim created. Add them in its YAML if you want them.',
    })
  } else if (!t.spread || !t.tolerations) {
    view.findings.push({
      id: 'not_applied',
      severity: 'info',
      title: 'Resilience defaults apply on the next deploy',
      detail: `The next deploy spreads copies across servers and replaces a copy on a dead server after ${RESILIENCE_TOLERATION_SECONDS}s instead of 5 minutes.`,
    })
  }

  if (floor < 2 && !view.singleInstance && !worker) {
    view.findings.push({
      id: 'single_copy',
      severity: view.production ? 'warn' : 'info',
      title: `${where} runs one copy`,
      detail:
        'If its server fails, the app is down until a replacement starts somewhere else — the eviction delay plus the image pull, several minutes. A second copy on another server keeps it answering.',
    })
    view.fix = {
      field: view.copies.autoscale ? 'minInstances' : 'instances',
      to: 2,
      fits: 'unknown',
      reason: 'Room on the cluster was not checked.',
    }
  } else if (running.length >= 2 && view.nodes.length === 1) {
    view.findings.push({
      id: 'same_node',
      severity: 'warn',
      title: `All ${running.length} copies run on ${view.nodes[0]}`,
      detail:
        view.enabled && view.managed
          ? t.spread
            ? 'The spread is a preference, and no other server had room when they were placed. Free room elsewhere, then redeploy.'
            : 'The next deploy spreads them across servers.'
          : 'If that server fails, every copy goes with it.',
    })
  }
  if (!view.requestsSet) {
    view.findings.push({
      id: 'no_requests',
      severity: view.production ? 'warn' : 'info',
      title: 'No CPU or memory reserved',
      detail:
        'Without requests the scheduler packs this app anywhere and it is the first to be killed when a server runs short of memory. Set them under Scaling → Advanced.',
    })
  }

  if (view.fix && opts.capacity !== false) {
    const [nodes, allPods] = await Promise.all([
      core.listNode().then((r) => r.items),
      core
        .listPodForAllNamespaces({ fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' })
        .then((r) => r.items),
    ])
    const fit = fitFor(want, nodes, allPods, dep.spec?.template.spec?.tolerations ?? [], new Set(view.nodes))
    view.fix.fits = fit.fits
    view.fix.reason = fit.reason
  }
  return view
}

async function hasHpa(kc: ReturnType<typeof kubeClientFor>, namespace: string, name: string): Promise<boolean> {
  const list = await kc
    .makeApiClient(AutoscalingV2Api)
    .listNamespacedHorizontalPodAutoscaler({ namespace })
    .then((r) => r.items)
    .catch(() => [])
  return list.some((h) => h.spec?.scaleTargetRef?.kind === 'Deployment' && h.spec.scaleTargetRef.name === name)
}
