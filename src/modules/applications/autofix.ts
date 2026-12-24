import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, appFailures, applications } from '../../db/schema/applications.js'
import { envVars, servicesDeploy } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { loadTarget } from '../deployments/service.js'
// A4 owns the production guard and the "is there anywhere to write" check now —
// one implementation, so a new write path cannot forget either one
import { assertEnvironmentConfirmed, serviceIdOrThrow } from './environments.js'
import { gatedDeploy } from './approvals.js'
import { resolveEnvironment } from './provision.js'
import type { AppFailureRow } from './explain.js'
import type { FixAction } from './explain.rules.js'
import { credentialsFor, ensurePullSecret, registryConfiguredFor } from './registry.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 A3 — "Fix Automatically" (§14).
 *
 * The button executes THE ACTION STORED ON THE FAILURE ROW and nothing else.
 * The caller may supply a value (the env var's contents) and a confirmation,
 * never an action, a target or a command: an autofix endpoint that took an
 * arbitrary action from the request body would be a remote-execution hole
 * wearing a friendly label.
 *
 * Every action goes through a shipped write path (`env_vars`, `services_deploy`,
 * `applications.config`, the deploy runner). Nothing here shells out.
 *
 * This file, not `explain.ts`, imports `provision.ts` — the classifier is
 * called from the timeline, and the timeline must not reach the runners.
 */

export interface AutofixInput {
  app: ApplicationRow
  failure: AppFailureRow
  actorId: string
  /** value the user typed for `needs: ["value"]` actions */
  value?: string
  isSecret?: boolean
  /** §38 Rule 8 — production writes demand the environment name back, typed */
  confirmEnvironment?: string
}

export interface AutofixResult {
  action: FixAction
  applied: boolean
  message: string
  /** true when the change only takes effect on the next deploy */
  redeployRequired: boolean
  deploymentId?: string | null
  runId?: string | null
}

interface StoredFix {
  action: FixAction | null
  target?: string
  params?: Record<string, unknown>
  label?: string
  needs?: string[]
  text?: string
}

/** The environment this failure happened in — falls back to the app's default. */
async function environmentFor(app: ApplicationRow, failure: AppFailureRow): Promise<AppEnvironmentRow> {
  if (failure.environmentId) {
    const [row] = await db
      .select()
      .from(appEnvironments)
      .where(and(eq(appEnvironments.id, failure.environmentId), eq(appEnvironments.appId, app.id)))
      .limit(1)
    if (row) return row
  }
  return resolveEnvironment(app.workspaceId, app.id, undefined)
}

/** `512Mi` → `1Gi`-ish. Parses the k8s quantity, multiplies, keeps the unit. */
export function scaleMemory(quantity: string, factor: number): string {
  const match = /^(\d+(?:\.\d+)?)\s*(Ei|Pi|Ti|Gi|Mi|Ki|E|P|T|G|M|K|m)?$/.exec(quantity.trim())
  if (!match) return quantity
  const value = Number(match[1]) * factor
  const unit = match[2] ?? ''
  return `${Number.isInteger(value) ? value : Math.ceil(value)}${unit}`
}

// ---- the actions ---------------------------------------------------------------------------

async function addEnvVar(input: AutofixInput, environment: AppEnvironmentRow, params: Record<string, unknown>) {
  const key = typeof params.key === 'string' ? params.key : ''
  if (!key) throw errors.badRequest('missing_key', 'This fix does not know which variable to add')
  if (input.value === undefined || input.value === '') {
    throw errors.badRequest('value_required', `Provide a value for ${key}`)
  }
  const serviceId = serviceIdOrThrow(input.app)
  const isSecret = input.isSecret ?? /secret|token|password|key|dsn|url/i.test(key)

  const [row] = await db
    .insert(envVars)
    .values({
      workspaceId: input.app.workspaceId,
      serviceId,
      environment: environment.slot,
      key,
      value: isSecret ? null : input.value,
      isSecret,
    })
    .onConflictDoUpdate({
      target: [envVars.serviceId, envVars.environment, envVars.key],
      set: { value: isSecret ? null : input.value, isSecret, updatedAt: new Date().toISOString() },
    })
    .returning()
  if (!row) throw errors.internal('env var upsert failed')
  // secret material never sits in the table (§28) — the row holds NULL, the vault holds the value
  if (isSecret) await vault.put(input.app.workspaceId, 'env_var', row.id, 'value', input.value)
  else await vault.remove('env_var', row.id, 'value')

  return {
    applied: true,
    redeployRequired: true,
    message: `${key} added to ${environment.name}. Deploy again to pick it up.`,
  }
}

async function changePort(input: AutofixInput, environment: AppEnvironmentRow, params: Record<string, unknown>) {
  const port = Number(params.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw errors.badRequest('invalid_port', 'This fix does not know which port to use')
  }
  const config = { ...((input.app.config ?? {}) as Record<string, unknown>), port }
  await db.update(applications).set({ config }).where(eq(applications.id, input.app.id))

  if (input.app.serviceId) {
    const [service] = await db
      .select()
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, input.app.serviceId), eq(servicesDeploy.workspaceId, input.app.workspaceId)))
      .limit(1)
    if (service) {
      const deployConfig = { ...((service.deployConfig ?? {}) as Record<string, unknown>), port }
      const healthCheck = { ...((service.healthCheck ?? { type: 'tcp' }) as Record<string, unknown>), port }
      await db.update(servicesDeploy).set({ deployConfig, healthCheck }).where(eq(servicesDeploy.id, service.id))
    }
  }
  return {
    applied: true,
    redeployRequired: true,
    message: `Port set to ${port} for ${input.app.name}. Deploy again to apply it.`,
  }
}

async function raiseMemory(input: AutofixInput, _environment: AppEnvironmentRow, params: Record<string, unknown>) {
  const serviceId = serviceIdOrThrow(input.app)
  const factor = Number(params.factor ?? 2) || 2
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, input.app.workspaceId)))
    .limit(1)
  if (!service) throw errors.notFound('deploy service', serviceId)

  const deployConfig = { ...((service.deployConfig ?? {}) as Record<string, unknown>) }
  const resources = { ...((deployConfig.resources ?? {}) as Record<string, unknown>) }
  const limits = { ...((resources.limits ?? {}) as Record<string, unknown>) }
  const requests = { ...((resources.requests ?? {}) as Record<string, unknown>) }
  const current = typeof limits.memory === 'string' ? limits.memory : '512Mi'
  const raised = scaleMemory(current, factor)
  limits.memory = raised
  if (typeof requests.memory === 'string') requests.memory = scaleMemory(requests.memory, factor)
  resources.limits = limits
  resources.requests = requests
  deployConfig.resources = resources
  await db.update(servicesDeploy).set({ deployConfig }).where(eq(servicesDeploy.id, service.id))

  return {
    applied: true,
    redeployRequired: true,
    message: `Memory limit raised from ${current} to ${raised}. Deploy again to apply it.`,
  }
}

async function setRegistryCredentials(input: AutofixInput, environment: AppEnvironmentRow) {
  if (!(await registryConfiguredFor(input.app.workspaceId))) {
    throw errors.badRequest(
      'registry_unconfigured',
      'No container registry is configured for this platform. Set it in Settings before retrying.',
    )
  }
  const creds = await credentialsFor(input.app.workspaceId)
  if (!creds) throw errors.badRequest('registry_unconfigured', 'The registry has no stored credentials')

  const targetId = environment.targetId
  if (!targetId) {
    throw errors.conflict('target_required', `Environment "${environment.name}" has no deploy target`)
  }
  const target = await loadTarget(input.app.workspaceId, targetId)
  if (target.type !== 'kubernetes') {
    return {
      applied: false,
      redeployRequired: false,
      message: `This target (${target.type}) pulls with the host's own docker login — check the credentials on the host.`,
    }
  }
  const namespace =
    (typeof (target.config as Record<string, unknown>).namespace === 'string'
      ? ((target.config as Record<string, unknown>).namespace as string)
      : '') || 'default'
  await ensurePullSecret(target, namespace, creds)
  return {
    applied: true,
    redeployRequired: true,
    message: `Pull credentials re-applied in ${namespace}. Deploy again to retry the image pull.`,
  }
}

async function retry(input: AutofixInput, environment: AppEnvironmentRow) {
  const result = await gatedDeploy(input.app, environment, { actorId: input.actorId })
  if (result.phase === 'awaiting_approval') {
    // a gated environment: the retry became an approval request, nothing deployed yet
    return { applied: false, redeployRequired: false, message: result.message, deploymentId: null, runId: null }
  }
  return {
    applied: true,
    redeployRequired: false,
    message: `Deploying ${input.app.name} to ${environment.name} again.`,
    deploymentId: result.deploymentId,
    runId: result.runId,
  }
}

// ---- entry point ---------------------------------------------------------------------------

/**
 * Execute the failure's stored fix. Records the outcome on the failure row —
 * the explanation itself stays immutable, only `resolvedBy`/`resolvedAt` move,
 * so "what broke" survives "what we did about it".
 */
export async function applyAutofix(input: AutofixInput): Promise<AutofixResult> {
  const fix = (input.failure.fix ?? {}) as StoredFix
  const action = fix.action
  if (!action) {
    throw errors.conflict('not_automatable', 'This failure has no automatic fix — follow the recommended steps instead')
  }
  const environment = await environmentFor(input.app, input.failure)
  const params = fix.params ?? {}

  // a retry re-runs the same deploy; everything else edits configuration
  assertEnvironmentConfirmed(environment, input.confirmEnvironment)

  let outcome: { applied: boolean; redeployRequired: boolean; message: string; deploymentId?: string | null; runId?: string | null }
  switch (action) {
    case 'add_env_var':
      outcome = await addEnvVar(input, environment, params)
      break
    case 'change_port':
      outcome = await changePort(input, environment, params)
      break
    case 'raise_memory':
      outcome = await raiseMemory(input, environment, params)
      break
    case 'set_registry_credentials':
      outcome = await setRegistryCredentials(input, environment)
      break
    case 'retry':
      outcome = await retry(input, environment)
      break
    default:
      throw errors.badRequest('unknown_action', `Unsupported fix action "${String(action)}"`)
  }

  await db
    .update(appFailures)
    .set({
      resolvedBy: {
        action,
        userId: input.actorId,
        at: new Date().toISOString(),
        result: outcome.message,
        applied: outcome.applied,
      },
      resolvedAt: outcome.applied ? new Date().toISOString() : null,
    })
    .where(eq(appFailures.id, input.failure.id))

  return { action, ...outcome }
}
