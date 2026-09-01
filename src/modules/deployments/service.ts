import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { deployments, deployTargets, envVars, secretGroups, servicesDeploy } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { getQueue } from '../../queue/index.js'
import { registerCountProvider } from '../overview/registry.js'
import type { DeployEnvironment, TriggeredBy } from './schemas.js'

export type DeployTargetRow = typeof deployTargets.$inferSelect
export type ServiceDeployRow = typeof servicesDeploy.$inferSelect
export type DeploymentRow = typeof deployments.$inferSelect
export type EnvVarRow = typeof envVars.$inferSelect
export type SecretGroupRow = typeof secretGroups.$inferSelect

export async function loadTarget(workspaceId: string, id: string): Promise<DeployTargetRow> {
  const [row] = await db
    .select()
    .from(deployTargets)
    .where(and(eq(deployTargets.id, id), eq(deployTargets.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('deploy target', id)
  return row
}

/**
 * Where this workspace deploys when nobody said.
 *
 * A hosted platform never asks "which machine" because it owns them all. We own
 * none, so the host has to be named — but naming it once per WORKSPACE is enough,
 * and asking on every New Application wizard was the actual defect: an app made
 * without an answer had `targetId: null` on every environment and its first
 * Deploy could only fail.
 *
 * The flagged default wins. Failing that, a workspace with exactly one target has
 * only one possible answer, so it is not a guess — and a workspace with several
 * and no flag gets `null`, because picking one for the user there WOULD be a guess.
 */
export async function resolveDefaultTargetId(workspaceId: string): Promise<string | null> {
  // flag first, so two rows are enough to answer both questions: is one flagged,
  // and is there more than one at all
  const rows = await db
    .select({ id: deployTargets.id, isDefault: deployTargets.isDefault })
    .from(deployTargets)
    .where(eq(deployTargets.workspaceId, workspaceId))
    .orderBy(desc(deployTargets.isDefault), deployTargets.createdAt)
    .limit(2)
  if (rows.length === 0) return null
  if (rows[0]!.isDefault) return rows[0]!.id
  return rows.length === 1 ? rows[0]!.id : null
}

export async function loadServiceDeploy(workspaceId: string, id: string): Promise<ServiceDeployRow> {
  const [row] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, id), eq(servicesDeploy.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('service', id)
  return row
}

export async function loadDeployment(workspaceId: string, id: string): Promise<DeploymentRow> {
  const [row] = await db
    .select()
    .from(deployments)
    .where(and(eq(deployments.id, id), eq(deployments.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('deployment', id)
  return row
}

export async function loadSecretGroup(workspaceId: string, id: string): Promise<SecretGroupRow> {
  const [row] = await db
    .select()
    .from(secretGroups)
    .where(and(eq(secretGroups.id, id), eq(secretGroups.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('secret group', id)
  return row
}

/** Per-workspace unique service slug (§3.1) — suffix on collision. */
export async function uniqueServiceSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || 'service'
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`
    const [hit] = await db
      .select({ id: servicesDeploy.id })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.workspaceId, workspaceId), eq(servicesDeploy.slug, candidate)))
      .limit(1)
    if (!hit || hit.id === excludeId) return candidate
  }
  return `${base}-${Date.now().toString(36)}`
}

/** Create the deployment row + enqueue the runner job (§13.2). */
export async function triggerDeployment(
  service: ServiceDeployRow,
  input: {
    environment: DeployEnvironment
    version: string
    commitSha?: string
    /** PLAN_11 §22 — the immutable release being shipped, when there is one */
    releaseId?: string | null
    triggeredBy: TriggeredBy
    createdBy?: string | null
  },
): Promise<DeploymentRow> {
  const [row] = await db
    .insert(deployments)
    .values({
      workspaceId: service.workspaceId,
      serviceId: service.id,
      environment: input.environment,
      releaseId: input.releaseId ?? null,
      version: input.version,
      commitSha: input.commitSha ?? '',
      strategy: service.strategy,
      triggeredBy: input.triggeredBy,
      createdBy: input.createdBy ?? null,
    })
    .returning()
  if (!row) throw errors.internal('deployment insert failed')
  await getQueue('deployments').add('deploy', {
    meta: { workspaceId: service.workspaceId, enqueuedAt: new Date().toISOString() },
    deploymentId: row.id,
  })
  return row
}

/**
 * Previous version to roll back to: the most recent deployment of the same
 * service+environment that reached `healthy` before the given one (§13.3).
 */
export async function findRollbackCandidate(from: DeploymentRow): Promise<DeploymentRow | null> {
  const [row] = await db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, from.serviceId),
        eq(deployments.environment, from.environment),
        ne(deployments.id, from.id),
        or(eq(deployments.status, 'healthy'), eq(deployments.status, 'rolled_back')),
        lt(deployments.createdAt, from.createdAt),
      ),
    )
    .orderBy(desc(deployments.createdAt), desc(deployments.id))
    .limit(1)
  return row ?? null
}

/** §13.2 timeline: which version is live per environment (latest healthy deployment). */
export async function serviceTimeline(
  serviceId: string,
): Promise<Record<DeployEnvironment, null | Record<string, unknown>>> {
  const envs: DeployEnvironment[] = ['dev', 'staging', 'production']
  const out = Object.fromEntries(envs.map((e) => [e, null])) as Record<DeployEnvironment, null | Record<string, unknown>>
  await Promise.all(
    envs.map(async (environment) => {
      const [row] = await db
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.serviceId, serviceId),
            eq(deployments.environment, environment),
            eq(deployments.status, 'healthy'),
          ),
        )
        .orderBy(desc(deployments.createdAt), desc(deployments.id))
        .limit(1)
      if (row) {
        out[environment] = {
          deploymentId: row.id,
          version: row.version,
          commitSha: row.commitSha,
          deployedAt: row.finishedAt ?? row.createdAt,
        }
      }
    }),
  )
  return out
}

// ---- env vars & secret groups (§13.4) ----------------------------------------------

/**
 * Env for a deploy: non-secret values from the table, secret values from the
 * vault. `secretValues` feeds the log masker (§22.7) — only secrets are
 * scrubbed, plain values (e.g. NODE_ENV=production) stay readable.
 */
export async function resolveEnvVars(
  serviceId: string,
  environment: DeployEnvironment,
): Promise<{ env: Record<string, string>; secretValues: string[] }> {
  const rows = await db
    .select()
    .from(envVars)
    .where(and(eq(envVars.serviceId, serviceId), eq(envVars.environment, environment)))
  const env: Record<string, string> = {}
  const secretValues: string[] = []
  for (const row of rows) {
    if (row.isSecret) {
      const value = await vault.get('env_var', row.id, 'value')
      if (value !== null) {
        env[row.key] = value
        secretValues.push(value)
      }
    } else {
      env[row.key] = row.value ?? ''
    }
  }
  return { env, secretValues }
}

/**
 * §13.4 secret-group injection: workspace-scoped groups always apply; project/
 * service-scoped groups apply when they match. Narrower scope wins on key clash.
 */
export async function resolveGroupSecrets(
  workspaceId: string,
  match: { projectId?: string | null; serviceId?: string | null },
): Promise<Record<string, string>> {
  const conds = [and(eq(secretGroups.workspaceId, workspaceId), eq(secretGroups.scope, 'workspace'), isNull(secretGroups.projectId))!]
  if (match.projectId) {
    conds.push(and(eq(secretGroups.workspaceId, workspaceId), eq(secretGroups.scope, 'project'), eq(secretGroups.projectId, match.projectId))!)
  }
  if (match.serviceId) {
    conds.push(and(eq(secretGroups.workspaceId, workspaceId), eq(secretGroups.scope, 'service'), eq(secretGroups.serviceId, match.serviceId))!)
  }
  const groups = await db
    .select()
    .from(secretGroups)
    .where(or(...conds))
  const order: Record<string, number> = { workspace: 0, project: 1, service: 2 }
  groups.sort((a, b) => order[a.scope]! - order[b.scope]!)
  const out: Record<string, string> = {}
  for (const group of groups) Object.assign(out, await vault.getAll('secret_group', group.id))
  return out
}

// ---- §19 overview count ------------------------------------------------------------

registerCountProvider('deploymentsToday', async (workspaceId) => {
  const startOfDay = new Date()
  startOfDay.setUTCHours(0, 0, 0, 0)
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(deployments)
    .where(and(eq(deployments.workspaceId, workspaceId), gte(deployments.createdAt, startOfDay.toISOString())))
  return row?.count ?? 0
})

/** Batch loader for list serialization (avoids N+1 on target names). */
export async function targetsById(workspaceId: string, ids: string[]): Promise<Map<string, DeployTargetRow>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .select()
    .from(deployTargets)
    .where(and(eq(deployTargets.workspaceId, workspaceId), inArray(deployTargets.id, [...new Set(ids)])))
  return new Map(rows.map((r) => [r.id, r]))
}
