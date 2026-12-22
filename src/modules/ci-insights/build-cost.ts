import { and, desc, eq, ne } from 'drizzle-orm'
import { parseAllDocuments } from 'yaml'
import { db } from '../../db/index.js'
import { appScaling, applications } from '../../db/schema/applications.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { HOURS_PER_MONTH, loadCostRate, type CostRate } from '../k8s/cost.js'
import { listEnvironments } from '../applications/service.js'
import { changedFiles } from '../pipelines/path-filters.js'
import { driverForProject, loadProject, type CommitRef } from '../pipelines/service.js'
import { flattenExecutions, quantile, type RunLike } from './analysis.js'
import { getSettings } from './service.js'

/**
 * docs/CI_GAPS.md B4 — what a build costs, beside what the thing it builds
 * costs to RUN.
 *
 * CI tools stop at "this build took 6 minutes". The cost a pull request really
 * changes is usually the other one: a replica count, a CPU request. Three
 * figures, each from the row that owns it, each refusing to guess:
 *
 *  - **Build** — runner minutes × the workspace's `/ci` rate, against the
 *    median of recent default-branch builds. No rate set ⇒ minutes only.
 *  - **Running it** — the production environment's requested footprint
 *    (`app_scaling`: instances × per-instance requests), priced by the cluster's
 *    own `k8s_cost_rates`. Requests never set here ⇒ "not stated", not zero.
 *  - **This change** — Kubernetes manifests and compose files the change
 *    touches, read at the base and the head, `replicas × requests` summed per
 *    workload. That is "this PR adds 0.5 vCPU to production" — and it only says
 *    it when the files in the repository say it. A Helm template (`{{ }}`) is
 *    named and left unread; resources set on the platform (`app_scaling`)
 *    cannot be changed by a pull request, which the line says.
 */

const BASELINE_RUNS = 20
const MAX_MANIFESTS = 10
const GIB = 1024 ** 3
const MANIFEST = /\.(ya?ml)$/i
/** pipeline definitions are YAML too, and never a workload */
const NOT_A_MANIFEST = /(^|\/)(\.github|\.gitlab|\.ibrahim|\.circleci)\/|(^|\/)(\.gitlab-ci|bitbucket-pipelines|pnpm-lock|pnpm-workspace|\.pre-commit-config)\.ya?ml$/i

// ---- quantities ----------------------------------------------------------------------

/** `500m` → 0.5, `2` → 2; null for anything else */
export function parseCpu(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null
  const m = /^\s*([0-9.]+)\s*(m)?\s*$/.exec(raw)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? (m[2] ? n / 1000 : n) : null
}

const MEM_UNITS: Record<string, number> = {
  '': 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12,
  ki: 1024, mi: 1024 ** 2, gi: 1024 ** 3, ti: 1024 ** 4,
  b: 1, kb: 1e3, mb: 1e6, gb: 1e9,
}

/** Kubernetes / compose memory quantity → bytes; null for anything else */
export function parseMemory(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null
  const m = /^\s*([0-9.]+)\s*([a-zA-Z]{0,2})\s*$/.exec(raw)
  if (!m) return null
  const unit = MEM_UNITS[m[2]!.toLowerCase()]
  return unit === undefined ? null : Number(m[1]) * unit
}

export interface Footprint {
  cpu: number
  memoryBytes: number
  /** workloads that set a request at all */
  workloads: number
}

const empty = (): Footprint => ({ cpu: 0, memoryBytes: 0, workloads: 0 })

const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'ReplicaSet', 'Rollout'])

/**
 * The requested footprint a YAML file declares: Kubernetes workloads
 * (`replicas × Σ containers.resources.requests`) and compose services
 * (`deploy.replicas × deploy.resources.reservations`). Null when the text is
 * not YAML we can read; `templated` when it is a Helm template.
 */
export function manifestFootprint(text: string): Footprint | 'templated' | null {
  if (/\{\{[^}]*\}\}/.test(text)) return 'templated'
  let docs
  try {
    docs = parseAllDocuments(text)
  } catch {
    return null
  }
  const out = empty()
  for (const doc of Array.isArray(docs) ? docs : [docs]) {
    if (!('toJS' in doc) || doc.errors?.length) continue
    const v = doc.toJS() as Record<string, unknown> | null
    if (!v || typeof v !== 'object') continue
    if (typeof v.kind === 'string' && WORKLOAD_KINDS.has(v.kind)) {
      const spec = (v.spec ?? {}) as { replicas?: unknown; template?: { spec?: { containers?: unknown } } }
      const replicas = typeof spec.replicas === 'number' ? spec.replicas : 1
      const containers = Array.isArray(spec.template?.spec?.containers) ? spec.template.spec.containers : []
      let any = false
      for (const c of containers as Array<{ resources?: { requests?: { cpu?: unknown; memory?: unknown } } }>) {
        const cpu = parseCpu(c.resources?.requests?.cpu)
        const mem = parseMemory(c.resources?.requests?.memory)
        if (cpu !== null) out.cpu += cpu * replicas
        if (mem !== null) out.memoryBytes += mem * replicas
        any ||= cpu !== null || mem !== null
      }
      if (any) out.workloads++
    } else if (v.services && typeof v.services === 'object' && !Array.isArray(v.services)) {
      for (const svc of Object.values(v.services as Record<string, unknown>)) {
        const deploy = ((svc ?? {}) as { deploy?: { replicas?: unknown; resources?: { reservations?: { cpus?: unknown; memory?: unknown } } } }).deploy
        if (!deploy) continue
        const replicas = typeof deploy.replicas === 'number' ? deploy.replicas : 1
        const cpu = parseCpu(deploy.resources?.reservations?.cpus)
        const mem = parseMemory(deploy.resources?.reservations?.memory)
        if (cpu !== null) out.cpu += cpu * replicas
        if (mem !== null) out.memoryBytes += mem * replicas
        if (cpu !== null || mem !== null) out.workloads++
      }
    }
  }
  return out
}

export const monthlyOf = (cpu: number, memoryBytes: number, rate: CostRate | null): number | null =>
  rate ? Math.round((cpu * rate.costPerCoreHour + (memoryBytes / GIB) * rate.costPerGibHour) * HOURS_PER_MONTH * 100) / 100 : null

// ---- the answer ------------------------------------------------------------------------

export interface CostLine {
  tone: 'ok' | 'info' | 'warn'
  text: string
}

export interface BuildCost {
  runId: string
  currency: string
  build: {
    minutes: number
    cost: number | null
    baseline: { medianMinutes: number; runs: number; branch: string } | null
    deltaPct: number | null
  }
  runtime: {
    environment: string
    instances: string
    perInstance: { cpu: number | null; memoryMb: number | null } | null
    total: { cpu: number; memoryGib: number } | null
    monthly: number | null
    priced: 'rate' | 'none'
    note: string | null
  } | null
  change: {
    files: Array<{ path: string; before: { cpu: number; memoryGib: number } | null; after: { cpu: number; memoryGib: number } | null; note: string | null }>
    delta: { cpu: number; memoryGib: number }
    monthly: number | null
    note: string | null
  } | null
  lines: CostLine[]
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d
const money = (n: number, currency: string) => `${currency === 'USD' ? '$' : `${currency} `}${n.toFixed(2)}`
const signed = (n: number, unit: string) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${round(Math.abs(n))} ${unit}`
const runnerMinutes = (run: RunLike) => flattenExecutions([run]).reduce((m, e) => m + e.durationMs, 0) / 60_000

/** Pure — the sentences the build panel and the PR comment show. */
export function costLines(c: Omit<BuildCost, 'lines' | 'runId'>): CostLine[] {
  const out: CostLine[] = []
  const b = c.build
  const minutes = `${round(b.minutes, 1)} runner min`
  const price = b.cost !== null ? ` (${money(b.cost, c.currency)})` : ''
  if (b.baseline && b.deltaPct !== null) {
    const slower = b.deltaPct >= 25
    out.push({
      tone: slower ? 'warn' : 'info',
      text: `Build: ${minutes}${price} — ${b.deltaPct >= 0 ? '+' : ''}${b.deltaPct}% vs the ${b.baseline.branch} median of ${round(b.baseline.medianMinutes, 1)} min over ${b.baseline.runs} builds`,
    })
  } else {
    out.push({ tone: 'info', text: `Build: ${minutes}${price}${b.cost === null ? ' — set a cost per runner minute in CI health → Settings to price it' : ''}` })
  }
  if (c.change) {
    const d = c.change.delta
    if (d.cpu === 0 && d.memoryGib === 0) {
      out.push({ tone: 'ok', text: `Running it: this change touches workload manifests but not their requested CPU or memory${c.change.note ? ` (${c.change.note})` : ''}` })
    } else {
      const cost = c.change.monthly !== null ? ` — about ${c.change.monthly >= 0 ? '+' : '−'}${money(Math.abs(c.change.monthly), c.currency)}/month` : ' (not priced: no cost rate on the cluster)'
      out.push({
        tone: d.cpu > 0 || d.memoryGib > 0 ? 'warn' : 'ok',
        text: `Running it: this change ${d.cpu >= 0 && d.memoryGib >= 0 ? 'adds' : d.cpu <= 0 && d.memoryGib <= 0 ? 'removes' : 'changes'} ${signed(d.cpu, 'vCPU')} and ${signed(d.memoryGib, 'GiB')} of requests${cost}`,
      })
    }
  } else if (c.runtime) {
    const r = c.runtime
    const footprint = r.total ? `${round(r.total.cpu)} vCPU · ${round(r.total.memoryGib)} GiB requested` : 'requests not set on the platform'
    const cost = r.monthly !== null ? ` (~${money(r.monthly, c.currency)}/month)` : r.note ? ` — ${r.note}` : ''
    out.push({ tone: 'info', text: `Running it: ${r.environment} runs ${r.instances} instance${r.instances === '1' ? '' : 's'}, ${footprint}${cost}. No resource change in this build.` })
  }
  return out
}

function resourceFiles(files: string[]): string[] {
  return files.filter((f) => MANIFEST.test(f) && !NOT_A_MANIFEST.test(f) && /(k8s|kube|deploy|manifests?|charts?|helm|compose|kustomize|infra|ops)|docker-compose/i.test(f)).slice(0, MAX_MANIFESTS)
}

type RunRow = typeof pipelineRuns.$inferSelect

export async function buildCost(run: RunRow): Promise<BuildCost> {
  const settings = await getSettings(run.workspaceId)
  const project = await loadProject(run.workspaceId, run.projectId)
  const runLike = run as unknown as RunLike
  const commit = run.commit as CommitRef | null

  // ---- build minutes vs the default branch
  const minutes = runnerMinutes(runLike)
  const recent = await db
    .select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, run.projectId), eq(pipelineRuns.status, 'ready'), ne(pipelineRuns.id, run.id)))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(100)
  const baseRuns = recent.filter((r) => (r.commit as CommitRef | null)?.branch === project.defaultBranch && r.trigger !== 'pr').slice(0, BASELINE_RUNS)
  const median = quantile(baseRuns.map((r) => runnerMinutes(r as unknown as RunLike) * 1000), 0.5)
  const baseline = baseRuns.length >= 3 && median ? { medianMinutes: median / 1000, runs: baseRuns.length, branch: project.defaultBranch } : null
  const build: BuildCost['build'] = {
    minutes: round(minutes, 2),
    cost: settings.costPerMinute > 0 ? round(minutes * settings.costPerMinute) : null,
    baseline,
    deltaPct: baseline && baseline.medianMinutes > 0 ? Math.round(((minutes - baseline.medianMinutes) / baseline.medianMinutes) * 100) : null,
  }

  // ---- what production costs to run, and at what rate
  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.projectId, run.projectId), eq(applications.workspaceId, run.workspaceId)))
    .limit(1)
  let rate: CostRate | null = null
  let runtime: BuildCost['runtime'] = null
  if (app) {
    const envs = await listEnvironments(app.workspaceId, app.id)
    const env = envs.find((e) => e.slot === 'production') ?? envs[0]
    if (env) {
      const [cluster] = env.targetId
        ? await db
            .select({ id: k8sClusters.id })
            .from(k8sClusters)
            .where(and(eq(k8sClusters.workspaceId, run.workspaceId), eq(k8sClusters.deployTargetId, env.targetId)))
            .limit(1)
        : []
      rate = cluster ? await loadCostRate(cluster.id) : null
      const [scaling] = await db
        .select()
        .from(appScaling)
        .where(and(eq(appScaling.appId, app.id), eq(appScaling.environmentId, env.id)))
        .limit(1)
      const res = (scaling?.resources ?? null) as { cpuMillis?: number; memoryMb?: number } | null
      const count = scaling ? (scaling.autoscale ? scaling.minInstances : scaling.instances) : 1
      const instances = scaling?.autoscale ? `${scaling.minInstances}–${scaling.maxInstances}` : String(count)
      const cpu = typeof res?.cpuMillis === 'number' ? res.cpuMillis / 1000 : null
      const memoryMb = typeof res?.memoryMb === 'number' ? res.memoryMb : null
      const total = cpu !== null || memoryMb !== null ? { cpu: (cpu ?? 0) * count, memoryGib: ((memoryMb ?? 0) * count) / 1024 } : null
      runtime = {
        environment: env.name,
        instances,
        perInstance: res ? { cpu, memoryMb } : null,
        total: total ? { cpu: round(total.cpu), memoryGib: round(total.memoryGib) } : null,
        monthly: total ? monthlyOf(total.cpu, total.memoryGib * GIB, rate) : null,
        priced: rate ? 'rate' : 'none',
        note: !total
          ? null
          : !cluster
            ? 'not priced: production does not run on a connected Kubernetes cluster'
            : !rate
              ? 'not priced: set a cost rate on the cluster (Kubernetes → Infrastructure → Cost)'
              : scaling?.autoscale
                ? 'priced at the autoscaler minimum'
                : null,
      }
    }
  }

  // ---- what this change does to the declared footprint
  let change: BuildCost['change'] = null
  const base = commit?.compareBase
  if (commit?.sha && base) {
    let files = commit.changedFiles ?? null
    const driver = await driverForProject(project).catch(() => null)
    if (!files && driver) files = (await changedFiles(driver, project.repo, commit, base).catch(() => ({ files: null }))).files
    const manifests = files ? resourceFiles(files) : []
    if (driver && manifests.length) {
      const read = async (ref: string, path: string) => {
        const text = await driver.fetchFile(project.repo, ref, path).catch(() => null)
        return text === null ? null : manifestFootprint(text)
      }
      const rows: NonNullable<BuildCost['change']>['files'] = []
      const delta = { cpu: 0, memoryGib: 0 }
      const skipped: string[] = []
      for (const path of manifests) {
        const [before, after] = await Promise.all([read(base, path), read(commit.sha, path)])
        if (before === 'templated' || after === 'templated') {
          skipped.push(path)
          continue
        }
        const shape = (f: Footprint | null) => (f && f.workloads > 0 ? { cpu: round(f.cpu, 3), memoryGib: round(f.memoryBytes / GIB, 3) } : null)
        const b = shape(before)
        const a = shape(after)
        if (!b && !a) continue
        rows.push({ path, before: b, after: a, note: null })
        delta.cpu += (a?.cpu ?? 0) - (b?.cpu ?? 0)
        delta.memoryGib += (a?.memoryGib ?? 0) - (b?.memoryGib ?? 0)
      }
      if (rows.length || skipped.length) {
        change = {
          files: rows,
          delta: { cpu: round(delta.cpu, 3), memoryGib: round(delta.memoryGib, 3) },
          monthly: rows.length ? monthlyOf(delta.cpu, delta.memoryGib * GIB, rate) : null,
          note: skipped.length ? `${skipped.length} Helm template${skipped.length === 1 ? '' : 's'} not read: ${skipped.join(', ')}` : null,
        }
      }
    }
  }

  const answer = { currency: rate?.currency ?? settings.currency, build, runtime, change }
  return { runId: run.id, ...answer, lines: costLines(answer) }
}
