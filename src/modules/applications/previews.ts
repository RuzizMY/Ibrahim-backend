import { CoreV1Api, NetworkingV1Api, type V1Secret } from '@kubernetes/client-node'
import type { Redis } from 'ioredis'
import { and, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appEnvironments, appPreviews, applications } from '../../db/schema/applications.js'
import { pipelineRuns, releases } from '../../db/schema/pipelines.js'
import { vault } from '../../lib/vault.js'
import { getQueue } from '../../queue/index.js'
import { createRedis } from '../../redis.js'
import { publishPrSummary } from '../ci-insights/pr-comments.js'
import { deployDrivers, kubeClientFor, type DeployContext } from '../deployments/drivers.js'
import { deleteVercelDeployment } from '../deployments/providers.js'
import { routingFor } from '../deployments/routing-config.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import {
  loadServiceDeploy,
  loadTarget,
  resolveEnvVars,
  resolveGroupSecrets,
  type DeploymentRow,
  type DeployTargetRow,
  type ServiceDeployRow,
} from '../deployments/service.js'
import { registerPrClosedHandler } from '../pipelines/webhooks.js'
import { registerPreviewHandler, registerPreviewsEnabled } from '../pipelines/runner.js'
import { loadProject, type CommitRef } from '../pipelines/service.js'
import { ingressManifest } from './domains.js'
import { appIdentityForService } from './telemetry.js'
import type { ApplicationRow } from './service.js'

/**
 * docs/CI_GAPS.md B6 — a preview environment per pull request.
 *
 * A green PR build deploys its release to a workload of its own on the same
 * kind of target the app already deploys to, the URL goes on the PR comment,
 * and closing or merging the PR tears it down. Kubernetes and Vercel only: they
 * are the two targets where "remove exactly what we created" is one call we
 * can trust. Every other target is refused by name rather than left running.
 *
 * - **Never a fork.** A preview runs the pull request's code with the app's
 *   staging variables; a fork's code is somebody else's. A PR whose origin the
 *   provider did not state is treated as a fork, the rule G7/G10/G11 already use.
 * - **Never adopted.** A namespace is created with our labels and only deleted
 *   when it still carries them for this app and this PR. A name collision with
 *   something we did not make is a refusal, not a takeover.
 * - **Never forever.** Every preview expires after `ttlHours`; the sweep removes
 *   it whether or not the close event ever arrived.
 */

const log = pino({ name: 'app-previews', level: config.LOG_LEVEL })

export const PREVIEW_TARGET_TYPES = ['kubernetes', 'vercel'] as const
const HOSTNAME_RE = /^(?=.{1,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export const previewSettingsSchema = z
  .object({
    enabled: z.boolean(),
    /** where previews run; null = the staging environment's target, else the app's service target */
    targetId: z.string().uuid().nullable().default(null),
    /** `preview.example.com` → `pr-42.preview.example.com`; needs `*.preview.example.com` pointed at the ingress */
    baseDomain: z
      .string()
      .toLowerCase()
      .regex(HOSTNAME_RE, 'a hostname such as preview.example.com')
      .nullable()
      .default(null),
    ttlHours: z.number().int().min(1).max(720).default(72),
    maxOpen: z.number().int().min(1).max(50).default(5),
  })
  .strict()

export type PreviewSettings = z.infer<typeof previewSettingsSchema>

export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = { enabled: false, targetId: null, baseDomain: null, ttlHours: 72, maxOpen: 5 }

export function previewSettingsOf(app: Pick<ApplicationRow, 'config'>): PreviewSettings {
  const raw = (app.config as { previews?: unknown } | null)?.previews
  const parsed = previewSettingsSchema.safeParse(raw)
  return parsed.success ? parsed.data : DEFAULT_PREVIEW_SETTINGS
}

/** a DNS-1123 label: `<slug>-pr-<n>`, the slug cut so the whole fits in 63 */
export function previewName(slug: string, pr: number): string {
  const suffix = `-pr-${pr}`
  const base = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 63 - suffix.length)
    .replace(/-+$/, '')
  return `${base || 'app'}${suffix}`
}

export const previewHost = (baseDomain: string, pr: number): string => `pr-${pr}.${baseDomain}`

const PREVIEW_APP_LABEL = 'ibrahim.io/preview-app'
const PREVIEW_PR_LABEL = 'ibrahim.io/preview-pr'

type PreviewRow = typeof appPreviews.$inferSelect

const OPEN = ['deploying', 'live'] as const

let previewRedis: Redis | null = null
function redis(): Redis {
  if (!previewRedis) previewRedis = createRedis('app-previews')
  return previewRedis
}
export function closePreviewRedis(): void {
  previewRedis?.disconnect()
  previewRedis = null
}

async function appForProject(projectId: string): Promise<ApplicationRow | null> {
  const [app] = await db.select().from(applications).where(eq(applications.projectId, projectId)).limit(1)
  return app && !app.archivedAt ? app : null
}

async function patch(id: string, values: Partial<typeof appPreviews.$inferInsert>): Promise<void> {
  await db
    .update(appPreviews)
    .set({ ...values, updatedAt: new Date().toISOString() })
    .where(eq(appPreviews.id, id))
}

const enqueue = (workspaceId: string, task: 'deploy' | 'remove', previewId: string, reason?: string) =>
  getQueue('app-previews').add(`preview-${task}`, {
    meta: { workspaceId, enqueuedAt: new Date().toISOString() },
    task,
    previewId,
    ...(reason ? { reason } : {}),
  })

/** re-render the PR comment so it says what the preview is doing now; never throws */
async function refreshComment(row: PreviewRow): Promise<void> {
  if (!row.runId) return
  try {
    const project = await loadProject(row.workspaceId, row.projectId)
    const res = await publishPrSummary(redis(), project, row.runId)
    if (res.outcome === 'failed') log.warn({ previewId: row.id, reason: res.reason }, 'pr comment not refreshed')
  } catch (err) {
    log.warn({ previewId: row.id, err: (err as Error).message }, 'pr comment not refreshed')
  }
}

// ---- request (runner, after a green PR build) ------------------------------------------

/**
 * Records what a green PR build asked for and queues the deploy. Synchronous
 * up to the row, so the PR comment posted right after already reads
 * "deploying" — or why it was refused.
 */
export async function requestPreview(req: { projectId: string; workspaceId: string; runId: string }): Promise<void> {
  const app = await appForProject(req.projectId)
  if (!app || app.workspaceId !== req.workspaceId) return
  const settings = previewSettingsOf(app)
  if (!settings.enabled) return
  const [run] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, req.runId)).limit(1)
  const commit = run?.commit as CommitRef | null
  if (!run || !commit?.pr) return
  const pr = commit.pr.number

  const now = new Date()
  const base = {
    workspaceId: app.workspaceId,
    appId: app.id,
    projectId: req.projectId,
    prNumber: pr,
    prUrl: commit.pr.url,
    branch: commit.branch,
    sha: commit.sha,
    runId: run.id,
    runNumber: run.number,
    updatedAt: now.toISOString(),
    removedAt: null,
    removedReason: null,
  }
  const upsert = (values: Partial<typeof appPreviews.$inferInsert>) =>
    db
      .insert(appPreviews)
      .values({ ...base, ...values })
      .onConflictDoUpdate({ target: [appPreviews.appId, appPreviews.prNumber], set: { ...base, ...values } })
      .returning()

  if (commit.fork !== false) {
    await upsert({
      status: 'refused',
      error: 'A pull request from a fork never gets a preview: it would run code from outside this repository with the application’s staging variables.',
    })
    return
  }
  const [{ open } = { open: 0 }] = await db
    .select({ open: sql<number>`count(*)::int` })
    .from(appPreviews)
    .where(and(eq(appPreviews.appId, app.id), inArray(appPreviews.status, [...OPEN]), ne(appPreviews.prNumber, pr)))
  if (open >= settings.maxOpen) {
    await upsert({
      status: 'refused',
      error: `${open} previews are already open — the limit is ${settings.maxOpen}. Close a pull request, or raise the limit in the application’s Previews settings.`,
    })
    return
  }
  const [row] = await upsert({
    status: 'deploying',
    error: null,
    expiresAt: new Date(now.getTime() + settings.ttlHours * 3_600_000).toISOString(),
  })
  if (row) await enqueue(app.workspaceId, 'deploy', row.id)
}

export async function previewsEnabledForProject(projectId: string): Promise<boolean> {
  const app = await appForProject(projectId)
  return !!app && previewSettingsOf(app).enabled
}

// ---- deploy (worker) --------------------------------------------------------------------

export class PreviewRefusal extends Error {}

/** which target a preview runs on, and why it is or is not allowed */
export async function previewTargetFor(app: ApplicationRow, settings: PreviewSettings): Promise<DeployTargetRow | null> {
  if (settings.targetId) return loadTarget(app.workspaceId, settings.targetId)
  const [staging] = await db
    .select({ targetId: appEnvironments.targetId })
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.slot, 'staging')))
    .limit(1)
  if (staging?.targetId) return loadTarget(app.workspaceId, staging.targetId)
  if (!app.serviceId) return null
  const service = await loadServiceDeploy(app.workspaceId, app.serviceId)
  return loadTarget(app.workspaceId, service.targetId)
}

export function targetRefusal(target: DeployTargetRow | null): string | null {
  if (!target) return 'This application has no deploy target yet — deploy it once, or pick a target for previews.'
  if (!(PREVIEW_TARGET_TYPES as readonly string[]).includes(target.type)) {
    return `Previews run on Kubernetes or Vercel targets. ${target.name} is ${target.type}, where removing a preview again cannot be done safely, so it is refused rather than left running.`
  }
  return null
}

export async function deployPreview(previewId: string): Promise<void> {
  const [row] = await db.select().from(appPreviews).where(eq(appPreviews.id, previewId)).limit(1)
  if (!row || row.status !== 'deploying') return
  const lines: string[] = []
  try {
    const [app] = await db.select().from(applications).where(eq(applications.id, row.appId)).limit(1)
    if (!app || !app.serviceId) throw new PreviewRefusal('The application has no deploy service yet — deploy it once first.')
    const settings = previewSettingsOf(app)
    if (!settings.enabled) throw new PreviewRefusal('Previews were turned off for this application.')
    const [release] = row.runId ? await db.select().from(releases).where(eq(releases.runId, row.runId)).limit(1) : []
    if (!release) throw new PreviewRefusal('The build made no release, so there is nothing to deploy.')
    const target = await previewTargetFor(app, settings)
    const refusal = targetRefusal(target)
    if (refusal) throw new PreviewRefusal(refusal)

    const service = await loadServiceDeploy(app.workspaceId, app.serviceId)
    const secrets = (await vault.getAll('deployment', target!.id)) as TargetSecrets
    // a preview gets what STAGING gets — never production's variables
    const groupSecrets = await resolveGroupSecrets(app.workspaceId, { projectId: service.projectId, serviceId: service.id })
    const { env: varEnv } = await resolveEnvVars(service.id, 'staging')
    const identity = await appIdentityForService(service.id, 'staging').catch(() => null)
    const env = {
      ...(identity?.env ?? {}),
      ...groupSecrets,
      ...varEnv,
      IBRAHIM_PREVIEW: 'true',
      IBRAHIM_PR_NUMBER: String(row.prNumber),
    }
    const deployment = {
      id: row.id,
      workspaceId: row.workspaceId,
      serviceId: service.id,
      environment: 'staging',
      version: release.version,
      commitSha: release.commitSha,
      releaseId: release.id,
    } as unknown as DeploymentRow
    const ctx: DeployContext = {
      target: target!,
      service,
      deployment,
      secrets,
      env,
      identity: identity ? { labels: identity.labels, env: identity.env } : undefined,
      log: (_stream, line) => {
        lines.push(line)
        if (lines.length > 50) lines.shift()
      },
      releaseImage: { ref: release.imageRef, digest: release.imageDigest },
    }

    const result =
      target!.type === 'kubernetes'
        ? await deployKubePreview(app, row, settings, ctx)
        : await deployVercelPreview(row, ctx)
    await patch(row.id, { status: 'live', targetId: target!.id, targetType: target!.type, releaseId: release.id, error: null, ...result })
  } catch (err) {
    const refused = err instanceof PreviewRefusal
    const message = (err as Error).message
    await patch(row.id, {
      status: refused ? 'refused' : 'failed',
      error: refused ? message : `${message}${lines.length ? ` — last: ${lines[lines.length - 1]}` : ''}`.slice(0, 1000),
    })
    if (!refused) log.warn({ previewId: row.id, err: message }, 'preview deploy failed')
  }
  const [fresh] = await db.select().from(appPreviews).where(eq(appPreviews.id, previewId)).limit(1)
  if (fresh) await refreshComment(fresh)
}

const isNotFound = (err: unknown): boolean => {
  const e = err as { code?: number; statusCode?: number; body?: { code?: number } }
  return (e?.body?.code ?? e?.statusCode ?? e?.code) === 404
}

async function deployKubePreview(
  app: ApplicationRow,
  row: PreviewRow,
  settings: PreviewSettings,
  ctx: DeployContext,
): Promise<{ url: string | null; workload: Record<string, unknown> }> {
  const cfg = (ctx.service.deployConfig as Record<string, unknown> | null) ?? {}
  if (typeof cfg.manifest === 'string' && cfg.manifest) {
    throw new PreviewRefusal('This application deploys a hand-written manifest, which names its own namespace — a preview cannot move it.')
  }
  const image = ctx.releaseImage?.ref ?? (typeof cfg.image === 'string' ? cfg.image.replaceAll('{version}', ctx.deployment.version) : null)
  if (!image) throw new PreviewRefusal('The build pushed no image, so there is nothing for a Kubernetes preview to run.')
  const name = previewName(app.slug, row.prNumber)
  const kc = kubeClientFor(ctx.target, ctx.secrets)
  const core = kc.makeApiClient(CoreV1Api)

  const existing = await core.readNamespace({ name }).catch((err: unknown) => {
    if (isNotFound(err)) return null
    throw err
  })
  if (existing) {
    const labels = existing.metadata?.labels ?? {}
    if (labels[PREVIEW_APP_LABEL] !== app.id || labels[PREVIEW_PR_LABEL] !== String(row.prNumber)) {
      throw new PreviewRefusal(`Namespace ${name} already exists and was not created for this preview — it is left alone.`)
    }
  } else {
    await core.createNamespace({
      body: {
        metadata: {
          name,
          labels: { 'app.kubernetes.io/managed-by': 'ibrahim', [PREVIEW_APP_LABEL]: app.id, [PREVIEW_PR_LABEL]: String(row.prNumber) },
        },
      },
    })
  }

  // the registry pull secret lives in the app's own namespace; a fresh namespace has none
  const pullSecret = typeof cfg.imagePullSecret === 'string' && cfg.imagePullSecret ? cfg.imagePullSecret : null
  if (pullSecret) {
    const targetNs = (ctx.target.config as { namespace?: unknown } | null)?.namespace
    const from = typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : typeof targetNs === 'string' && targetNs ? targetNs : 'default'
    const have = await core.readNamespacedSecret({ name: pullSecret, namespace: name }).catch(() => null)
    if (!have) {
      const src = await core.readNamespacedSecret({ name: pullSecret, namespace: from }).catch(() => null)
      if (src) {
        const body: V1Secret = { metadata: { name: pullSecret, namespace: name }, type: src.type, data: src.data }
        await core.createNamespacedSecret({ namespace: name, body })
      }
    }
  }

  const port = typeof cfg.port === 'number' ? cfg.port : undefined
  const deployConfig: Record<string, unknown> = {
    namespace: name,
    deployment: app.slug,
    container: typeof cfg.container === 'string' ? cfg.container : app.slug,
    image,
    replicas: 1,
    ...(port ? { port } : {}),
    ...(pullSecret ? { imagePullSecret: pullSecret } : {}),
  }
  const service: ServiceDeployRow = { ...ctx.service, deployConfig }
  await deployDrivers.kubernetes.deploy({ ...ctx, service })

  let host: string | null = null
  if (settings.baseDomain && port) {
    host = previewHost(settings.baseDomain, row.prNumber)
    const manifest = ingressManifest(
      { service, target: ctx.target, namespace: name, deploymentName: app.slug, containerName: app.slug, port },
      [host],
      app.slug,
    )
    const net = kc.makeApiClient(NetworkingV1Api)
    const current = await net.readNamespacedIngress({ name: app.slug, namespace: name }).catch(() => null)
    if (current) {
      await net.replaceNamespacedIngress({
        name: app.slug,
        namespace: name,
        body: { ...manifest, metadata: { ...manifest.metadata, resourceVersion: current.metadata?.resourceVersion } },
      })
    } else {
      await net.createNamespacedIngress({ namespace: name, body: manifest })
    }
  }
  const tls = routingFor(ctx.target.config).tlsMode
  return {
    url: host ? `${tls === 'none' ? 'http' : 'https'}://${host}` : null,
    workload: { namespace: name, name: app.slug, host },
  }
}

async function deployVercelPreview(row: PreviewRow, ctx: DeployContext): Promise<{ url: string | null; workload: Record<string, unknown> }> {
  // an override to `production` on the service must never apply to a pull request
  const { vercelTarget: _dropped, alias: _alias, ...cfg } = (ctx.service.deployConfig as Record<string, unknown> | null) ?? {}
  // the deployment reads as `staging`, which `vercelTargetFor` sends without a target — a Vercel preview
  const run: DeployContext = { ...ctx, service: { ...ctx.service, deployConfig: cfg } }
  await deployDrivers.vercel.deploy(run)
  if (!run.providerRef) throw new Error('Vercel returned no deployment id')
  return { url: run.providerUrl ?? null, workload: { deploymentId: run.providerRef, pr: row.prNumber } }
}

// ---- remove ---------------------------------------------------------------------------

export async function removePreview(previewId: string, reason: string): Promise<void> {
  const [row] = await db.select().from(appPreviews).where(eq(appPreviews.id, previewId)).limit(1)
  if (!row || row.status === 'removed') return
  const workload = (row.workload ?? {}) as { namespace?: string; deploymentId?: string }
  try {
    if (row.targetId && (workload.namespace || workload.deploymentId)) {
      const target = await loadTarget(row.workspaceId, row.targetId)
      const secrets = (await vault.getAll('deployment', target.id)) as TargetSecrets
      if (target.type === 'kubernetes' && workload.namespace) {
        const core = kubeClientFor(target, secrets).makeApiClient(CoreV1Api)
        const ns = await core.readNamespace({ name: workload.namespace }).catch((err: unknown) => {
          if (isNotFound(err)) return null
          throw err
        })
        if (ns) {
          const labels = ns.metadata?.labels ?? {}
          if (labels[PREVIEW_APP_LABEL] !== row.appId || labels[PREVIEW_PR_LABEL] !== String(row.prNumber)) {
            throw new Error(`namespace ${workload.namespace} no longer carries this preview's labels — left alone`)
          }
          await core.deleteNamespace({ name: workload.namespace })
        }
      } else if (target.type === 'vercel' && workload.deploymentId) {
        await deleteVercelDeployment(target, secrets, workload.deploymentId)
      }
    }
    await patch(row.id, { status: 'removed', removedAt: new Date().toISOString(), removedReason: reason, error: null })
  } catch (err) {
    await patch(row.id, { status: 'failed', error: `Could not remove the preview: ${(err as Error).message}`.slice(0, 1000) })
    log.warn({ previewId: row.id, err: (err as Error).message }, 'preview removal failed')
  }
  const [fresh] = await db.select().from(appPreviews).where(eq(appPreviews.id, previewId)).limit(1)
  // a closed PR's comment still shows the last build — say the preview is gone
  if (fresh) await refreshComment(fresh)
}

/** the webhook's "this PR closed": every preview of it, on any app wrapping the project */
export async function closePreviews(projectId: string, prNumber: number, reason: 'closed' | 'merged'): Promise<number> {
  const rows = await db
    .select()
    .from(appPreviews)
    .where(and(eq(appPreviews.projectId, projectId), eq(appPreviews.prNumber, prNumber), ne(appPreviews.status, 'removed')))
  for (const row of rows) {
    await patch(row.id, { status: 'removing' })
    await enqueue(row.workspaceId, 'remove', row.id, reason)
  }
  return rows.length
}

export async function requestRemoval(row: PreviewRow, reason: string): Promise<void> {
  await patch(row.id, { status: 'removing' })
  await enqueue(row.workspaceId, 'remove', row.id, reason)
}

/**
 * Expiry: anything past `expires_at` that is not already gone — a `failed` row
 * too, since a deploy that failed halfway may have left a namespace behind.
 */
export async function sweepPreviews(): Promise<{ expired: number }> {
  const rows = await db
    .select()
    .from(appPreviews)
    .where(and(inArray(appPreviews.status, ['live', 'failed', 'deploying']), lt(appPreviews.expiresAt, new Date().toISOString())))
    .orderBy(desc(appPreviews.expiresAt))
    .limit(100)
  for (const row of rows) await removePreview(row.id, 'expired')
  return { expired: rows.length }
}

const SWEEP_SCHEDULER_ID = 'app-previews-sweep'

export async function reconcilePreviewScheduler(): Promise<void> {
  await getQueue('app-previews').upsertJobScheduler(
    SWEEP_SCHEDULER_ID,
    { every: 15 * 60_000 },
    { name: 'app-previews-sweep', data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'sweep' } },
  )
}

export async function processPreviewJob(job: { data: { task: 'deploy' | 'remove' | 'sweep'; previewId?: string; reason?: string } }): Promise<unknown> {
  const { task, previewId, reason } = job.data
  if (task === 'sweep') return sweepPreviews()
  if (!previewId) return null
  if (task === 'deploy') return deployPreview(previewId)
  return removePreview(previewId, reason ?? 'by hand')
}

// the runner and the webhook only learn about previews through these seams
registerPreviewHandler(requestPreview)
registerPreviewsEnabled(previewsEnabledForProject)
registerPrClosedHandler(closePreviews)
