import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { loadTarget, type DeployTargetRow, type ServiceDeployRow } from '../deployments/service.js'
import { deployConfigFor } from './provision.js'
import { recipeOf, runtimeOf } from './recipes.js'
import type { AppConfig } from './schemas.js'
import { listEnvironments, type ApplicationRow } from './service.js'

/**
 * One application, several environments, ONE deploy service.
 *
 * Provisioning writes a single `services_deploy` row per application, and the
 * names inside its `deployConfig` (the k8s Deployment, the docker container, the
 * Swarm service, the pm2 process, the install dir) are the application's slug.
 * Without this module every environment deployed onto that one workload: staging
 * replaced production's container, production replaced staging's, and both
 * environments ran whichever commit shipped last.
 *
 * The fix is applied at DEPLOY time, not stored: the row keeps the shape it
 * always had (the production shape), and each environment gets a deterministic
 * projection of it —
 *
 *  - production keeps the bare slug, so every workload that is live today stays
 *    exactly where it is;
 *  - any other slot runs as `<slug>-<slot>` (a Deployment, Service, Ingress, env
 *    Secret and HPA of its own on Kubernetes; its own container, process or
 *    folder on a host);
 *  - an environment whose HOST is already serving another environment of the
 *    same app publishes on `port + 1000·n` instead, because two containers both
 *    publishing `-p 3000:3000` on one machine is the same collision one level
 *    down. On separate hosts the port is left alone.
 *  - the environment's own deploy target wins over the service's — the service
 *    remembers only the environment that happened to be deployed first.
 *
 * A name somebody chose by hand (a Deployment called something else, a deploy
 * script that is not the one we generated) is NOT rewritten: guessing at a
 * hand-written script is how a deploy acts on something else. Those cases come
 * back as `notes`, which the runner writes into the deploy log, so the shared
 * workload is visible instead of silent.
 */

export const PRIMARY_SLOT = 'production'
/** How far apart two environments' host ports sit when they share a host. */
export const HOST_PORT_STEP = 1000
/** Leaves room for the `-env` / `-ibrahim` / `-tls` suffixes under k8s's 63. */
const MAX_NAME = 52

export function workloadNameFor(slug: string, slot: string): string {
  if (slot === PRIMARY_SLOT) return slug
  const suffix = `-${slot}`
  return `${slug.slice(0, MAX_NAME - suffix.length).replace(/-+$/, '')}${suffix}`
}

interface EnvLike {
  slot: string
  order: number
  targetId: string | null
}

/** RFC 1123 label — what Kubernetes accepts as a namespace name. */
export const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

/**
 * The namespace a NEW environment is offered: its slot, under the target's own
 * namespace when that is not `default` (`shop` → `shop-staging`), so the
 * environments of one product sit together. Production keeps the target's.
 */
export function suggestedNamespace(targetNamespace: string | null | undefined, slot: string): string {
  const base = (targetNamespace ?? '').trim()
  if (slot === PRIMARY_SLOT) return base || 'default'
  const name = !base || base === 'default' ? slot : `${base}-${slot}`
  return name.slice(0, 63).replace(/-+$/, '')
}

/**
 * How many environments of this app deploy onto the same target ahead of this
 * one. Production ranks first (it owns the port it has always owned), then the
 * environments in their display order. Two environments sharing a SLOT are one
 * deployment environment, so a slot is counted once.
 */
export function hostShareIndex(envs: EnvLike[], fallbackTargetId: string, slot: string): number {
  const seen = new Set<string>()
  const ranked = [...envs]
    .sort((a, b) => Number(b.slot === PRIMARY_SLOT) - Number(a.slot === PRIMARY_SLOT) || a.order - b.order)
    .filter((env) => (seen.has(env.slot) ? false : (seen.add(env.slot), true)))
  const mine = ranked.find((env) => env.slot === slot)
  if (!mine) return 0
  const host = mine.targetId ?? fallbackTargetId
  let index = 0
  for (const env of ranked) {
    if (env.slot === slot) break
    if ((env.targetId ?? fallbackTargetId) === host) index++
  }
  return index
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The image the stored config pulls, minus the `{version}` the runner fills in. */
const imageBaseOf = (cfg: Record<string, unknown>, slug: string): string =>
  str(cfg.image).replace(/:\{version\}$/, '') || `local/${slug}`

const suffixPath = (path: string, slot: string): string => `${path.replace(/\/+$/, '')}-${slot}`

export interface ScopeInput {
  app: ApplicationRow
  slot: string
  targetType: string
  targetConfig: Record<string, unknown>
  deployConfig: Record<string, unknown>
  healthCheck: unknown
  /** 0 = this environment owns the port on its host */
  shareIndex: number
  /** the environment's own namespace (Kubernetes); null = the service's */
  namespace?: string | null
}

export interface ScopedConfig {
  name: string
  deployConfig: Record<string, unknown>
  healthCheck: unknown
  hostPortShift: number
  /** the stored script, when the one that runs is a projection of it */
  approvalScript: string | null
  notes: string[]
  /** set when this environment deploys into a namespace of its own, which the runner creates if missing */
  ownNamespace?: string
}

/**
 * Pure: the deploy config one environment runs with. Exported for tests; the
 * runner and `resolveAppTarget` reach it through `workloadForEnvironment`.
 */
export function scopeDeployConfig(input: ScopeInput): ScopedConfig {
  const { app, slot, targetType } = input
  const stored = input.deployConfig
  const name = workloadNameFor(app.slug, slot)
  const shift = input.shareIndex * HOST_PORT_STEP
  const unchanged: ScopedConfig = {
    name,
    deployConfig: stored,
    healthCheck: input.healthCheck,
    hostPortShift: 0,
    approvalScript: null,
    notes: [],
  }
  // Vercel and Railway keep their own environments (a preview vs production
  // deployment, a Railway environment id) — there is no shared workload to split.
  if (targetType === 'vercel' || targetType === 'railway') return unchanged

  // An environment with a namespace of its own: the namespace separates it, so
  // it keeps the bare slug and every app in that environment reaches every other
  // by the same short name it uses in production. Only when the namespace really
  // differs from the service's — the same namespace twice is the shipped case.
  const ownNamespace = targetType === 'kubernetes' ? (input.namespace ?? '').trim() : ''
  const storedNamespace =
    str(stored.namespace) || str(input.targetConfig.namespace) || 'default'
  if (ownNamespace && ownNamespace !== storedNamespace) {
    const cfg: Record<string, unknown> = { ...stored, namespace: ownNamespace }
    const notes: string[] = [`${slot} deploys into its own namespace ${ownNamespace}`]
    const current = str(cfg.deployment)
    if (current && current !== app.slug) {
      notes.push(`the deploy config names Deployment "${current}" by hand, so it is used as written in ${ownNamespace}`)
    }
    return {
      name: current || app.slug,
      deployConfig: { ...cfg, deployment: current || app.slug },
      healthCheck: input.healthCheck,
      hostPortShift: 0,
      approvalScript: null,
      notes,
      ownNamespace,
    }
  }

  if (name === app.slug && shift === 0) return unchanged

  const notes: string[] = []
  const cfg: Record<string, unknown> = { ...stored }
  let healthCheck = input.healthCheck
  let approvalScript: string | null = null
  let appliedShift = 0

  const shiftHealthCheck = (fromPort: number): void => {
    const hc = healthCheck as { port?: unknown } | null
    if (hc && typeof hc.port === 'number' && hc.port === fromPort) healthCheck = { ...hc, port: fromPort + appliedShift }
  }

  if (targetType === 'kubernetes') {
    const current = str(cfg.deployment)
    if (!current || current === app.slug) cfg.deployment = name
    else if (current !== name) {
      notes.push(
        `the deploy config names Deployment "${current}" by hand, so every environment of this app deploys onto it`,
      )
    }
    // the pods' port is inside the cluster — nothing to collide with on a host
    return { name, deployConfig: cfg, healthCheck, hostPortShift: 0, approvalScript: null, notes }
  }

  if (targetType === 'docker_swarm') {
    const current = str(cfg.service)
    if (!current || current === app.slug) cfg.service = name
    else if (current !== name) {
      notes.push(`the deploy config names Swarm service "${current}" by hand, so every environment of this app deploys onto it`)
    }
    // the routing mesh publishes a port cluster-wide: two services cannot share it
    if (shift && typeof cfg.publishPort === 'number') {
      appliedShift = shift
      shiftHealthCheck(cfg.publishPort)
      cfg.publishPort = cfg.publishPort + shift
      notes.push(`another environment of this app already publishes on this swarm, so ${slot} publishes on :${cfg.publishPort}`)
    }
    return { name, deployConfig: cfg, healthCheck, hostPortShift: appliedShift, approvalScript: null, notes }
  }

  if (targetType === 'ssh' || targetType === 'agent') {
    const script = str(stored.deployScript)
    const appCfg = (app.config ?? {}) as AppConfig
    const imageBase = imageBaseOf(stored, app.slug)
    const namespace = str(stored.namespace)
    const generated = (forApp: ApplicationRow, forCfg: AppConfig, hostPortShift: number): string =>
      str(deployConfigFor(targetType, forApp, imageBase, forCfg, namespace, input.targetConfig, { hostPortShift }).deployScript)

    if (!script || script !== generated(app, appCfg, 0)) {
      notes.push(
        'this app deploys with a deploy script that is not the generated one, so Ibrahim cannot give ' +
          `${slot} its own container or port — if the script names a fixed container, every environment on this host replaces it`,
      )
      return { ...unchanged, notes }
    }

    // Our own script: regenerate it for this environment's name, folder and port.
    const runtime = runtimeOf(appCfg)
    let scopedCfg: AppConfig = { ...appCfg }
    if (name !== app.slug) {
      if (scopedCfg.installDir) scopedCfg = { ...scopedCfg, installDir: suffixPath(scopedCfg.installDir, slot) }
      if (scopedCfg.webRoot) scopedCfg = { ...scopedCfg, webRoot: suffixPath(scopedCfg.webRoot, slot) }
    }
    let containerShift = 0
    if (shift && runtime === 'script') {
      // a bare process binds the port itself: move the port it is told to use
      const base = appCfg.port ?? (recipeOf(appCfg) === 'java_jar' ? 8080 : 3000)
      appliedShift = shift
      shiftHealthCheck(base)
      scopedCfg = { ...scopedCfg, port: base + shift }
      notes.push(`another environment of this app already runs on this host, so ${slot} listens on :${base + shift}`)
    } else if (shift && runtime !== 'static') {
      // a container keeps its own port and is PUBLISHED on another one
      const base = typeof stored.port === 'number' ? stored.port : appCfg.port
      if (base) {
        appliedShift = shift
        containerShift = shift
        shiftHealthCheck(base)
        // what a load balancer in front of the host must point at (traffic-router.ts)
        cfg.hostPort = base + shift
        notes.push(`another environment of this app already runs on this host, so ${slot} is published on :${base + shift}`)
      }
    }
    const scoped = deployConfigFor(
      targetType,
      { ...app, slug: name },
      imageBase,
      scopedCfg,
      namespace,
      input.targetConfig,
      { hostPortShift: containerShift },
    )
    cfg.deployScript = scoped.deployScript
    if (typeof scoped.port === 'number' && runtime === 'script') cfg.port = scoped.port
    // The approval was taken on the STORED script. What runs is the same script
    // with the platform's own name/port projection applied — the `{version}`
    // substitution precedent — so the approval is checked against what was approved.
    approvalScript = script
    return { name, deployConfig: cfg, healthCheck, hostPortShift: appliedShift, approvalScript, notes }
  }

  return unchanged
}

export interface EnvironmentWorkload {
  /** the service as this environment deploys it: its own target and names */
  service: ServiceDeployRow
  target: DeployTargetRow
  name: string
  hostPortShift: number
  approvalScript: string | null
  notes: string[]
  ownNamespace: string | null
}

/**
 * The service and target one deployment environment actually deploys onto. A
 * service no Application owns is returned exactly as stored.
 */
export async function workloadForEnvironment(service: ServiceDeployRow, slot: string): Promise<EnvironmentWorkload> {
  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.serviceId, service.id), eq(applications.workspaceId, service.workspaceId)))
    .limit(1)
  if (!app) {
    const target = await loadTarget(service.workspaceId, service.targetId)
    return { service, target, name: '', hostPortShift: 0, approvalScript: null, notes: [], ownNamespace: null }
  }
  return workloadForApp(app, service, slot)
}

export async function workloadForApp(
  app: ApplicationRow,
  service: ServiceDeployRow,
  slot: string,
  /** the environment row, when the caller has it (two rows may share a slot) */
  environment?: { slot: string; targetId: string | null; namespace?: string | null },
): Promise<EnvironmentWorkload> {
  const envs = await listEnvironments(app.workspaceId, app.id)
  const env = environment ?? [...envs].sort((a, b) => a.order - b.order).find((e) => e.slot === slot)
  const targetId = env?.targetId ?? service.targetId
  const target = await loadTarget(app.workspaceId, targetId)
  const scoped = scopeDeployConfig({
    app,
    slot,
    targetType: target.type,
    targetConfig: (target.config as Record<string, unknown> | null) ?? {},
    deployConfig: (service.deployConfig as Record<string, unknown> | null) ?? {},
    healthCheck: service.healthCheck,
    shareIndex: hostShareIndex(envs, service.targetId, slot),
    namespace: env?.namespace ?? null,
  })
  return {
    service: {
      ...service,
      targetId,
      deployConfig: scoped.deployConfig,
      healthCheck: scoped.healthCheck as ServiceDeployRow['healthCheck'],
    },
    target,
    name: scoped.name,
    hostPortShift: scoped.hostPortShift,
    approvalScript: scoped.approvalScript,
    notes: scoped.notes,
    ownNamespace: scoped.ownNamespace ?? null,
  }
}
