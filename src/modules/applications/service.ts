import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import type { DeployTargetRow } from '../deployments/service.js'
import { workloadForApp } from './env-workload.js'
import { driverForConnection, loadConnection, newProjectToken, uniqueProjectSlug } from '../pipelines/service.js'
import type { GitProviderDriver } from '../pipelines/providers.js'
import type { AppEnvSlot, AppKind, ApplicationSource, AppStatus } from './schemas.js'

/**
 * PLAN_6 A0 — Application CRUD, adoption, and the status rollup.
 *
 * The rollup is DERIVED on read: `applications.status` is a cached projection of
 * `deployments` + `pipeline_runs`, never the source of truth. Nothing writes a
 * deploy status here, so the shipped runners stay the only authors of the real one.
 */

export type ApplicationRow = typeof applications.$inferSelect
export type AppEnvironmentRow = typeof appEnvironments.$inferSelect

/** postgres-js returns the rows array directly; other drivers wrap it in `{ rows }`. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  return (result as { rows?: T[] } | null)?.rows ?? []
}

export async function loadApplication(workspaceId: string, id: string): Promise<ApplicationRow> {
  const [row] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.id, id), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('application', id)
  return row
}

export async function loadEnvironment(workspaceId: string, appId: string, envId: string): Promise<AppEnvironmentRow> {
  const [row] = await db
    .select()
    .from(appEnvironments)
    .where(
      and(
        eq(appEnvironments.id, envId),
        eq(appEnvironments.appId, appId),
        eq(appEnvironments.workspaceId, workspaceId),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('app environment', envId)
  return row
}

/** Per-workspace unique slug — suffix on collision, same scheme as CI projects. */
export async function uniqueAppSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || 'app'
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`
    const [hit] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.workspaceId, workspaceId), eq(applications.slug, candidate)))
      .limit(1)
    if (!hit || hit.id === excludeId) return candidate
  }
  return `${base}-${Math.floor(Math.random() * 1e6).toString(36)}`
}

// ---- default environments ----------------------------------------------------------------

interface EnvDefault {
  name: string
  branchPattern: string
  autoDeploy: boolean
  order: number
}

/** Slot → the row PLAN_6 §16 expects to exist without the user configuring one. */
const ENV_DEFAULTS: Record<AppEnvSlot, EnvDefault> = {
  dev: { name: 'Development', branchPattern: 'develop', autoDeploy: false, order: 0 },
  staging: { name: 'Staging', branchPattern: 'staging', autoDeploy: true, order: 1 },
  production: { name: 'Production', branchPattern: 'main', autoDeploy: true, order: 2 },
}

export async function createDefaultEnvironments(
  workspaceId: string,
  appId: string,
  slots: AppEnvSlot[],
  opts: { defaultBranch?: string; targetId?: string | null } = {},
): Promise<AppEnvironmentRow[]> {
  // production always exists — an app with nowhere to deploy is not an app
  const wanted = Array.from(new Set<AppEnvSlot>([...slots, 'production']))
  const values = wanted.map((slot) => {
    const preset = ENV_DEFAULTS[slot]
    return {
      workspaceId,
      appId,
      name: preset.name,
      slot,
      // the repo's real default branch beats the "main" guess for production
      branchPattern: slot === 'production' ? (opts.defaultBranch ?? preset.branchPattern) : preset.branchPattern,
      autoDeploy: preset.autoDeploy,
      targetId: opts.targetId ?? null,
      order: preset.order,
    }
  })
  return db.insert(appEnvironments).values(values).returning()
}

export async function listEnvironments(workspaceId: string, appId: string): Promise<AppEnvironmentRow[]> {
  return db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, appId), eq(appEnvironments.workspaceId, workspaceId)))
    .orderBy(appEnvironments.order, appEnvironments.name)
}

// ---- status rollup -----------------------------------------------------------------------

export interface AppRollup {
  status: AppStatus
  currentDeploymentId: string | null
  lastDeployedAt: string | null
  version: string | null
  commitSha: string | null
  environment: string | null
  /**
   * What each environment is SERVING: its newest healthy deployment. The newest
   * attempt (`environment` above) is not the answer — a staging deploy does not
   * stop production running, and a failed one leaves the previous version live.
   */
  live: LiveEnvironment[]
}

export interface LiveEnvironment {
  environment: string
  deploymentId: string
  /** the release it runs — null for a manual version (no build behind it) */
  releaseId: string | null
  version: string
  commitSha: string
  deployedAt: string
}

interface LatestDeploymentRow {
  service_id: string
  id: string
  release_id?: string | null
  status: string
  version: string
  commit_sha: string
  environment: string
  created_at: string | Date
  finished_at: string | Date | null
}

interface LatestRunRow {
  project_id: string
  status: string
}

const EMPTY_ROLLUP: AppRollup = {
  status: 'never_deployed',
  currentDeploymentId: null,
  lastDeployedAt: null,
  version: null,
  commitSha: null,
  environment: null,
  live: [],
}

const statusFromDeployment = (status: string): AppStatus => {
  if (status === 'pending' || status === 'in_progress') return 'deploying'
  if (status === 'healthy') return 'healthy'
  return 'failed'
}

/**
 * One rollup pass for a whole page of apps: two DISTINCT ON queries rather than
 * two per app. Apps without a service (or without a deployment) fall through to
 * their pipeline run, so an app that is mid-first-build already reads "deploying".
 */
export async function rollupApplications(
  workspaceId: string,
  apps: ApplicationRow[],
): Promise<Map<string, AppRollup>> {
  const out = new Map<string, AppRollup>()
  if (apps.length === 0) return out

  const serviceIds = [...new Set(apps.map((a) => a.serviceId).filter((v): v is string => !!v))]
  const projectIds = [...new Set(apps.map((a) => a.projectId).filter((v): v is string => !!v))]

  const latestDeploys = new Map<string, LatestDeploymentRow>()
  if (serviceIds.length > 0) {
    const rows = rowsOf<LatestDeploymentRow>(
      await db.execute(sql`
        SELECT DISTINCT ON (d.service_id)
          d.service_id, d.id, d.status::text AS status, d.version, d.commit_sha,
          d.environment::text AS environment, d.created_at, d.finished_at
        FROM ibrahim.deployments d
        WHERE d.workspace_id = ${workspaceId}
          AND d.service_id IN (${sql.join(
            serviceIds.map((v) => sql`${v}::uuid`),
            sql`, `,
          )})
        ORDER BY d.service_id, d.created_at DESC
      `),
    )
    for (const row of rows) latestDeploys.set(row.service_id, row)
  }

  // one healthy row per (service, environment) — what each environment serves now
  const liveByService = new Map<string, LiveEnvironment[]>()
  if (serviceIds.length > 0) {
    const rows = rowsOf<LatestDeploymentRow>(
      await db.execute(sql`
        SELECT DISTINCT ON (d.service_id, d.environment)
          d.service_id, d.id, d.release_id, d.status::text AS status, d.version, d.commit_sha,
          d.environment::text AS environment, d.created_at, d.finished_at
        FROM ibrahim.deployments d
        WHERE d.workspace_id = ${workspaceId}
          AND d.status = 'healthy'
          AND d.service_id IN (${sql.join(
            serviceIds.map((v) => sql`${v}::uuid`),
            sql`, `,
          )})
        ORDER BY d.service_id, d.environment, d.created_at DESC
      `),
    )
    for (const row of rows) {
      const list = liveByService.get(row.service_id) ?? []
      list.push({
        environment: row.environment,
        deploymentId: row.id,
        releaseId: row.release_id ?? null,
        version: row.version,
        commitSha: row.commit_sha,
        deployedAt: new Date(row.finished_at ?? row.created_at).toISOString(),
      })
      liveByService.set(row.service_id, list)
    }
  }

  const latestRuns = new Map<string, LatestRunRow>()
  if (projectIds.length > 0) {
    const rows = rowsOf<LatestRunRow>(
      await db.execute(sql`
        SELECT DISTINCT ON (r.project_id) r.project_id, r.status::text AS status
        FROM ibrahim.pipeline_runs r
        WHERE r.workspace_id = ${workspaceId}
          AND r.project_id IN (${sql.join(
            projectIds.map((v) => sql`${v}::uuid`),
            sql`, `,
          )})
        ORDER BY r.project_id, r.created_at DESC
      `),
    )
    for (const row of rows) latestRuns.set(row.project_id, row)
  }

  for (const app of apps) {
    const deployment = app.serviceId ? latestDeploys.get(app.serviceId) : undefined
    const run = app.projectId ? latestRuns.get(app.projectId) : undefined
    const live = (app.serviceId ? liveByService.get(app.serviceId) : undefined) ?? []

    if (deployment) {
      const status = statusFromDeployment(deployment.status)
      out.set(app.id, {
        // a build running on top of the last deployment — healthy or failed — is
        // "deploying"; reading "failed" there contradicts the live timeline
        status: run?.status === 'queued' || run?.status === 'building' ? 'deploying' : status,
        currentDeploymentId: deployment.id,
        lastDeployedAt: new Date(deployment.finished_at ?? deployment.created_at).toISOString(),
        version: deployment.version,
        commitSha: deployment.commit_sha,
        environment: deployment.environment,
        live,
      })
      continue
    }

    if (run && (run.status === 'queued' || run.status === 'building')) {
      out.set(app.id, { ...EMPTY_ROLLUP, status: 'deploying' })
      continue
    }
    out.set(app.id, EMPTY_ROLLUP)
  }
  return out
}

/**
 * Persist the rollup so list queries can filter on status without recomputing.
 * Best-effort: a failed write only costs a stale filter, never a wrong response —
 * the payload is always built from the freshly-computed value.
 */
export async function persistRollups(rollups: Map<string, AppRollup>, apps: ApplicationRow[]): Promise<void> {
  const stale = apps.filter((app) => {
    const r = rollups.get(app.id)
    return r && (r.status !== app.status || r.currentDeploymentId !== app.currentDeploymentId)
  })
  if (stale.length === 0) return
  await Promise.all(
    stale.map((app) => {
      const r = rollups.get(app.id)!
      return db
        .update(applications)
        .set({ status: r.status, currentDeploymentId: r.currentDeploymentId })
        .where(eq(applications.id, app.id))
    }),
  ).catch(() => undefined)
}

// ---- source binding (A1) ------------------------------------------------------------------

/** Driver for a connection id, workspace-checked. Used by detect and by binding. */
export async function driverForWorkspaceConnection(
  workspaceId: string,
  connectionId: string,
): Promise<GitProviderDriver> {
  return driverForConnection(await loadConnection(workspaceId, connectionId))
}

/**
 * Bind a repository to a new Application by creating the CI `projects` row the
 * shipped pipeline engine already understands — same slug scheme, same webhook
 * token, same default `pipelineSource`. A2 rewrites `pipelineSource` with the
 * generated definition and installs the provider webhook; nothing here runs.
 */
export async function createProjectForApplication(
  workspaceId: string,
  userId: string,
  source: ApplicationSource,
  name: string,
  framework: string | null,
): Promise<typeof projects.$inferSelect> {
  const conn = await loadConnection(workspaceId, source.connectionId)
  const [row] = await db
    .insert(projects)
    .values({
      workspaceId,
      slug: await uniqueProjectSlug(workspaceId, name),
      name,
      gitConnectionId: conn.id,
      repo: source.repo,
      defaultBranch: source.defaultBranch,
      framework,
      // the shipped default — A2 replaces it with { type: 'visual', definition }
      pipelineSource: { type: 'yaml', path: '.ibrahim/pipeline.yml' },
      webhookToken: newProjectToken(),
      createdBy: userId,
    })
    .returning()
  if (!row) throw errors.internal('project insert failed')
  return row
}

// ---- adoption ----------------------------------------------------------------------------

export interface AdoptionSource {
  projectId: string | null
  serviceId: string | null
  name: string
  defaultBranch: string | undefined
  targetId: string | null
}

/**
 * Resolve what an adopt request is actually wrapping. Both ids are validated
 * against the workspace here, so a caller cannot adopt another tenant's rows,
 * and the pair is cross-linked: adopting a project picks up the deploy service
 * that already points at it, and vice versa.
 */
export async function resolveAdoption(
  workspaceId: string,
  input: { projectId?: string; serviceId?: string; name?: string },
): Promise<AdoptionSource> {
  let projectRow: typeof projects.$inferSelect | undefined
  let serviceRow: typeof servicesDeploy.$inferSelect | undefined

  if (input.projectId) {
    ;[projectRow] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.workspaceId, workspaceId)))
      .limit(1)
    if (!projectRow) throw errors.notFound('project', input.projectId)
  }

  if (input.serviceId) {
    ;[serviceRow] = await db
      .select()
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, input.serviceId), eq(servicesDeploy.workspaceId, workspaceId)))
      .limit(1)
    if (!serviceRow) throw errors.notFound('deploy service', input.serviceId)
  }

  if (projectRow && !serviceRow) {
    ;[serviceRow] = await db
      .select()
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.projectId, projectRow.id), eq(servicesDeploy.workspaceId, workspaceId)))
      .orderBy(desc(servicesDeploy.createdAt))
      .limit(1)
  }

  if (serviceRow && !projectRow && serviceRow.projectId) {
    ;[projectRow] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, serviceRow.projectId), eq(projects.workspaceId, workspaceId)))
      .limit(1)
  }

  return {
    projectId: projectRow?.id ?? null,
    serviceId: serviceRow?.id ?? null,
    name: input.name ?? projectRow?.name ?? serviceRow?.name ?? 'Application',
    defaultBranch: projectRow?.defaultBranch,
    targetId: serviceRow?.targetId ?? null,
  }
}

/** Already-adopted rows must not be adopted twice — the second app would fight the first. */
export async function findExistingAdoption(
  workspaceId: string,
  source: AdoptionSource,
): Promise<ApplicationRow | null> {
  const matches = [
    source.projectId ? eq(applications.projectId, source.projectId) : null,
    source.serviceId ? eq(applications.serviceId, source.serviceId) : null,
  ].filter((v): v is NonNullable<typeof v> => v !== null)
  if (matches.length === 0) return null
  const [row] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.workspaceId, workspaceId), or(...matches)))
    .limit(1)
  return row ?? null
}

/**
 * CI projects and deploy services that no Application wraps yet — the "adopt
 * these" list the /apps dashboard shows an existing user on first visit.
 */
export async function listAdoptable(workspaceId: string): Promise<{
  projects: { id: string; name: string; slug: string; repo: string; defaultBranch: string; framework: string | null }[]
  services: { id: string; name: string; slug: string; projectId: string | null; targetId: string }[]
}> {
  const apps = await db
    .select({ projectId: applications.projectId, serviceId: applications.serviceId })
    .from(applications)
    .where(eq(applications.workspaceId, workspaceId))
  const takenProjects = new Set(apps.map((a) => a.projectId).filter(Boolean))
  const takenServices = new Set(apps.map((a) => a.serviceId).filter(Boolean))

  const [projectRows, serviceRows] = await Promise.all([
    db
      .select({
        id: projects.id,
        name: projects.name,
        slug: projects.slug,
        repo: projects.repo,
        defaultBranch: projects.defaultBranch,
        framework: projects.framework,
      })
      .from(projects)
      .where(eq(projects.workspaceId, workspaceId))
      .orderBy(desc(projects.createdAt))
      .limit(200),
    db
      .select({
        id: servicesDeploy.id,
        name: servicesDeploy.name,
        slug: servicesDeploy.slug,
        projectId: servicesDeploy.projectId,
        targetId: servicesDeploy.targetId,
      })
      .from(servicesDeploy)
      .where(eq(servicesDeploy.workspaceId, workspaceId))
      .orderBy(desc(servicesDeploy.createdAt))
      .limit(200),
  ])

  return {
    projects: projectRows.filter((p) => !takenProjects.has(p.id)),
    services: serviceRows.filter((s) => !takenServices.has(s.id)),
  }
}

/** Validate that referenced CI/deploy rows belong to this workspace before linking. */
export async function assertLinksInWorkspace(
  workspaceId: string,
  links: { projectId?: string | null; serviceId?: string | null },
): Promise<void> {
  if (links.projectId) {
    const [row] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, links.projectId), eq(projects.workspaceId, workspaceId)))
      .limit(1)
    if (!row) throw errors.notFound('project', links.projectId)
  }
  if (links.serviceId) {
    const [row] = await db
      .select({ id: servicesDeploy.id })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, links.serviceId), eq(servicesDeploy.workspaceId, workspaceId)))
      .limit(1)
    if (!row) throw errors.notFound('deploy service', links.serviceId)
  }
}

// ---- where an application actually runs (A5) ------------------------------------------------

export interface AppDeployContext {
  service: typeof servicesDeploy.$inferSelect
  target: DeployTargetRow
  /** k8s namespace, or '' for targets that have none */
  namespace: string
  /** the Deployment/container name the shipped driver patches */
  deploymentName: string
  containerName: string
  port: number
  /** the environment's traffic router — an `aws_alb` one names the load balancer DNS points at */
  trafficRouter?: unknown
  workspaceId?: string
}

/**
 * Resolve the running shape of an app+environment: the deploy service, its
 * target, and the names the shipped `kubernetes` driver already uses. Domains
 * and scaling both need this, and both must derive it the same way as the
 * driver — a second guess at the Deployment name would silently act on nothing.
 */
export async function resolveAppTarget(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<AppDeployContext> {
  if (!app.serviceId) {
    throw errors.conflict(
      'not_provisioned',
      'This application has not been deployed yet. Deploy it once so there is something to configure.',
    )
  }
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, app.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  if (!service) throw errors.notFound('deploy service', app.serviceId)

  // the environment's own target wins; the service's is the app-wide default —
  // and the names are this environment's, the same projection the deploy runner
  // uses, so Scaling/Domains/Stop act on the workload this environment deployed
  const workload = await workloadForApp(app, service, environment.slot, environment)
  const target = workload.target
  const cfg = (workload.service.deployConfig ?? {}) as Record<string, unknown>
  const targetCfg = (target.config ?? {}) as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const namespace = str(cfg.namespace) || str(targetCfg.namespace) || (target.type === 'kubernetes' ? 'default' : '')

  return {
    service: workload.service,
    target,
    namespace,
    deploymentName: str(cfg.deployment) || str(cfg.service) || workload.name || app.slug,
    containerName: str(cfg.container) || app.slug,
    port: typeof cfg.port === 'number' ? cfg.port : 3000,
    trafficRouter: environment.trafficRouter ?? null,
    workspaceId: app.workspaceId,
  }
}

// ---- serialization -----------------------------------------------------------------------

export const serializeEnvironment = (row: AppEnvironmentRow) => ({
  id: row.id,
  appId: row.appId,
  name: row.name,
  slot: row.slot,
  branchPattern: row.branchPattern,
  autoDeploy: row.autoDeploy,
  targetId: row.targetId,
  namespace: row.namespace ?? null,
  trafficRouter: row.trafficRouter ?? null,
  requiresApproval: row.requiresApproval,
  order: row.order,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export interface SerializeAppExtras {
  rollup?: AppRollup
  environments?: AppEnvironmentRow[]
  repo?: { repo: string; defaultBranch: string; framework: string | null } | null
}

export const serializeApplication = (row: ApplicationRow, extras: SerializeAppExtras = {}) => {
  const rollup = extras.rollup
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    kind: row.kind as AppKind,
    projectId: row.projectId,
    serviceId: row.serviceId,
    detected: row.detected,
    config: row.config,
    status: (rollup?.status ?? row.status) as AppStatus,
    currentDeploymentId: rollup?.currentDeploymentId ?? row.currentDeploymentId,
    lastDeployedAt: rollup?.lastDeployedAt ?? null,
    version: rollup?.version ?? null,
    commitSha: rollup?.commitSha ?? null,
    lastEnvironment: rollup?.environment ?? null,
    liveEnvironments: rollup?.live ?? [],
    labels: row.labels,
    archivedAt: row.archivedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(extras.environments ? { environments: extras.environments.map(serializeEnvironment) } : {}),
    ...(extras.repo !== undefined ? { repo: extras.repo } : {}),
  }
}

/** Repo metadata for the app cards — one query for the whole page. */
export async function loadRepos(
  projectIds: string[],
): Promise<Map<string, { repo: string; defaultBranch: string; framework: string | null }>> {
  const out = new Map<string, { repo: string; defaultBranch: string; framework: string | null }>()
  if (projectIds.length === 0) return out
  const rows = await db
    .select({
      id: projects.id,
      repo: projects.repo,
      defaultBranch: projects.defaultBranch,
      framework: projects.framework,
    })
    .from(projects)
    .where(inArray(projects.id, projectIds))
  for (const row of rows) out.set(row.id, { repo: row.repo, defaultBranch: row.defaultBranch, framework: row.framework })
  return out
}

/** Deployment history for one app — the A6 version list reads this too. */
export async function listAppDeployments(app: ApplicationRow, limit: number) {
  if (!app.serviceId) return []
  return db
    .select()
    .from(deployments)
    .where(and(eq(deployments.serviceId, app.serviceId), eq(deployments.workspaceId, app.workspaceId)))
    .orderBy(desc(deployments.createdAt))
    .limit(limit)
}
