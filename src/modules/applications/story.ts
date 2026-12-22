import { and, desc, eq, gte, inArray, isNull, like, lte, or, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { appDeployApprovals, appDeployEvents, appFailures } from '../../db/schema/applications.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { deployments } from '../../db/schema/deployments.js'
import { auditLogs } from '../../db/schema/auth.js'
import { k8sClusterHealth, k8sOperations } from '../../db/schema/k8s.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { pentestFindings } from '../../db/schema/pentest.js'
import { pipelineRuns, projects, releases, scanRuns, testRuns } from '../../db/schema/pipelines.js'
import { pipelineCarries, scanReadiness, type ScanGate } from './safety-setup.js'
import { signingConfigured } from '../pipelines/signing.js'
import type { RangeKey } from '../observe/schemas.js'
import { RANGES } from '../observe/schemas.js'
import { listResources } from '../k8s/reader.js'
import { loadCluster } from '../k8s/service.js'
import { appMetrics, type AppMetrics } from './metrics.js'
import { appRelationSet, appServiceName, type AppRelation, type RelationSet } from './relations.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import { storageView, volumeLikesFor } from './storage.js'
import { assessResilience } from './resilience.js'

/**
 * docs/APPS.md — the application as one story: an overview that answers "what is
 * happening, what changed, what is affected, is it safe, where is the evidence",
 * and a timeline that puts commits, builds, scans, releases, deploys, canary
 * steps, load tests, alerts and security findings on one axis.
 *
 * Like the calendar, this is a READ over rows other modules own. Nothing here is
 * stored, so a sentence can never disagree with the row it describes. Every
 * statement carries an `EvidenceLink` — a typed pointer the frontend turns into a
 * route with the app, environment and time range already selected — rather than
 * a URL, because which page shows a deployment is the frontend's business.
 *
 * Correlation is worded as correlation. "Error rate rose after v2.14" is a
 * comparison of two windows either side of a deploy; it never says the deploy
 * caused it, and it is only said when both windows had traffic.
 */

export type Tone = 'ok' | 'info' | 'warn' | 'error' | 'deploy' | 'neutral'

export type EvidenceLink =
  | { to: 'build'; runId: string }
  | { to: 'release'; releaseId: string }
  | { to: 'deployment'; deploymentId: string }
  | { to: 'approvals' }
  | { to: 'failure'; failureId: string }
  | { to: 'metrics' }
  | { to: 'logs'; errorsOnly?: boolean }
  | { to: 'traces'; errorsOnly?: boolean }
  | { to: 'alert'; alertId: string }
  | { to: 'observe_service'; serviceId: string }
  | { to: 'load_test'; testId: string }
  | { to: 'load_test_run'; runId: string }
  | { to: 'security_target'; targetId: string }
  | { to: 'security_finding'; findingId: string; targetId: string }
  | { to: 'k8s_cluster'; clusterId: string; namespace?: string }
  | { to: 'k8s_workload'; clusterId: string; namespace: string; name: string }
  | { to: 'cloud_account'; accountId: string }
  | { to: 'cloudflare_zone'; zoneId: string; hostname?: string }
  | { to: 'domains' }
  | { to: 'ci' }
  /** docs/APP_STORAGE.md — the environment's disks (Scaling & storage) */
  | { to: 'storage' }
  /** R2 — the resilience card on Scaling & storage */
  | { to: 'scaling' }

// ---- the unified timeline ---------------------------------------------------------------------

export type StoryKind =
  | 'build'
  | 'tests'
  | 'scan'
  | 'release'
  | 'deploy'
  | 'canary'
  | 'approval'
  | 'failure'
  | 'load_test'
  | 'alert'
  | 'security'
  | 'k8s_operation'
  | 'k8s_event'
  | 'edge_change'
  | 'storage_change'

export interface StoryEntry {
  id: string
  at: string
  kind: StoryKind
  /** the sentence */
  title: string
  detail: string | null
  /** state, never kind — kind is the icon */
  tone: Tone
  environmentId: string | null
  version: string | null
  commitSha: string | null
  link: EvidenceLink | null
}

export interface StoryTimeline {
  from: string
  to: string
  entries: StoryEntry[]
  /** sources this timeline cannot include, named so their absence is not read as calm */
  gaps: string[]
  truncated: boolean
}

const PER_SOURCE = 200
const MAX_ENTRIES = 400

const runTone = (s: string): Tone =>
  s === 'ready' ? 'ok' : s === 'error' ? 'error' : s === 'canceled' ? 'neutral' : 'deploy'
const deployTone = (s: string): Tone =>
  s === 'healthy' ? 'ok' : s === 'failed' || s === 'unhealthy' ? 'error' : s === 'rolled_back' ? 'warn' : 'deploy'
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '')

interface CommitJson {
  sha?: string
  message?: string
  branch?: string | null
  author?: string
}

export async function appStory(
  app: ApplicationRow,
  envs: AppEnvironmentRow[],
  input: { from: string; to: string; environmentId?: string },
): Promise<StoryTimeline> {
  const { from, to } = input
  const gaps: string[] = [
    'Cloudflare changes made outside Ibrahim (in the Cloudflare dashboard or API) are not recorded, so only changes made here appear',
  ]
  const env = input.environmentId ? envs.find((e) => e.id === input.environmentId) : undefined
  const envBySlot = new Map(envs.map((e) => [e.slot as string, e]))
  const entries: StoryEntry[] = []
  let truncated = false
  const capped = <T>(rows: T[]): T[] => {
    if (rows.length >= PER_SOURCE) truncated = true
    return rows
  }
  const swallow = (name: string) => () => {
    gaps.push(`${name} could not be read`)
    return []
  }

  const relations = await appRelationSet(app, envs, { telemetry: false, ...(env ? { environmentId: env.id } : {}) })
  const observeIds = rel(relations, 'observe_service').map((r) => r.entity.id)
  const securityTargetIds = rel(relations, 'security_target').map((r) => r.entity.id)
  const loadTestIds = rel(relations, 'load_test').map((r) => r.entity.id)

  const [runs, tests, scans, rels, deps, events, failures, approvals, ltRuns, alertRows, findings] = await Promise.all([
    app.projectId
      ? db
          .select()
          .from(pipelineRuns)
          .where(and(eq(pipelineRuns.projectId, app.projectId), gte(pipelineRuns.createdAt, from), lte(pipelineRuns.createdAt, to)))
          .orderBy(desc(pipelineRuns.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Builds'))
      : Promise.resolve([]),
    app.projectId
      ? db
          .select()
          .from(testRuns)
          .where(and(eq(testRuns.projectId, app.projectId), gte(testRuns.createdAt, from), lte(testRuns.createdAt, to)))
          .orderBy(desc(testRuns.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Test results'))
      : Promise.resolve([]),
    app.projectId
      ? db
          .select({
            id: scanRuns.id,
            runId: scanRuns.runId,
            kind: scanRuns.kind,
            target: scanRuns.target,
            failOn: scanRuns.failOn,
            critical: scanRuns.critical,
            high: scanRuns.high,
            medium: scanRuns.medium,
            createdAt: scanRuns.createdAt,
          })
          .from(scanRuns)
          .where(and(eq(scanRuns.projectId, app.projectId), gte(scanRuns.createdAt, from), lte(scanRuns.createdAt, to)))
          .orderBy(desc(scanRuns.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Security scans'))
      : Promise.resolve([]),
    app.projectId
      ? db
          .select()
          .from(releases)
          .where(and(eq(releases.projectId, app.projectId), gte(releases.createdAt, from), lte(releases.createdAt, to)))
          .orderBy(desc(releases.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Releases'))
      : Promise.resolve([]),
    app.serviceId
      ? db
          .select()
          .from(deployments)
          .where(
            and(
              eq(deployments.serviceId, app.serviceId),
              eq(deployments.workspaceId, app.workspaceId),
              gte(deployments.createdAt, from),
              lte(deployments.createdAt, to),
              ...(env ? [eq(deployments.environment, env.slot)] : []),
            ),
          )
          .orderBy(desc(deployments.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Deployments'))
      : Promise.resolve([]),
    db
      .select()
      .from(appDeployEvents)
      .where(
        and(
          eq(appDeployEvents.appId, app.id),
          gte(appDeployEvents.at, from),
          lte(appDeployEvents.at, to),
          inArray(appDeployEvents.type, ['TrafficShifted', 'CanaryAnalysis']),
        ),
      )
      .orderBy(desc(appDeployEvents.at))
      .limit(PER_SOURCE)
      .catch(swallow('Canary steps')),
    db
      .select()
      .from(appFailures)
      .where(
        and(
          eq(appFailures.workspaceId, app.workspaceId),
          eq(appFailures.appId, app.id),
          gte(appFailures.createdAt, from),
          lte(appFailures.createdAt, to),
          ...(env ? [or(eq(appFailures.environmentId, env.id), isNull(appFailures.environmentId))!] : []),
        ),
      )
      .orderBy(desc(appFailures.createdAt))
      .limit(PER_SOURCE)
      .catch(swallow('Failure explanations')),
    db
      .select()
      .from(appDeployApprovals)
      .where(
        and(
          eq(appDeployApprovals.workspaceId, app.workspaceId),
          eq(appDeployApprovals.appId, app.id),
          gte(appDeployApprovals.createdAt, from),
          lte(appDeployApprovals.createdAt, to),
          ...(env ? [eq(appDeployApprovals.environmentId, env.id)] : []),
        ),
      )
      .orderBy(desc(appDeployApprovals.createdAt))
      .limit(PER_SOURCE)
      .catch(swallow('Approvals')),
    loadTestIds.length
      ? db
          .select({
            id: loadTestRuns.id,
            testId: loadTestRuns.testId,
            testName: loadTestRuns.testName,
            number: loadTestRuns.number,
            status: loadTestRuns.status,
            summary: loadTestRuns.summary,
            thresholds: loadTestRuns.thresholds,
            environment: sql<string | null>`${loadTestRuns.definition} ->> 'environment'`,
            startedAt: loadTestRuns.startedAt,
            finishedAt: loadTestRuns.finishedAt,
            createdAt: loadTestRuns.createdAt,
          })
          .from(loadTestRuns)
          .where(
            and(
              eq(loadTestRuns.workspaceId, app.workspaceId),
              inArray(loadTestRuns.testId, loadTestIds),
              gte(loadTestRuns.createdAt, from),
              lte(loadTestRuns.createdAt, to),
            ),
          )
          .orderBy(desc(loadTestRuns.createdAt))
          .limit(PER_SOURCE)
          .catch(swallow('Load test runs'))
      : Promise.resolve([]),
    linkedAlerts(app.workspaceId, observeIds, { from, to }).catch(swallow('Alerts')),
    securityTargetIds.length
      ? db
          .select({
            id: pentestFindings.id,
            targetId: pentestFindings.targetId,
            title: pentestFindings.title,
            severity: pentestFindings.severity,
            status: pentestFindings.status,
            firstSeenAt: pentestFindings.firstSeenAt,
          })
          .from(pentestFindings)
          .where(
            and(
              eq(pentestFindings.workspaceId, app.workspaceId),
              inArray(pentestFindings.targetId, securityTargetIds),
              gte(pentestFindings.firstSeenAt, from),
              lte(pentestFindings.firstSeenAt, to),
            ),
          )
          .orderBy(desc(pentestFindings.firstSeenAt))
          .limit(PER_SOURCE)
          .catch(swallow('Security findings'))
      : Promise.resolve([]),
  ])

  // a build is shown once, at its finish if it finished — a start and a finish of
  // the same build read as two events where people see one
  for (const run of capped(runs)) {
    const commit = (run.commit ?? {}) as CommitJson
    const done = run.status === 'ready' || run.status === 'error' || run.status === 'canceled'
    const verb = run.status === 'ready' ? 'passed' : run.status === 'error' ? 'failed' : run.status === 'canceled' ? 'was canceled' : 'is running'
    entries.push({
      id: `build:${run.id}`,
      at: done ? (run.finishedAt ?? run.createdAt) : (run.startedAt ?? run.createdAt),
      kind: 'build',
      title: `Build #${run.number} ${verb}`,
      detail: commit.message ? `${short(commit.sha)} ${commit.message.split('\n')[0]}` : null,
      tone: runTone(run.status),
      environmentId: run.environment ? (envBySlot.get(run.environment)?.id ?? null) : null,
      version: null,
      commitSha: commit.sha ?? null,
      link: { to: 'build', runId: run.id },
    })
  }

  for (const t of capped(tests)) {
    entries.push({
      id: `tests:${t.id}`,
      at: t.createdAt,
      kind: 'tests',
      title: t.failed > 0 ? `${t.failed} of ${t.total} tests failed` : `${t.passed} tests passed`,
      detail: t.stepName,
      tone: t.failed > 0 ? 'error' : 'ok',
      environmentId: null,
      version: null,
      commitSha: null,
      link: { to: 'build', runId: t.runId },
    })
  }

  for (const s of capped(scans)) {
    const serious = s.critical + s.high
    entries.push({
      id: `scan:${s.id}`,
      at: s.createdAt,
      kind: 'scan',
      title:
        serious > 0
          ? `Security scan (${s.kind}) found ${s.critical} critical and ${s.high} high`
          : `Security scan (${s.kind}) found nothing high or critical`,
      detail: s.medium > 0 ? `${s.medium} medium · gate at ${s.failOn}` : `gate at ${s.failOn}`,
      tone: s.critical > 0 ? 'error' : serious > 0 ? 'warn' : 'ok',
      environmentId: null,
      version: null,
      commitSha: null,
      link: { to: 'build', runId: s.runId },
    })
  }

  for (const r of capped(rels)) {
    entries.push({
      id: `release:${r.id}`,
      at: r.createdAt,
      kind: 'release',
      title: r.signature ? `${r.version} released and signed` : `${r.version} released`,
      detail: r.imageDigest ? `${r.imageDigest.slice(0, 19)}…` : short(r.commitSha) || null,
      tone: r.status === 'revoked' ? 'warn' : 'info',
      environmentId: null,
      version: r.version,
      commitSha: r.commitSha,
      link: { to: 'release', releaseId: r.id },
    })
  }

  for (const d of capped(deps)) {
    const envRow = envBySlot.get(d.environment)
    const where = envRow?.name ?? d.environment
    const title =
      d.status === 'healthy'
        ? `${d.version} deployed to ${where}`
        : d.status === 'failed'
          ? `${d.version} failed to deploy to ${where}`
          : d.status === 'unhealthy'
            ? `${d.version} went unhealthy in ${where}`
            : d.status === 'rolled_back'
              ? `${d.version} was rolled back in ${where}`
              : `${d.version} deploying to ${where}`
    entries.push({
      id: `deploy:${d.id}`,
      at: d.finishedAt ?? d.startedAt ?? d.createdAt,
      kind: 'deploy',
      title,
      detail: d.error ?? (d.strategy !== 'rolling' ? `${d.strategy} rollout` : null),
      tone: deployTone(d.status),
      environmentId: envRow?.id ?? null,
      version: d.version,
      commitSha: d.commitSha || null,
      link: { to: 'deployment', deploymentId: d.id },
    })
  }

  for (const e of capped(events)) {
    if (env && e.environmentId && e.environmentId !== env.id) continue
    const data = (e.data ?? {}) as { weightPct?: number; outcome?: string }
    entries.push({
      id: `canary:${e.id}`,
      at: e.at,
      kind: 'canary',
      title:
        e.type === 'TrafficShifted'
          ? `Canary at ${data.weightPct ?? '?'}% of traffic`
          : `Canary analysis ${data.outcome === 'pass' ? 'passed' : data.outcome === 'fail' ? 'failed' : 'was inconclusive'}`,
      detail: e.message || null,
      tone: e.status === 'failed' ? 'error' : e.status === 'success' ? 'ok' : 'deploy',
      environmentId: e.environmentId,
      version: null,
      commitSha: null,
      link: e.deploymentId ? { to: 'deployment', deploymentId: e.deploymentId } : null,
    })
  }

  for (const f of capped(failures)) {
    entries.push({
      id: `failure:${f.id}`,
      at: f.createdAt,
      kind: 'failure',
      title: f.what,
      detail: f.resolvedAt ? 'resolved' : f.why || null,
      tone: f.resolvedAt ? 'neutral' : 'error',
      environmentId: f.environmentId,
      version: null,
      commitSha: null,
      link: { to: 'failure', failureId: f.id },
    })
  }

  for (const a of capped(approvals)) {
    const envName = envs.find((x) => x.id === a.environmentId)?.name ?? 'an environment'
    entries.push({
      id: `approval:${a.id}`,
      at: a.decidedAt ?? a.createdAt,
      kind: 'approval',
      title:
        a.status === 'approved'
          ? `Release to ${envName} approved`
          : a.status === 'rejected'
            ? `Release to ${envName} rejected`
            : `Release to ${envName} waiting for approval`,
      detail: a.reason || (a.commitSha ? short(a.commitSha) : null),
      tone: a.status === 'approved' ? 'ok' : a.status === 'rejected' ? 'warn' : 'info',
      environmentId: a.environmentId,
      version: null,
      commitSha: a.commitSha || null,
      link: { to: 'approvals' },
    })
  }

  for (const run of capped(ltRuns)) {
    const verdict = loadVerdict(run.status, run.thresholds)
    const tested = deployedAt(deps, run.environment, run.startedAt ?? run.createdAt)
    entries.push({
      id: `load:${run.id}`,
      at: run.finishedAt ?? run.startedAt ?? run.createdAt,
      kind: 'load_test',
      title: `Load test "${run.testName}" #${run.number} ${verdict.word}`,
      detail: [
        loadFigures(run.summary as LoadSummary | null),
        tested ? `against ${tested.version} in ${run.environment}` : run.environment ? `in ${run.environment}` : null,
      ]
        .filter(Boolean)
        .join(' · ') || null,
      tone: verdict.tone,
      environmentId: run.environment ? (envBySlot.get(slotOf(run.environment))?.id ?? null) : null,
      version: tested?.version ?? null,
      commitSha: null,
      link: { to: 'load_test_run', runId: run.id },
    })
  }

  for (const a of capped(alertRows)) {
    entries.push({
      id: `alert:${a.id}`,
      at: a.triggeredAt,
      kind: 'alert',
      title: `Alert "${a.ruleName}" fired`,
      detail: a.resolvedAt ? `resolved ${a.resolvedAt}` : a.status === 'acknowledged' ? 'acknowledged, still firing' : 'still firing',
      tone: a.resolvedAt ? 'neutral' : a.severity === 'critical' ? 'error' : 'warn',
      environmentId: null,
      version: null,
      commitSha: null,
      link: { to: 'alert', alertId: a.id },
    })
  }

  for (const f of capped(findings)) {
    entries.push({
      id: `finding:${f.id}`,
      at: f.firstSeenAt,
      kind: 'security',
      title: `New ${f.severity} security finding: ${f.title}`,
      detail: f.status,
      tone: f.status !== 'open' ? 'neutral' : f.severity === 'critical' || f.severity === 'high' ? 'error' : 'warn',
      environmentId: null,
      version: null,
      commitSha: null,
      link: { to: 'security_finding', findingId: f.id, targetId: f.targetId },
    })
  }

  // ---- runtime + edge changes: k8s actions taken here, live k8s warnings, Cloudflare changes made here
  const [k8sOps, k8sWarnings, edgeChanges, storageChanges] = await Promise.all([
    k8sOperationEntries(app.workspaceId, relations, { from, to }).catch(swallow('Kubernetes operations')),
    k8sWarningEntries(app.workspaceId, relations, { from, to }, gaps),
    edgeChangeEntries(app.workspaceId, relations, { from, to }).catch(swallow('Cloudflare changes')),
    storageChangeEntries(app, { from, to }).catch(swallow('Disk changes')),
  ])
  entries.push(...capped(k8sOps), ...capped(k8sWarnings), ...capped(edgeChanges), ...capped(storageChanges))

  entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  if (entries.length > MAX_ENTRIES) truncated = true
  return { from, to, entries: entries.slice(0, MAX_ENTRIES), gaps: [...new Set(gaps)], truncated }
}

// ---- runtime + edge sources ------------------------------------------------------------------

/** The Deployment this app runs as, per environment — the k8s coordinates every k8s source needs. */
function workloadsOf(set: RelationSet): Array<{ clusterId: string; namespace: string; name: string; environmentId: string | null }> {
  return rel(set, 'k8s_workload').flatMap((w) =>
    w.entity.ref.clusterId
      ? [{ clusterId: w.entity.ref.clusterId, namespace: w.entity.ref.namespace ?? '', name: w.entity.name, environmentId: w.environmentId }]
      : [],
  )
}

/** A pod or ReplicaSet the Deployment owns is named `<deployment>-<hash>[-<suffix>]`. */
const ownedBy = (objectName: string, workload: string) => objectName === workload || objectName.startsWith(`${workload}-`)

const VERB_LABEL: Record<string, string> = {
  restart: 'restarted',
  scale: 'scaled',
  'rollout-undo': 'rolled back to its previous revision',
  delete: 'deleted',
  drain: 'drained',
  cordon: 'cordoned',
  uncordon: 'uncordoned',
  'trigger-cronjob': 'triggered',
  'edit-configmap': 'configuration edited',
  apply: 'changed by a manifest apply',
}

/** Actions taken on this app's workload through Ibrahim — `k8s_operations` keeps every one. */
async function k8sOperationEntries(
  workspaceId: string,
  set: RelationSet,
  window: { from: string; to: string },
): Promise<StoryEntry[]> {
  const workloads = workloadsOf(set)
  if (!workloads.length) return []
  const out: StoryEntry[] = []
  for (const w of workloads) {
    const rows = await db
      .select()
      .from(k8sOperations)
      .where(
        and(
          eq(k8sOperations.workspaceId, workspaceId),
          eq(k8sOperations.clusterId, w.clusterId),
          eq(k8sOperations.namespace, w.namespace),
          gte(k8sOperations.createdAt, window.from),
          lte(k8sOperations.createdAt, window.to),
          or(eq(k8sOperations.name, w.name), like(k8sOperations.name, `${w.name}-%`))!,
        ),
      )
      .orderBy(desc(k8sOperations.createdAt))
      .limit(PER_SOURCE)
    for (const op of rows) {
      const result = (op.result ?? {}) as { replicas?: number }
      const verb = VERB_LABEL[op.verb] ?? op.verb
      out.push({
        id: `k8sop:${op.id}`,
        at: op.createdAt,
        kind: 'k8s_operation',
        title:
          op.status === 'failed'
            ? `Kubernetes ${op.verb} on ${op.name || w.name} failed`
            : `${op.name || w.name} ${verb}${op.verb === 'scale' && result.replicas != null ? ` to ${result.replicas}` : ''}`,
        detail: op.error ?? `${op.actorType === 'user' ? 'by a person' : `by a ${op.actorType}`} · ${op.kind || 'workload'} in ${op.namespace}`,
        tone: op.status === 'failed' ? 'error' : 'info',
        environmentId: w.environmentId,
        version: null,
        commitSha: null,
        link: { to: 'k8s_workload', clusterId: w.clusterId, namespace: w.namespace, name: w.name },
      })
    }
  }
  return out
}

/**
 * Warning events from the cluster, read live. A cluster keeps events for about an
 * hour, so this only covers a window that reaches into the last hour — and it says
 * so, because an empty stretch further back means "not kept", not "nothing went wrong".
 */
const K8S_EVENT_TIMEOUT_MS = 4000
const K8S_EVENT_HORIZON_MS = 60 * 60_000

async function k8sWarningEntries(
  workspaceId: string,
  set: RelationSet,
  window: { from: string; to: string },
  gaps: string[],
): Promise<StoryEntry[]> {
  const workloads = workloadsOf(set)
  if (!workloads.length) return []
  const horizon = Date.now() - K8S_EVENT_HORIZON_MS
  if (Date.parse(window.to) < horizon) {
    gaps.push('Kubernetes warnings are only kept by the cluster for about an hour, so this window shows none')
    return []
  }
  gaps.push('Kubernetes warnings cover the last hour only — the cluster does not keep older events')
  const out: StoryEntry[] = []
  for (const w of workloads) {
    try {
      const cluster = await loadCluster(workspaceId, w.clusterId)
      const res = await withTimeout(
        listResources(cluster, 'events', { namespace: w.namespace, limit: 500, fieldSelector: 'type=Warning' }),
        K8S_EVENT_TIMEOUT_MS,
      )
      for (const ev of res.items) {
        const d = ev.detail as {
          reason?: string | null
          message?: string | null
          count?: number
          lastTimestamp?: string | null
          involvedObject?: { kind?: string | null; name?: string | null }
        }
        const objectName = d.involvedObject?.name ?? ''
        if (!ownedBy(objectName, w.name)) continue
        const at = d.lastTimestamp ?? ev.createdAt
        if (!at || at < window.from || at > window.to) continue
        out.push({
          id: `k8sev:${ev.uid}`,
          at,
          kind: 'k8s_event',
          title: `${d.reason ?? 'Warning'} on ${d.involvedObject?.kind?.toLowerCase() ?? 'object'} ${objectName}${(d.count ?? 1) > 1 ? ` (${d.count}×)` : ''}`,
          detail: d.message ?? null,
          tone: /OOM|BackOff|Failed|Unhealthy|Evicted/i.test(d.reason ?? '') ? 'error' : 'warn',
          environmentId: w.environmentId,
          version: null,
          commitSha: null,
          link: { to: 'k8s_workload', clusterId: w.clusterId, namespace: w.namespace, name: w.name },
        })
      }
    } catch {
      gaps.push(`Kubernetes warnings for ${w.namespace}/${w.name} could not be read from the cluster`)
    }
  }
  return out
}

const EDGE_ACTION_LABEL: Record<string, string> = {
  'cloudflare.dns.create': 'DNS record added',
  'cloudflare.dns.update': 'DNS record changed',
  'cloudflare.dns.delete': 'DNS record deleted',
  'cloudflare.settings.update': 'Zone settings changed',
  'cloudflare.cache.purge': 'Cache purged',
  'cloudflare.firewall.replace_phase': 'Firewall rules replaced',
  'cloudflare.firewall.patch_rule': 'Firewall rule changed',
  'cloudflare.access_rule.create': 'IP access rule added',
  'cloudflare.access_rule.delete': 'IP access rule removed',
}

/**
 * Cloudflare changes made through Ibrahim, from the audit log — every Cloudflare
 * write records its zone. A DNS change that names another hostname in a shared
 * zone is somebody else's site and is left out; zone-wide changes (settings,
 * firewall, purge) reach this app and are kept.
 */
async function edgeChangeEntries(
  workspaceId: string,
  set: RelationSet,
  window: { from: string; to: string },
): Promise<StoryEntry[]> {
  const zones = rel(set, 'cloudflare_zone')
  if (!zones.length) return []
  const zoneIds = [...new Set(zones.map((z) => z.entity.id))]
  const hosts = new Set(rel(set, 'hostname').map((h) => (h.entity.ref.domain ?? h.entity.name).toLowerCase()))
  const rows = await db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.workspaceId, workspaceId),
        like(auditLogs.action, 'cloudflare.%'),
        gte(auditLogs.createdAt, window.from),
        lte(auditLogs.createdAt, window.to),
        inArray(sql`${auditLogs.metadata} ->> 'zoneId'`, zoneIds),
      ),
    )
    .orderBy(desc(auditLogs.createdAt))
    .limit(PER_SOURCE)
  const out: StoryEntry[] = []
  for (const row of rows) {
    const meta = (row.metadata ?? {}) as { zoneId?: string; name?: string; scope?: string; count?: number; changed?: unknown }
    const name = typeof meta.name === 'string' ? meta.name.toLowerCase() : null
    if (row.action.startsWith('cloudflare.dns.') && name && !hosts.has(name)) continue
    const zone = zones.find((z) => z.entity.id === meta.zoneId)
    out.push({
      id: `edge:${row.id}`,
      at: row.createdAt,
      kind: 'edge_change',
      title: `${EDGE_ACTION_LABEL[row.action] ?? row.action.replace(/^cloudflare\./, '').replace(/[._]/g, ' ')}${name ? ` for ${name}` : ''}`,
      detail: [
        zone ? `zone of ${zone.entity.ref.hostname ?? zone.entity.name}` : null,
        row.action === 'cloudflare.cache.purge' && meta.scope ? `${meta.scope}${meta.count != null ? ` · ${meta.count}` : ''}` : null,
      ]
        .filter(Boolean)
        .join(' · ') || null,
      tone: row.action.endsWith('.delete') || row.action.includes('firewall') ? 'warn' : 'info',
      environmentId: zone?.environmentId ?? null,
      version: null,
      commitSha: null,
      link: meta.zoneId ? { to: 'cloudflare_zone', zoneId: meta.zoneId, ...(zone?.entity.ref.hostname ? { hostname: zone.entity.ref.hostname } : {}) } : null,
    })
  }
  return out
}

/**
 * docs/APP_STORAGE.md S3 — disk changes made here, from the audit log. What the
 * cluster did with them (created, grown, failed to mount) is in the deploy that
 * applied them and in the live Kubernetes warnings, so it is not repeated here.
 */
async function storageChangeEntries(app: ApplicationRow, window: { from: string; to: string }): Promise<StoryEntry[]> {
  const rows = await db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.workspaceId, app.workspaceId),
        eq(auditLogs.resourceType, 'application'),
        eq(auditLogs.resourceId, app.id),
        like(auditLogs.action, 'app_volume.%'),
        gte(auditLogs.createdAt, window.from),
        lte(auditLogs.createdAt, window.to),
      ),
    )
    .orderBy(desc(auditLogs.createdAt))
    .limit(PER_SOURCE)
  return rows.map((row) => {
    const m = (row.metadata ?? {}) as {
      volume?: string
      environment?: string
      environmentId?: string
      mountPath?: string
      sizeGb?: number
      previousSizeGb?: number | null
      accessMode?: string
    }
    const name = m.volume ?? 'a disk'
    const where = m.environment ? ` on ${m.environment}` : ''
    const title =
      row.action === 'app_volume.create'
        ? `Disk ${name} added${where}`
        : row.action === 'app_volume.update'
          ? m.previousSizeGb != null && m.sizeGb != null && m.sizeGb > m.previousSizeGb
            ? `Disk ${name} grown from ${m.previousSizeGb} GB to ${m.sizeGb} GB${where}`
            : `Disk ${name} changed${where}`
          : row.action === 'app_volume.detach'
            ? `Disk ${name} detached${where} — data kept`
            : row.action === 'app_volume.delete_data'
              ? `Disk ${name}'s data deleted${where}`
              : `${row.action.replace(/^app_volume\./, 'Disk ').replace(/_/g, ' ')} ${name}`
    return {
      id: `storage:${row.id}`,
      at: row.createdAt,
      kind: 'storage_change' as const,
      title,
      detail:
        row.action === 'app_volume.create' || row.action === 'app_volume.update'
          ? [m.sizeGb != null ? `${m.sizeGb} GB` : null, m.mountPath ? `at ${m.mountPath}` : null, m.accessMode === 'ReadWriteMany' ? 'shared' : m.accessMode ? 'single node' : null]
              .filter(Boolean)
              .join(' · ') || null
          : null,
      tone: row.action === 'app_volume.delete_data' ? ('warn' as const) : ('info' as const),
      environmentId: m.environmentId ?? null,
      version: null,
      commitSha: null,
      link: { to: 'storage' as const },
    }
  })
}

const rel = (set: RelationSet, type: AppRelation['entity']['type']) => set.relations.filter((r) => r.entity.type === type)

/** observe's `dev` monitors alongside staging; a load test says `development` */
const slotOf = (env: string) => (env === 'development' ? 'dev' : env)

type DeployRow = typeof deployments.$inferSelect

/** Which deployment was live in an environment at a moment — correlation by time, not a stamp. */
function deployedAt(deps: DeployRow[], environment: string | null, at: string): DeployRow | null {
  if (!environment) return null
  const slot = slotOf(environment)
  return (
    deps
      .filter((d) => d.environment === slot && d.status === 'healthy' && (d.finishedAt ?? d.createdAt) <= at)
      .sort((a, b) => ((a.finishedAt ?? a.createdAt) < (b.finishedAt ?? b.createdAt) ? 1 : -1))[0] ?? null
  )
}

interface LoadSummary {
  rps?: number
  failedRate?: number
  latency?: { p95?: number | null }
}

const loadFigures = (s: LoadSummary | null): string | null => {
  if (!s) return null
  const parts: string[] = []
  if (s.latency?.p95 != null) parts.push(`p95 ${Math.round(s.latency.p95)} ms`)
  if (s.failedRate != null) parts.push(`${(s.failedRate * 100).toFixed(1)}% failed`)
  if (s.rps != null) parts.push(`${Math.round(s.rps)} req/s`)
  return parts.join(' · ') || null
}

function loadVerdict(status: string, thresholds: unknown): { word: string; tone: Tone; passed: boolean | null } {
  const list = Array.isArray(thresholds) ? (thresholds as Array<{ ok?: boolean }>) : []
  const failedThreshold = list.some((t) => t.ok === false)
  if (status === 'queued' || status === 'running' || status === 'starting') return { word: 'is running', tone: 'deploy', passed: null }
  if (status === 'canceled' || status === 'cancelled') return { word: 'was canceled', tone: 'neutral', passed: null }
  if (status === 'failed' || status === 'error' || failedThreshold) return { word: 'failed', tone: 'error', passed: false }
  return { word: 'passed', tone: 'ok', passed: true }
}

/** Alerts on rules that watch one of this app's observe services. */
async function linkedAlerts(workspaceId: string, observeIds: string[], window: { from: string; to: string } | null) {
  if (!observeIds.length) return []
  const rows = await db
    .select({
      id: alerts.id,
      ruleId: alerts.ruleId,
      ruleName: alertRules.name,
      status: alerts.status,
      severity: alerts.severity,
      triggeredAt: alerts.triggeredAt,
      resolvedAt: alerts.resolvedAt,
    })
    .from(alerts)
    .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(
      and(
        eq(alerts.workspaceId, workspaceId),
        inArray(sql`${alertRules.condition} ->> 'serviceId'`, observeIds),
        ...(window
          ? [lte(alerts.triggeredAt, window.to), or(isNull(alerts.resolvedAt), gte(alerts.resolvedAt, window.from))!]
          : [isNull(alerts.resolvedAt)]),
      ),
    )
    .orderBy(desc(alerts.triggeredAt))
    .limit(PER_SOURCE)
  return rows
}

// ---- the decision overview --------------------------------------------------------------------

export type Verdict = 'healthy' | 'attention' | 'failing' | 'not_deployed'

export interface OverviewFinding {
  id: string
  area: 'health' | 'delivery' | 'security' | 'performance' | 'runtime' | 'edge'
  severity: 'error' | 'warn' | 'info'
  title: string
  evidence: string | null
  link: EvidenceLink | null
}

export interface ConfidenceItem {
  id: 'ci' | 'tests' | 'scan' | 'signature' | 'load_test' | 'canary' | 'rollback'
  label: string
  state: 'pass' | 'fail' | 'warn' | 'running' | 'unknown'
  detail: string
  link: EvidenceLink | null
  /**
   * Release readiness setup (`safety-setup.ts`) — present on the Tests and Security gate
   * rows while the live release lacks the evidence. `configured`: the stored pipeline
   * already produces it, so what is missing is a new release, not a change.
   */
  setup?: {
    check: 'tests' | 'scan' | 'signature' | 'load_test'
    configured: boolean | null
    /** scan only — the stored pipeline's strictest scan (`none` = reports only) */
    gate?: ScanGate | null
    /** scan only — recent builds would all have passed this stricter level (phase 3) */
    suggest?: { level: 'high' | 'critical'; reason: string } | null
  } | null
}

export interface RuntimeFacet {
  label: string
  tone: Tone
  /** one sentence */
  summary: string
  link: EvidenceLink | null
}

export interface MapNode {
  id: string
  kind: 'visitor' | 'edge' | 'hostname' | 'router' | 'app' | 'workload' | 'cluster' | 'dependency'
  label: string
  tone: Tone
  /** the one important fact */
  fact: string
  link: EvidenceLink | null
}

export interface Recommendation {
  id: string
  title: string
  reason: string
  link: EvidenceLink | null
  /** a safe action the page can offer directly */
  /** `fromDeploymentId` is what POST /deployments/:id/rollback is called on; it lands on `toVersion` */
  action: { kind: 'rollback'; fromDeploymentId: string; toVersion: string } | null
}

export interface AppOverview {
  environmentId: string | null
  environmentName: string | null
  generatedAt: string
  verdict: Verdict
  headline: string
  live: {
    deploymentId: string
    version: string
    commitSha: string | null
    releaseId: string | null
    deployedAt: string
  } | null
  /** what Roll back would go back to */
  rollback: { deploymentId: string; version: string } | null
  attention: OverviewFinding[]
  confidence: ConfidenceItem[]
  runtime: { kubernetes: RuntimeFacet | null; cloud: RuntimeFacet | null; edge: RuntimeFacet | null }
  map: { nodes: MapNode[]; edges: Array<{ from: string; to: string }> }
  recommendations: Recommendation[]
  /** when each source was last observed, so "healthy" is never older than it looks */
  freshness: Array<{ source: string; observedAt: string | null }>
  relations: AppRelation[]
  gaps: string[]
}

const ago = (iso: string, now: number): string => {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`
  return `${Math.round(h / 24)} days ago`
}

/** The overview is a page somebody is waiting on: a slow metrics store becomes a gap, not a spinner. */
const METRICS_TIMEOUT_MS = 4000

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

const pct = (n: number) => `${n < 1 ? n.toFixed(2) : n.toFixed(1)}%`

/** Sum a series over [from, to). A window with no points is `null`, never 0. */
function sumWindow(points: Array<{ time: string; value: number | null }>, from: number, to: number): number | null {
  let total = 0
  let seen = false
  for (const p of points) {
    const t = Date.parse(p.time)
    if (t < from || t >= to || p.value == null) continue
    total += p.value
    seen = true
  }
  return seen ? total : null
}

/** Error rate either side of a moment, from the probe's requests/errors series. */
export function errorRateAround(
  metrics: Pick<AppMetrics, 'series'> | null,
  at: number,
  now: number,
): { before: number; after: number } | null {
  if (!metrics) return null
  const req = metrics.series.requests
  const err = metrics.series.errors
  const span = Math.min(now - at, 60 * 60_000)
  if (span < 5 * 60_000) return null
  const reqBefore = sumWindow(req, at - span, at)
  const reqAfter = sumWindow(req, at, now)
  const errBefore = sumWindow(err, at - span, at)
  const errAfter = sumWindow(err, at, now)
  if (!reqBefore || !reqAfter || errBefore == null || errAfter == null) return null
  return { before: (errBefore / reqBefore) * 100, after: (errAfter / reqAfter) * 100 }
}

export async function appOverview(
  app: ApplicationRow,
  envs: AppEnvironmentRow[],
  input: { environmentId?: string; range?: RangeKey },
): Promise<AppOverview> {
  const now = Date.now()
  const env = (input.environmentId ? envs.find((e) => e.id === input.environmentId) : undefined) ??
    envs.find((e) => e.slot === 'production') ??
    envs[0]
  const generatedAt = new Date(now).toISOString()
  const gaps: string[] = []
  const freshness: AppOverview['freshness'] = []

  const relationSet = await appRelationSet(app, envs, env ? { environmentId: env.id } : {})
  gaps.push(...relationSet.gaps)
  const relations = relationSet.relations

  const empty: AppOverview = {
    environmentId: env?.id ?? null,
    environmentName: env?.name ?? null,
    generatedAt,
    verdict: 'not_deployed',
    headline: 'Nothing has been deployed yet.',
    live: null,
    rollback: null,
    attention: [],
    confidence: [],
    runtime: { kubernetes: null, cloud: null, edge: null },
    map: { nodes: [], edges: [] },
    recommendations: [],
    freshness,
    relations,
    gaps,
  }
  if (!env) return empty

  const range: RangeKey = input.range ?? '6h'
  const [deps, metrics, latestRun] = await Promise.all([
    app.serviceId
      ? db
          .select()
          .from(deployments)
          .where(
            and(
              eq(deployments.serviceId, app.serviceId),
              eq(deployments.workspaceId, app.workspaceId),
              eq(deployments.environment, env.slot),
            ),
          )
          .orderBy(desc(deployments.createdAt))
          .limit(50)
      : Promise.resolve([] as DeployRow[]),
    withTimeout(appMetrics(app, env, range), METRICS_TIMEOUT_MS).catch(() => {
      gaps.push('Runtime metrics could not be read in time, so error rate and restarts are not judged')
      return null
    }),
    app.projectId
      ? db
          .select()
          .from(pipelineRuns)
          .where(eq(pipelineRuns.projectId, app.projectId))
          .orderBy(desc(pipelineRuns.createdAt))
          .limit(1)
          .then((r) => r[0] ?? null)
          .catch(() => null)
      : Promise.resolve(null),
  ])

  const live = deps.find((d) => d.status === 'healthy') ?? null
  const previous = live ? (deps.find((d) => d.status === 'healthy' && d.id !== live.id && d.version !== live.version) ?? null) : null
  const latest = deps[0] ?? null
  const attention: OverviewFinding[] = []
  const recommendations: Recommendation[] = []

  const releaseIds = [live?.releaseId, latest?.releaseId].filter((x): x is string => !!x)
  const releaseRows = releaseIds.length
    ? await db.select().from(releases).where(inArray(releases.id, releaseIds)).catch(() => [])
    : []
  const liveRelease = releaseRows.find((r) => r.id === live?.releaseId) ?? null

  if (live) freshness.push({ source: 'Deployments', observedAt: live.finishedAt ?? live.createdAt })

  // ---- health: the newest attempt, error rate either side of the live deploy, restarts
  if (latest && latest.id !== live?.id && (latest.status === 'failed' || latest.status === 'unhealthy')) {
    attention.push({
      id: 'latest-failed',
      area: 'delivery',
      severity: live ? 'warn' : 'error',
      title: live
        ? `The newest deploy (${latest.version}) failed; ${live.version} is still serving`
        : `The deploy of ${latest.version} failed and nothing healthy is live`,
      evidence: latest.error,
      link: { to: 'deployment', deploymentId: latest.id },
    })
  }

  const liveAt = live ? Date.parse(live.finishedAt ?? live.createdAt) : null
  const rate = liveAt ? errorRateAround(metrics, liveAt, now) : null
  let errorSpike = false
  if (rate && live) {
    const rose = rate.after - rate.before
    if (rate.after >= 1 && (rate.before === 0 ? rate.after >= 1 : rate.after / Math.max(rate.before, 0.01) >= 2) && rose >= 0.5) {
      errorSpike = true
      attention.push({
        id: 'error-rate',
        area: 'health',
        severity: rate.after >= 5 ? 'error' : 'warn',
        title: `Error rate rose from ${pct(rate.before)} to ${pct(rate.after)} after ${live.version}`,
        evidence: 'Compared over equal windows either side of the deploy, from the uptime probe',
        link: { to: 'metrics' },
      })
    }
  }
  if (metrics?.monitoredServiceId) freshness.push({ source: 'Uptime probe', observedAt: lastPointAt(metrics.series.requests) })

  const current = metrics?.current
  if (current?.restarts != null && current.restarts > 0) {
    const workload = rel(relationSet, 'k8s_workload')[0]
    attention.push({
      id: 'restarts',
      area: 'runtime',
      severity: current.restarts >= 5 ? 'error' : 'warn',
      title: `${current.restarts} container restart${current.restarts === 1 ? '' : 's'} across ${current.instances ?? '?'} instance${current.instances === 1 ? '' : 's'}`,
      evidence: 'Counted from the pods carrying this application’s label',
      link: workloadLink(workload),
    })
  }
  if (current && current.instances != null) freshness.push({ source: 'Kubernetes', observedAt: generatedAt })

  // ---- R2 — would production survive losing a server? Production only, and
  // without the capacity read (that lists every pod in the cluster).
  if (env.slot === 'production' && app.kind !== 'worker') {
    const resilience = await withTimeout(assessResilience(app, env, { capacity: false }), METRICS_TIMEOUT_MS).catch(() => null)
    for (const f of resilience?.findings ?? []) {
      if (f.id !== 'single_copy' && f.id !== 'same_node') continue
      attention.push({
        id: `resilience-${f.id}`,
        area: 'runtime',
        severity: 'warn',
        title: f.id === 'single_copy' ? 'Production runs one copy — a server failure takes it down' : f.title,
        evidence: f.detail,
        link: { to: 'scaling' },
      })
    }
  }

  // ---- docs/APP_STORAGE.md S3 — a disk that is stuck, lost or nearly full.
  // Read only when the environment HAS disks, and bounded like the metrics read.
  if ((await volumeLikesFor(app.id, env.id).catch(() => [])).length) {
    const view = await withTimeout(storageView(app, env), METRICS_TIMEOUT_MS).catch(() => {
      gaps.push('Disks could not be read from the cluster in time')
      return null
    })
    for (const v of view?.volumes ?? []) {
      if (v.problem && v.problem.severity !== 'info') {
        attention.push({
          id: `storage:${v.name}`,
          area: 'runtime',
          severity: v.problem.severity,
          title: v.problem.title,
          evidence: v.problem.detail ?? v.problem.fix,
          link: { to: 'storage' },
        })
      } else if (v.usage && v.usage.capacityBytes > 0) {
        const full = Math.round((v.usage.usedBytes / v.usage.capacityBytes) * 100)
        if (full >= 85) {
          attention.push({
            id: `storage-full:${v.name}`,
            area: 'runtime',
            severity: full >= 95 ? 'error' : 'warn',
            title: `Disk ${v.name} is ${full}% full`,
            evidence: `${(v.usage.usedBytes / 1024 ** 3).toFixed(1)} of ${(v.usage.capacityBytes / 1024 ** 3).toFixed(1)} GB used — grow it before the app cannot write`,
            link: { to: 'storage' },
          })
        }
      } else if (v.lastError) {
        attention.push({
          id: `storage-error:${v.name}`,
          area: 'runtime',
          severity: 'warn',
          title: `The last deploy could not apply disk ${v.name}`,
          evidence: v.lastError,
          link: { to: 'storage' },
        })
      }
    }
  }

  // ---- alerts firing on this app's observe service
  const observeIds = rel(relationSet, 'observe_service').map((r) => r.entity.id)
  const firing = await linkedAlerts(app.workspaceId, observeIds, null).catch(() => {
    gaps.push('Alerts could not be read')
    return []
  })
  for (const a of firing.slice(0, 3)) {
    attention.push({
      id: `alert:${a.id}`,
      area: 'health',
      severity: a.severity === 'critical' ? 'error' : 'warn',
      title: `Alert "${a.ruleName}" is firing`,
      evidence: `since ${ago(a.triggeredAt, now)}${a.status === 'acknowledged' ? ' · acknowledged' : ''}`,
      link: { to: 'alert', alertId: a.id },
    })
  }

  // ---- an unresolved explanation for this environment
  const [failure] = await db
    .select()
    .from(appFailures)
    .where(
      and(
        eq(appFailures.workspaceId, app.workspaceId),
        eq(appFailures.appId, app.id),
        isNull(appFailures.resolvedAt),
        or(eq(appFailures.environmentId, env.id), isNull(appFailures.environmentId)),
      ),
    )
    .orderBy(desc(appFailures.createdAt))
    .limit(1)
    .catch(() => [])
  if (failure && (!live || failure.createdAt > (live.finishedAt ?? live.createdAt))) {
    attention.push({
      id: `failure:${failure.id}`,
      area: 'delivery',
      severity: 'error',
      title: failure.what,
      evidence: failure.why || null,
      link: { to: 'failure', failureId: failure.id },
    })
  }

  // ---- security: release scan of what is live + open findings on this env's targets
  const scan = (liveRelease?.scanSummary ?? null) as { critical?: number; high?: number; scans?: number } | null
  const securityTargets = rel(relationSet, 'security_target')
  const openFindings = securityTargets.length
    ? await db
        .select({ id: pentestFindings.id, targetId: pentestFindings.targetId, title: pentestFindings.title, severity: pentestFindings.severity })
        .from(pentestFindings)
        .where(
          and(
            eq(pentestFindings.workspaceId, app.workspaceId),
            inArray(pentestFindings.targetId, securityTargets.map((t) => t.entity.id)),
            eq(pentestFindings.status, 'open'),
          ),
        )
        .orderBy(desc(pentestFindings.lastSeenAt))
        .limit(200)
        .catch(() => {
          gaps.push('Security findings could not be read')
          return []
        })
    : []
  const serious = openFindings.filter((f) => f.severity === 'critical' || f.severity === 'high')
  if (serious.length) {
    const top = serious[0]!
    attention.push({
      id: 'findings',
      area: 'security',
      severity: serious.some((f) => f.severity === 'critical') ? 'error' : 'warn',
      title:
        serious.length === 1
          ? `One ${top.severity}-severity security issue is open: ${top.title}`
          : `${serious.length} high or critical security issues are open`,
      evidence: `On the security target${securityTargets.length === 1 ? '' : 's'} made from ${env.name}`,
      link: serious.length === 1 ? { to: 'security_finding', findingId: top.id, targetId: top.targetId } : { to: 'security_target', targetId: top.targetId },
    })
  }
  if (scan && ((scan.critical ?? 0) > 0 || (scan.high ?? 0) > 0)) {
    attention.push({
      id: 'release-scan',
      area: 'security',
      severity: (scan.critical ?? 0) > 0 ? 'error' : 'warn',
      title: `The live release carries ${scan.critical ?? 0} critical and ${scan.high ?? 0} high dependency or image issues`,
      evidence: `From ${scan.scans ?? 1} scan${scan.scans === 1 ? '' : 's'} in the build that produced ${liveRelease!.version}`,
      link: { to: 'release', releaseId: liveRelease!.id },
    })
  }

  // ---- performance: the newest finished load test against this app
  const loadTestIds = rel(relationSet, 'load_test').map((r) => r.entity.id)
  const [lastLoad] = loadTestIds.length
    ? await db
        .select({
          id: loadTestRuns.id,
          testId: loadTestRuns.testId,
          testName: loadTestRuns.testName,
          number: loadTestRuns.number,
          status: loadTestRuns.status,
          summary: loadTestRuns.summary,
          thresholds: loadTestRuns.thresholds,
          environment: sql<string | null>`${loadTestRuns.definition} ->> 'environment'`,
          startedAt: loadTestRuns.startedAt,
          finishedAt: loadTestRuns.finishedAt,
          createdAt: loadTestRuns.createdAt,
        })
        .from(loadTestRuns)
        .where(and(eq(loadTestRuns.workspaceId, app.workspaceId), inArray(loadTestRuns.testId, loadTestIds)))
        .orderBy(desc(loadTestRuns.createdAt))
        .limit(1)
        .catch(() => [])
    : []
  let baselineP95: number | null = null
  if (lastLoad) {
    const [test] = await db
      .select({ baselineRunId: loadTests.baselineRunId })
      .from(loadTests)
      .where(eq(loadTests.id, lastLoad.testId))
      .limit(1)
      .catch(() => [])
    if (test?.baselineRunId && test.baselineRunId !== lastLoad.id) {
      const [base] = await db
        .select({ summary: loadTestRuns.summary })
        .from(loadTestRuns)
        .where(eq(loadTestRuns.id, test.baselineRunId))
        .limit(1)
        .catch(() => [])
      baselineP95 = (base?.summary as LoadSummary | null)?.latency?.p95 ?? null
    }
    freshness.push({ source: 'Load tests', observedAt: lastLoad.finishedAt ?? lastLoad.startedAt ?? lastLoad.createdAt })
  }

  // ---- delivery confidence
  const confidence: ConfidenceItem[] = []
  if (latestRun) {
    const commit = (latestRun.commit ?? {}) as CommitJson
    confidence.push({
      id: 'ci',
      label: 'CI',
      state: latestRun.status === 'ready' ? 'pass' : latestRun.status === 'error' ? 'fail' : latestRun.status === 'canceled' ? 'unknown' : 'running',
      detail: `Build #${latestRun.number} ${latestRun.status === 'ready' ? 'passed' : latestRun.status === 'error' ? 'failed' : latestRun.status}${commit.sha ? ` · ${short(commit.sha)}` : ''}`,
      link: { to: 'build', runId: latestRun.id },
    })
  } else {
    confidence.push({ id: 'ci', label: 'CI', state: 'unknown', detail: app.projectId ? 'No build yet' : 'No pipeline connected', link: null })
  }
  const tests = (liveRelease?.testSummary ?? null) as { total?: number; failed?: number; passed?: number } | null
  // what the stored pipeline already does, so "not on the live release" can tell
  // "needs setting up" apart from "set up, waiting for the next release"
  const carries = app.projectId
    ? await db
        .select({ source: projects.pipelineSource })
        .from(projects)
        .where(and(eq(projects.id, app.projectId), eq(projects.workspaceId, app.workspaceId)))
        .limit(1)
        .then(([r]) => {
          const src = (r?.source ?? null) as { type?: string; definition?: unknown } | null
          return src?.type === 'visual' ? pipelineCarries(src.definition) : null
        })
        .catch(() => null)
    : null
  confidence.push(
    tests
      ? {
          id: 'tests',
          label: 'Tests',
          state: (tests.failed ?? 0) > 0 ? 'fail' : 'pass',
          detail: (tests.failed ?? 0) > 0 ? `${tests.failed} of ${tests.total} failed in the live release` : `${tests.passed ?? tests.total} passed in the live release`,
          link: liveRelease ? { to: 'release', releaseId: liveRelease.id } : null,
        }
      : {
          id: 'tests',
          label: 'Tests',
          state: 'unknown',
          detail: carries?.tests ? 'Set up — test results appear on the next release' : 'The live release carries no test report',
          link: null,
          setup: { check: 'tests', configured: carries ? carries.tests : null },
        },
  )
  // phase 3 — a pipeline that only reports is asked, once recent builds are clean, to block
  const readiness = carries?.scan ? await scanReadiness(app).catch(() => null) : null
  const suggest = readiness?.suggest && readiness.sentence ? { level: readiness.suggest, reason: readiness.sentence } : null
  const reportingOnly = carries?.scanGate === 'none'
  confidence.push(
    scan
      ? {
          id: 'scan',
          label: 'Security gate',
          state: (scan.critical ?? 0) > 0 ? 'fail' : (scan.high ?? 0) > 0 ? 'warn' : 'pass',
          detail: `${scan.critical ?? 0} critical · ${scan.high ?? 0} high in the live release${
            reportingOnly ? ' · reporting only, nothing stops a release' : ''
          }`,
          link: liveRelease ? { to: 'release', releaseId: liveRelease.id } : null,
          // offered only while the scan is weaker than it could be
          ...(reportingOnly || suggest
            ? { setup: { check: 'scan' as const, configured: true, gate: carries?.scanGate ?? null, suggest } }
            : {}),
        }
      : {
          id: 'scan',
          label: 'Security gate',
          state: 'unknown',
          detail: carries?.scan
            ? reportingOnly
              ? 'Set up to report only — scan results appear on the next release'
              : 'Set up — scan results appear on the next release'
            : 'The live release was not scanned',
          link: null,
          setup: { check: 'scan', configured: carries ? carries.scan : null, gate: carries?.scanGate ?? null, suggest },
        },
  )
  // a workspace setting, not a pipeline step — asked only when the live release is unsigned
  const signingOn = liveRelease && !liveRelease.signature ? await signingConfigured(app.workspaceId).catch(() => null) : null
  confidence.push(
    liveRelease
      ? {
          id: 'signature',
          label: 'Signed',
          state: liveRelease.signature ? 'pass' : 'unknown',
          detail: liveRelease.signature
            ? `${liveRelease.version} is signed by digest`
            : signingOn
              ? `${liveRelease.version} is not signed — signing is set up, the next release will be`
              : `${liveRelease.version} is not signed`,
          link: { to: 'release', releaseId: liveRelease.id },
          ...(liveRelease.signature ? {} : { setup: { check: 'signature' as const, configured: signingOn } }),
        }
      : { id: 'signature', label: 'Signed', state: 'unknown', detail: 'No release behind what is live', link: null },
  )
  if (lastLoad) {
    const verdict = loadVerdict(lastLoad.status, lastLoad.thresholds)
    const s = lastLoad.summary as LoadSummary | null
    const p95 = s?.latency?.p95 ?? null
    const vsBase =
      p95 != null && baselineP95 != null && baselineP95 > 0 ? ` (${p95 >= baselineP95 ? '+' : ''}${Math.round(((p95 - baselineP95) / baselineP95) * 100)}% vs baseline)` : ''
    const tested = deployedAt(deps, lastLoad.environment, lastLoad.startedAt ?? lastLoad.createdAt)
    confidence.push({
      id: 'load_test',
      label: 'Load test',
      state: verdict.passed === true ? 'pass' : verdict.passed === false ? 'fail' : verdict.tone === 'deploy' ? 'running' : 'unknown',
      detail: `"${lastLoad.testName}" ${verdict.word}${p95 != null ? ` · p95 ${Math.round(p95)} ms${vsBase}` : ''}${tested ? ` · tested ${tested.version}` : lastLoad.environment ? ` · in ${lastLoad.environment}` : ''}`,
      link: { to: 'load_test_run', runId: lastLoad.id },
    })
    if (verdict.passed === false) {
      attention.push({
        id: 'load-failed',
        area: 'performance',
        severity: 'warn',
        title: `The latest load test "${lastLoad.testName}" failed its thresholds`,
        evidence: loadFigures(s),
        link: { to: 'load_test_run', runId: lastLoad.id },
      })
    }
    // a release that went live after the last load test was never exercised
    if (live && liveRelease && lastLoad.createdAt < (live.finishedAt ?? live.createdAt)) {
      recommendations.push({
        id: 'run-load-test',
        title: `Run "${lastLoad.testName}" against ${live.version}`,
        reason: `The last load test ran ${ago(lastLoad.createdAt, now)}, before ${live.version} went live — this release has not been load tested`,
        link: { to: 'load_test', testId: lastLoad.testId },
        action: null,
      })
    }
  } else {
    confidence.push(
      loadTestIds.length
        ? {
            id: 'load_test',
            label: 'Load test',
            state: 'unknown',
            detail: `${loadTestIds.length === 1 ? 'A load test watches' : `${loadTestIds.length} load tests watch`} this application, but none has finished a run`,
            link: { to: 'load_test', testId: loadTestIds[0]! },
            setup: { check: 'load_test', configured: true },
          }
        : {
            id: 'load_test',
            label: 'Load test',
            state: 'unknown',
            detail: 'No load test watches this application',
            link: null,
            setup: { check: 'load_test', configured: false },
          },
    )
  }

  // canary: a deployment still in progress that has shifted traffic
  const inFlight = deps.find((d) => d.status === 'in_progress' || d.status === 'pending') ?? null
  if (inFlight) {
    const [shift] = await db
      .select({ data: appDeployEvents.data, at: appDeployEvents.at })
      .from(appDeployEvents)
      .where(and(eq(appDeployEvents.appId, app.id), eq(appDeployEvents.deploymentId, inFlight.id), eq(appDeployEvents.type, 'TrafficShifted')))
      .orderBy(desc(appDeployEvents.at))
      .limit(1)
      .catch(() => [])
    const weight = (shift?.data as { weightPct?: number } | undefined)?.weightPct
    confidence.push({
      id: 'canary',
      label: 'Rollout',
      state: 'running',
      detail: weight != null ? `${inFlight.version} canary at ${weight}% of traffic` : `${inFlight.version} is rolling out`,
      link: { to: 'deployment', deploymentId: inFlight.id },
    })
  }
  confidence.push(
    previous
      ? { id: 'rollback', label: 'Rollback', state: 'pass', detail: `${previous.version} is ready to roll back to`, link: { to: 'deployment', deploymentId: previous.id } }
      : { id: 'rollback', label: 'Rollback', state: 'unknown', detail: 'No earlier healthy version to roll back to', link: null },
  )

  // ---- runtime facets
  const cluster = rel(relationSet, 'k8s_cluster')[0]
  const workload = rel(relationSet, 'k8s_workload')[0]
  let kubernetes: RuntimeFacet | null = null
  if (cluster || workload) {
    const [health] = cluster
      ? await db
          .select({ status: k8sClusterHealth.status, checkedAt: k8sClusterHealth.checkedAt, nodeReady: k8sClusterHealth.nodeReady, nodeCount: k8sClusterHealth.nodeCount })
          .from(k8sClusterHealth)
          .where(eq(k8sClusterHealth.clusterId, cluster.entity.id))
          .orderBy(desc(k8sClusterHealth.checkedAt))
          .limit(1)
          .catch(() => [])
      : []
    const instances = current?.instances
    const restarts = current?.restarts ?? 0
    const parts: string[] = []
    if (instances != null) parts.push(`${instances} instance${instances === 1 ? '' : 's'} running`)
    if (restarts > 0) parts.push(`${restarts} restart${restarts === 1 ? '' : 's'}`)
    if (health) parts.push(`cluster ${health.status} (${health.nodeReady}/${health.nodeCount} nodes ready)`)
    if (!parts.length) parts.push('No live sample yet')
    kubernetes = {
      label: cluster ? `Kubernetes · ${cluster.entity.name}` : 'Kubernetes',
      tone: restarts >= 5 || health?.status === 'error' ? 'error' : restarts > 0 || (health && health.status !== 'connected') ? 'warn' : instances ? 'ok' : 'neutral',
      summary: `${workload ? `${workload.entity.ref.namespace}/${workload.entity.name}: ` : ''}${parts.join(' · ')}`,
      link: workloadLink(workload) ?? (cluster ? { to: 'k8s_cluster', clusterId: cluster.entity.id } : null),
    }
    if (health) freshness.push({ source: 'Cluster health', observedAt: health.checkedAt })
  }

  const accountIds = [...new Set(relations.filter((r) => r.entity.type === 'cloud_account').map((r) => r.entity.id))]
  let cloud: RuntimeFacet | null = null
  if (accountIds.length) {
    const accounts = await db
      .select({ id: cloudAccounts.id, name: cloudAccounts.name, provider: cloudAccounts.provider, status: cloudAccounts.status })
      .from(cloudAccounts)
      .where(and(eq(cloudAccounts.workspaceId, app.workspaceId), inArray(cloudAccounts.id, accountIds)))
      .catch(() => [])
    const bad = accounts.filter((a) => a.status === 'error')
    cloud = {
      label: `Cloud · ${accounts.map((a) => a.provider.toUpperCase()).join(', ') || 'linked'}`,
      tone: bad.length ? 'error' : 'ok',
      summary: bad.length
        ? `${bad.map((a) => a.name).join(', ')} cannot be read`
        : `${accounts.map((a) => a.name).join(', ')} — traffic shifts through a load balancer here`,
      link: accounts[0] ? { to: 'cloud_account', accountId: accounts[0].id } : null,
    }
  }

  const hostnames = rel(relationSet, 'hostname')
  const zones = rel(relationSet, 'cloudflare_zone')
  let edge: RuntimeFacet | null = null
  if (hostnames.length) {
    const broken = hostnames.filter((h) => h.entity.ref.status !== 'active' || h.entity.ref.ssl === 'failed')
    edge = {
      label: zones.length ? 'Edge · Cloudflare' : 'Edge · DNS',
      tone: broken.length ? 'warn' : 'ok',
      summary: broken.length
        ? `${broken.map((b) => b.entity.name).join(', ')} ${broken.length === 1 ? 'is' : 'are'} not serving yet`
        : `${hostnames.length} hostname${hostnames.length === 1 ? '' : 's'} active${zones.length ? `, ${zones.length} through Cloudflare` : ''}`,
      link: zones[0] ? { to: 'cloudflare_zone', zoneId: zones[0].entity.id, hostname: zones[0].entity.ref.hostname } : { to: 'domains' },
    }
    if (broken.length) {
      attention.push({
        id: 'domains',
        area: 'edge',
        severity: 'warn',
        title: `${broken[0]!.entity.name}${broken.length > 1 ? ` and ${broken.length - 1} more` : ''} not serving`,
        evidence: broken[0]!.evidence,
        link: { to: 'domains' },
      })
    }
  }

  // ---- recommendations: a next step only when the evidence for it is on this page
  if (errorSpike && previous && live) {
    recommendations.unshift({
      id: 'rollback',
      title: `Roll back to ${previous.version}`,
      reason: `Errors rose after ${live.version} went live ${ago(live.finishedAt ?? live.createdAt, now)}; ${previous.version} was the last healthy version`,
      link: { to: 'deployment', deploymentId: live.id },
      action: { kind: 'rollback', fromDeploymentId: live.id, toVersion: previous.version },
    })
  }
  if (errorSpike) {
    recommendations.push({
      id: 'inspect-errors',
      title: 'Read the failing requests',
      reason: 'Error spans and error logs since the deploy show which operation is failing',
      link: { to: 'traces', errorsOnly: true },
      action: null,
    })
  }
  if ((current?.restarts ?? 0) > 0 && workload) {
    recommendations.push({
      id: 'inspect-pods',
      title: 'Inspect pod restarts and memory',
      reason: `${current!.restarts} restarts on ${workload.entity.name} — the exit reason is on the pod`,
      link: workloadLink(workload),
      action: null,
    })
  }
  if (inFlight && errorSpike) {
    recommendations.push({
      id: 'canary',
      title: `Hold the ${inFlight.version} rollout`,
      reason: 'A rollout is in progress while errors are elevated',
      link: { to: 'deployment', deploymentId: inFlight.id },
      action: null,
    })
  }
  if (serious.length) {
    recommendations.push({
      id: 'security',
      title: 'Fix the open security issue before the next release',
      reason: `${serious.length} high or critical finding${serious.length === 1 ? '' : 's'} on ${env.name}`,
      link: { to: 'security_target', targetId: serious[0]!.targetId },
      action: null,
    })
  }

  // ---- service map: visitor → edge → hostname → router → app → workload → dependencies
  const nodes: MapNode[] = []
  const edges: Array<{ from: string; to: string }> = []
  const appNode: MapNode = {
    id: 'app',
    kind: 'app',
    label: app.name,
    tone: errorSpike ? 'error' : live ? (attention.some((a) => a.severity === 'error') ? 'warn' : 'ok') : 'neutral',
    fact: live ? `${live.version}${current?.instances != null ? ` · ${current.instances} running` : ''}` : 'not live',
    link: { to: 'metrics' },
  }
  nodes.push({ id: 'visitor', kind: 'visitor', label: 'Visitors', tone: 'neutral', fact: hostnames.length ? `${hostnames.length} hostname${hostnames.length === 1 ? '' : 's'}` : 'no public address', link: null })
  let entry = 'visitor'
  if (zones.length) {
    nodes.push({ id: 'edge', kind: 'edge', label: 'Cloudflare', tone: 'ok', fact: `${zones.length} zone${zones.length === 1 ? '' : 's'}`, link: { to: 'cloudflare_zone', zoneId: zones[0]!.entity.id, hostname: zones[0]!.entity.ref.hostname } })
    edges.push({ from: entry, to: 'edge' })
    entry = 'edge'
  }
  if (hostnames.length) {
    const h = hostnames[0]!
    nodes.push({
      id: 'hostname',
      kind: 'hostname',
      label: hostnames.length === 1 ? h.entity.name : `${h.entity.name} +${hostnames.length - 1}`,
      tone: h.entity.ref.status === 'active' ? 'ok' : 'warn',
      fact: h.entity.ref.status === 'active' ? `SSL ${h.entity.ref.ssl}` : (h.entity.ref.status ?? 'pending'),
      link: { to: 'domains' },
    })
    edges.push({ from: entry, to: 'hostname' })
    entry = 'hostname'
  }
  const alb = rel(relationSet, 'cloud_resource')[0]
  if (alb || cluster) {
    nodes.push({
      id: 'router',
      kind: 'router',
      label: alb ? 'AWS load balancer' : 'Ingress',
      tone: 'ok',
      fact: inFlight ? 'shifting traffic' : 'routing',
      link: alb ? { to: 'cloud_account', accountId: alb.entity.ref.accountId ?? '' } : cluster ? { to: 'k8s_cluster', clusterId: cluster.entity.id, namespace: workload?.entity.ref.namespace } : null,
    })
    edges.push({ from: entry, to: 'router' })
    entry = 'router'
  }
  nodes.push(appNode)
  edges.push({ from: entry, to: 'app' })
  if (workload) {
    nodes.push({
      id: 'workload',
      kind: 'workload',
      label: workload.entity.name,
      tone: kubernetes?.tone ?? 'neutral',
      fact:
        (current?.restarts ?? 0) > 0
          ? `${current!.restarts} pod restart${current!.restarts === 1 ? '' : 's'}`
          : current?.instances != null
            ? `${current.instances} pod${current.instances === 1 ? '' : 's'} ready`
            : 'no sample',
      link: workloadLink(workload),
    })
    edges.push({ from: 'app', to: 'workload' })
  }
  for (const dep of rel(relationSet, 'external_service').slice(0, 6)) {
    const p95 = Number(dep.entity.ref.p95Ms)
    const err = Number(dep.entity.ref.errorRate)
    const id = `dep:${dep.entity.id}`
    nodes.push({
      id,
      kind: 'dependency',
      label: dep.entity.name,
      tone: err >= 0.05 ? 'error' : err > 0 || p95 >= 1000 ? 'warn' : 'ok',
      fact: Number.isFinite(p95) ? `p95 ${p95} ms${err > 0 ? ` · ${(err * 100).toFixed(1)}% errors` : ''}` : (dep.evidence ?? ''),
      link: { to: 'traces' },
    })
    edges.push({ from: 'app', to: id })
  }

  // ---- verdict + headline
  const hasError = attention.some((a) => a.severity === 'error')
  const verdict: Verdict = !live && !latest ? 'not_deployed' : !live ? 'failing' : hasError ? 'failing' : attention.length ? 'attention' : 'healthy'
  const lines: string[] = []
  if (live) lines.push(`${live.version} was deployed to ${env.name} ${ago(live.finishedAt ?? live.createdAt, now)}.`)
  else if (latest) lines.push(`Nothing healthy is live in ${env.name}.`)
  else lines.push(`Nothing has been deployed to ${env.name} yet.`)
  if (attention.length) lines.push(`${attention[0]!.title}${attention.length > 1 ? `, and ${attention.length - 1} more thing${attention.length === 2 ? '' : 's'} need${attention.length === 2 ? 's' : ''} a look` : ''}.`)
  else if (live) lines.push('Nothing needs attention.')

  return {
    ...empty,
    verdict,
    headline: lines.join(' '),
    live: live
      ? {
          deploymentId: live.id,
          version: live.version,
          commitSha: live.commitSha || null,
          releaseId: live.releaseId,
          deployedAt: live.finishedAt ?? live.createdAt,
        }
      : null,
    rollback: previous ? { deploymentId: previous.id, version: previous.version } : null,
    attention: attention.sort((a, b) => sevRank(a.severity) - sevRank(b.severity)),
    confidence,
    runtime: { kubernetes, cloud, edge },
    map: { nodes, edges },
    recommendations,
    freshness,
    gaps: [...new Set(gaps)],
  }
}

const sevRank = (s: OverviewFinding['severity']) => (s === 'error' ? 0 : s === 'warn' ? 1 : 2)

function workloadLink(workload: AppRelation | undefined): EvidenceLink | null {
  if (!workload?.entity.ref.clusterId) return null
  return {
    to: 'k8s_workload',
    clusterId: workload.entity.ref.clusterId,
    namespace: workload.entity.ref.namespace ?? '',
    name: workload.entity.name,
  }
}

function lastPointAt(points: Array<{ time: string; value: number | null }> | undefined): string | null {
  const last = [...(points ?? [])].reverse().find((p) => p.value != null)
  if (!last) return null
  return last.time
}

/** For `GET /applications/:id/story` — the window, defaulted and bounded. */
export function storyWindow(q: { from?: string; to?: string; range?: RangeKey }): { from: string; to: string } {
  const to = q.to ? new Date(q.to) : new Date()
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - (q.range ? RANGES[q.range] : RANGES['7d']))
  return { from: from.toISOString(), to: to.toISOString() }
}

export { appServiceName }
