import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { deployments, envVars } from '../../db/schema/deployments.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import type { AppEnvSlot } from './schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 A4 — environments, variables, secrets, promotion (§16).
 *
 * No schema change. Variables keep living in the shipped `env_vars` table, keyed
 * on `(serviceId, environment, key)`, and secret values keep living in the vault
 * under `('env_var', rowId, 'value')`. This file is the APPLICATION-SHAPED view
 * over them: grouped by the app's environment rows instead of by a bare enum,
 * with the promotion, diff and production guard rails PLAN_6 asks for.
 *
 * Two rules the whole file obeys:
 *
 *   1. **A secret value never leaves the process for the browser.** Reads return
 *      `set: true`, never plaintext. Promotion copies BY REFERENCE — the value
 *      goes vault → vault server-side and is never serialized into a response.
 *   2. **Production is confirmed by typing its name** (§38 Rule 8). One helper,
 *      used by every production-touching write here and in `autofix.ts`, so a new
 *      route cannot forget the guard by accident.
 *
 * Environment rows share a SLOT: two app environments on `production` address
 * the same `env_vars` rows, which is exactly what the shipped deploy runner
 * resolves. That is a deliberate consequence of not forking the storage key.
 */

export type EnvVarRow = typeof envVars.$inferSelect

/** Same key shape the shipped `env-vars` route enforces. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * §38 Rule 8: a production change applies only when the user typed the
 * environment's name back. Non-production applies straight away — the guard
 * slows down the environment that serves users, not every click.
 */
export function assertEnvironmentConfirmed(
  environment: { name: string; slot: AppEnvSlot | string },
  confirmEnvironment?: string,
): void {
  if (environment.slot !== 'production') return
  if (confirmEnvironment?.trim().toLowerCase() === environment.name.trim().toLowerCase()) return
  throw errors.badRequest(
    'confirmation_required',
    `This changes ${environment.name}. Type "${environment.name}" to confirm.`,
    { environment: environment.name },
  )
}

/** For the paths that genuinely act on a deployed service — auto-fix patches one that failed. */
export function serviceIdOrThrow(app: ApplicationRow): string {
  if (!app.serviceId) {
    throw errors.conflict('not_provisioned', 'This application has not been deployed yet, so there is nothing to fix.')
  }
  return app.serviceId
}

// ---- before the first deploy ---------------------------------------------------------------
//
// `env_vars` is keyed on the deploy service, and that row is written by the first
// deploy. Answering "deploy first" to somebody adding DATABASE_URL was a deadlock
// in practice: the deploy they were told to run fails for want of the variable.
//
// So an application with no service keeps its variables in the vault instead —
// one JSON entry per environment slot under ('application', appId) — and
// `flushPendingVars` moves them into `env_vars` the moment provisioning creates
// the service. Plain and secret values both sit in the vault while pending: there
// is no row for a plain one to live in yet, and encrypted is never the wrong
// place. No table, no migration; once flushed the entry is gone and everything
// below reads `env_vars` exactly as it always has.

interface PendingVar {
  key: string
  value: string
  isSecret: boolean
  updatedAt: string
}

const pendingKey = (slot: string) => `pending_env:${slot}`

async function readPending(app: ApplicationRow, slot: string): Promise<PendingVar[]> {
  const raw = await vault.get('application', app.id, pendingKey(slot)).catch(() => null)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as PendingVar[]) : []
  } catch {
    return []
  }
}

async function writePending(app: ApplicationRow, slot: string, vars: PendingVar[]): Promise<void> {
  if (vars.length === 0) return vault.remove('application', app.id, pendingKey(slot))
  const sorted = [...vars].sort((a, b) => a.key.localeCompare(b.key))
  await vault.put(app.workspaceId, 'application', app.id, pendingKey(slot), JSON.stringify(sorted))
}

const serializePending = (v: PendingVar) => ({
  key: v.key,
  isSecret: v.isSecret,
  ...(v.isSecret ? { set: true, value: null } : { set: true, value: v.value }),
  updatedAt: v.updatedAt,
})

/** What the variables route returns — the stored rows, or the pending ones before a service exists. */
export async function listVarsView(app: ApplicationRow, slot: AppEnvSlot) {
  if (!app.serviceId) return (await readPending(app, slot)).map(serializePending)
  return (await listVarRows(app, slot)).map(serializeVar)
}

async function putPendingVars(app: ApplicationRow, slot: AppEnvSlot, vars: VarInput[]): Promise<{ updated: number }> {
  const stored = await readPending(app, slot)
  const byKey = new Map(stored.map((v) => [v.key, v]))
  const now = new Date().toISOString()
  for (const v of vars) {
    if (!ENV_KEY_RE.test(v.key)) {
      throw errors.badRequest('invalid_key', `"${v.key}" is not a valid variable name`)
    }
    const isSecret = v.isSecret ?? false
    if (v.value === undefined) {
      // the same rules as the stored path: a flag-only write needs an existing
      // key, and a secret is never un-hidden without its value being retyped
      const existing = byKey.get(v.key)
      if (!existing) throw errors.badRequest('value_required', `Provide a value for ${v.key}`)
      if (existing.isSecret && !isSecret) {
        throw errors.badRequest(
          'value_required',
          `${v.key} is currently a secret. Provide its value to store it in plain text.`,
        )
      }
      if (existing.isSecret !== isSecret) byKey.set(v.key, { ...existing, isSecret, updatedAt: now })
      continue
    }
    byKey.set(v.key, { key: v.key, value: v.value, isSecret, updatedAt: now })
  }
  await writePending(app, slot, [...byKey.values()])
  return { updated: vars.length }
}

/**
 * Move every pending variable into `env_vars`. Called by provisioning right
 * after the deploy service is created, so the first deployment already runs with
 * them. The pending entry is removed only after its slot was written.
 */
export async function flushPendingVars(app: ApplicationRow): Promise<number> {
  if (!app.serviceId) return 0
  const all = await vault.getAll('application', app.id).catch(() => ({}) as Record<string, string>)
  let moved = 0
  for (const name of Object.keys(all)) {
    if (!name.startsWith('pending_env:')) continue
    const slot = name.slice('pending_env:'.length) as AppEnvSlot
    const vars = await readPending(app, slot)
    if (vars.length > 0) {
      await putVars(
        app,
        slot,
        vars.map((v) => ({ key: v.key, value: v.value, isSecret: v.isSecret })),
      )
      moved += vars.length
    }
    await vault.remove('application', app.id, name)
  }
  return moved
}

/** Drop whatever an application still had pending — it is being deleted. */
export async function discardPendingVars(appId: string): Promise<void> {
  await vault.removeAll('application', appId)
}

// ---- reading -------------------------------------------------------------------------------

export async function listVarRows(app: ApplicationRow, slot: AppEnvSlot): Promise<EnvVarRow[]> {
  const serviceId = app.serviceId
  if (!serviceId) return []
  return db
    .select()
    .from(envVars)
    .where(
      and(
        eq(envVars.serviceId, serviceId),
        eq(envVars.workspaceId, app.workspaceId),
        eq(envVars.environment, slot),
      ),
    )
    .orderBy(envVars.key)
}

/** Write-only secrets (§28): presence, never plaintext. */
export const serializeVar = (row: EnvVarRow) => ({
  key: row.key,
  isSecret: row.isSecret,
  ...(row.isSecret ? { set: true, value: null } : { set: true, value: row.value ?? '' }),
  updatedAt: row.updatedAt,
})

/**
 * §16 "pending restart": a variable edited after the last deploy is stored but
 * not running. The badge is derived — nothing writes a flag that could go stale
 * when the next deploy silently clears it.
 */
export async function pendingRestart(
  app: ApplicationRow,
  slot: AppEnvSlot,
): Promise<{ pendingRestart: boolean; changedAt: string | null; deployedAt: string | null }> {
  const serviceId = app.serviceId
  if (!serviceId) return { pendingRestart: false, changedAt: null, deployedAt: null }

  const [latestDeploy] = await db
    .select({ createdAt: deployments.createdAt })
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, serviceId),
        eq(deployments.workspaceId, app.workspaceId),
        eq(deployments.environment, slot),
      ),
    )
    .orderBy(desc(deployments.createdAt))
    .limit(1)

  // An application with a repository deploys through a build: the Deploy
  // button queues a pipeline run, and the `deployments` row only appears once
  // the run reaches its deploy step. A run named for this environment that is
  // queued, building or finished counts as the deploy — otherwise the banner
  // keeps offering "Deploy now" for the whole build, as if the click did
  // nothing. A run that errored or was canceled does not count: the change is
  // still not running.
  const [latestRun] = app.projectId
    ? await db
        .select({ createdAt: pipelineRuns.createdAt })
        .from(pipelineRuns)
        .where(
          and(
            eq(pipelineRuns.projectId, app.projectId),
            eq(pipelineRuns.workspaceId, app.workspaceId),
            eq(pipelineRuns.environment, slot),
            inArray(pipelineRuns.status, ['queued', 'building', 'ready']),
          ),
        )
        .orderBy(desc(pipelineRuns.createdAt))
        .limit(1)
    : []

  const [latestChange] = await db
    .select({ updatedAt: sql<string | null>`max(${envVars.updatedAt})` })
    .from(envVars)
    .where(and(eq(envVars.serviceId, serviceId), eq(envVars.environment, slot)))

  const changedAt = latestChange?.updatedAt ?? null
  const deployedAt = [latestDeploy?.createdAt, latestRun?.createdAt]
    .filter((at): at is string => !!at)
    .reduce<string | null>((a, b) => (a && new Date(a) > new Date(b) ? a : b), null)
  // never deployed → nothing is "pending a restart", it is pending a deploy
  const isPending = Boolean(changedAt && deployedAt && new Date(changedAt) > new Date(deployedAt))
  return { pendingRestart: isPending, changedAt, deployedAt }
}

// ---- writing -------------------------------------------------------------------------------

export interface VarInput {
  key: string
  /** omitted for a secret the caller is only re-flagging, required otherwise */
  value?: string
  isSecret?: boolean
}

/**
 * Upsert a batch. Non-secret values sit in the row; secret values go to the
 * vault and the row keeps NULL, including on a plain → secret transition, so a
 * value can never be left behind in a column after being marked secret.
 */
export async function putVars(
  app: ApplicationRow,
  slot: AppEnvSlot,
  vars: VarInput[],
): Promise<{ updated: number }> {
  const serviceId = app.serviceId
  if (!serviceId) return putPendingVars(app, slot, vars)
  for (const v of vars) {
    if (!ENV_KEY_RE.test(v.key)) {
      throw errors.badRequest('invalid_key', `"${v.key}" is not a valid variable name`)
    }
    const isSecret = v.isSecret ?? false
    if (v.value === undefined) {
      // re-flagging an existing key without resending its value — only legal
      // when the key already exists, otherwise it would create an empty var
      const existing = await loadVar(app, slot, v.key)
      if (!existing) throw errors.badRequest('value_required', `Provide a value for ${v.key}`)
      if (existing.isSecret === isSecret) continue
      if (isSecret) {
        // plain → secret: move what is in the column into the vault
        await vault.put(app.workspaceId, 'env_var', existing.id, 'value', existing.value ?? '')
        await db.update(envVars).set({ value: null, isSecret: true }).where(eq(envVars.id, existing.id))
      } else {
        // secret → plain: the value has to be retyped, we will not un-hide one
        throw errors.badRequest(
          'value_required',
          `${v.key} is currently a secret. Provide its value to store it in plain text.`,
        )
      }
      continue
    }

    const [row] = await db
      .insert(envVars)
      .values({
        workspaceId: app.workspaceId,
        serviceId,
        environment: slot,
        key: v.key,
        value: isSecret ? null : v.value,
        isSecret,
      })
      .onConflictDoUpdate({
        target: [envVars.serviceId, envVars.environment, envVars.key],
        set: { value: isSecret ? null : v.value, isSecret, updatedAt: new Date().toISOString() },
      })
      .returning()
    if (!row) throw errors.internal('env var upsert failed')
    if (isSecret) await vault.put(app.workspaceId, 'env_var', row.id, 'value', v.value)
    else await vault.remove('env_var', row.id, 'value')
  }
  return { updated: vars.length }
}

async function loadVar(app: ApplicationRow, slot: AppEnvSlot, key: string): Promise<EnvVarRow | null> {
  const serviceId = app.serviceId
  if (!serviceId) return null
  const [row] = await db
    .select()
    .from(envVars)
    .where(and(eq(envVars.serviceId, serviceId), eq(envVars.environment, slot), eq(envVars.key, key)))
    .limit(1)
  return row ?? null
}

export async function deleteVar(app: ApplicationRow, slot: AppEnvSlot, key: string): Promise<boolean> {
  const serviceId = app.serviceId
  if (!serviceId) {
    const stored = await readPending(app, slot)
    const kept = stored.filter((v) => v.key !== key)
    if (kept.length === stored.length) return false
    await writePending(app, slot, kept)
    return true
  }
  const [row] = await db
    .delete(envVars)
    .where(and(eq(envVars.serviceId, serviceId), eq(envVars.environment, slot), eq(envVars.key, key)))
    .returning()
  if (!row) return false
  await vault.removeAll('env_var', row.id)
  return true
}

// ---- diff + promotion ----------------------------------------------------------------------

export type DiffKind = 'added' | 'changed' | 'removed' | 'unchanged'

export interface VarDiffEntry {
  key: string
  kind: DiffKind
  isSecret: boolean
  /** plain values only — a secret is `null` on both sides, always */
  fromValue: string | null
  toValue: string | null
}

export interface VarDiff {
  from: { environmentId: string; name: string; slot: AppEnvSlot }
  to: { environmentId: string; name: string; slot: AppEnvSlot }
  entries: VarDiffEntry[]
  counts: Record<DiffKind, number>
}

/**
 * The §16 promotion preview. Secret values ARE compared — server-side, through
 * the vault — because "changed" is the one thing the user needs to know before
 * overwriting production; the values themselves stay here.
 */
export async function diffEnvironments(
  app: ApplicationRow,
  from: AppEnvironmentRow,
  to: AppEnvironmentRow,
): Promise<VarDiff> {
  if (!app.serviceId) return diffPending(app, from, to)
  const [fromRows, toRows] = await Promise.all([listVarRows(app, from.slot), listVarRows(app, to.slot)])
  const toByKey = new Map(toRows.map((r) => [r.key, r]))
  const entries: VarDiffEntry[] = []

  for (const source of fromRows) {
    const target = toByKey.get(source.key)
    const isSecret = source.isSecret || (target?.isSecret ?? false)
    if (!target) {
      entries.push({
        key: source.key,
        kind: 'added',
        isSecret: source.isSecret,
        fromValue: source.isSecret ? null : (source.value ?? ''),
        toValue: null,
      })
      continue
    }
    const same =
      source.isSecret === target.isSecret &&
      (source.isSecret ? await sameSecret(source.id, target.id) : (source.value ?? '') === (target.value ?? ''))
    entries.push({
      key: source.key,
      kind: same ? 'unchanged' : 'changed',
      isSecret,
      fromValue: source.isSecret ? null : (source.value ?? ''),
      toValue: target.isSecret ? null : (target.value ?? ''),
    })
  }

  const fromKeys = new Set(fromRows.map((r) => r.key))
  for (const target of toRows) {
    if (fromKeys.has(target.key)) continue
    entries.push({
      key: target.key,
      kind: 'removed',
      isSecret: target.isSecret,
      fromValue: null,
      toValue: target.isSecret ? null : (target.value ?? ''),
    })
  }

  entries.sort((a, b) => a.key.localeCompare(b.key))
  const counts: Record<DiffKind, number> = { added: 0, changed: 0, removed: 0, unchanged: 0 }
  for (const entry of entries) counts[entry.kind] += 1

  return {
    from: { environmentId: from.id, name: from.name, slot: from.slot },
    to: { environmentId: to.id, name: to.name, slot: to.slot },
    entries,
    counts,
  }
}

/** The same preview over pending variables: values compared here, secrets never returned. */
async function diffPending(app: ApplicationRow, from: AppEnvironmentRow, to: AppEnvironmentRow): Promise<VarDiff> {
  const [fromVars, toVars] = await Promise.all([readPending(app, from.slot), readPending(app, to.slot)])
  const toByKey = new Map(toVars.map((v) => [v.key, v]))
  const fromKeys = new Set(fromVars.map((v) => v.key))
  const shown = (v: PendingVar) => (v.isSecret ? null : v.value)
  const entries: VarDiffEntry[] = []
  for (const source of fromVars) {
    const target = toByKey.get(source.key)
    if (!target) {
      entries.push({ key: source.key, kind: 'added', isSecret: source.isSecret, fromValue: shown(source), toValue: null })
      continue
    }
    const same = source.isSecret === target.isSecret && source.value === target.value
    entries.push({
      key: source.key,
      kind: same ? 'unchanged' : 'changed',
      isSecret: source.isSecret || target.isSecret,
      fromValue: shown(source),
      toValue: shown(target),
    })
  }
  for (const target of toVars) {
    if (fromKeys.has(target.key)) continue
    entries.push({ key: target.key, kind: 'removed', isSecret: target.isSecret, fromValue: null, toValue: shown(target) })
  }
  entries.sort((a, b) => a.key.localeCompare(b.key))
  const counts: Record<DiffKind, number> = { added: 0, changed: 0, removed: 0, unchanged: 0 }
  for (const entry of entries) counts[entry.kind] += 1
  return {
    from: { environmentId: from.id, name: from.name, slot: from.slot },
    to: { environmentId: to.id, name: to.name, slot: to.slot },
    entries,
    counts,
  }
}

/** Compare two secrets without either value leaving this function. */
async function sameSecret(fromRowId: string, toRowId: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    vault.get('env_var', fromRowId, 'value').catch(() => null),
    vault.get('env_var', toRowId, 'value').catch(() => null),
  ])
  return a === b
}

export interface CopyOptions {
  /** limit the copy to these keys — the checkboxes in the diff preview */
  keys?: string[]
  /** overwrite keys that already exist in the target (default true) */
  overwrite?: boolean
  /** delete target keys the source does not have — off by default, it is destructive */
  prune?: boolean
}

export interface CopyResult {
  added: string[]
  updated: string[]
  removed: string[]
  skipped: string[]
}

/**
 * Copy Development → Staging → Production. Secrets are copied BY REFERENCE:
 * read from the vault and written to the vault inside this process, so a
 * promotion never puts a secret value on the wire in either direction.
 */
export async function copyVars(
  app: ApplicationRow,
  from: AppEnvironmentRow,
  to: AppEnvironmentRow,
  opts: CopyOptions = {},
): Promise<CopyResult> {
  if (from.id === to.id) throw errors.badRequest('same_environment', 'Pick a different environment to copy from')
  const overwrite = opts.overwrite ?? true
  const wanted = opts.keys ? new Set(opts.keys) : null
  const serviceId = app.serviceId
  if (!serviceId) return copyPending(app, from, to, { overwrite, wanted, prune: opts.prune ?? false })

  const [fromRows, toRows] = await Promise.all([listVarRows(app, from.slot), listVarRows(app, to.slot)])
  const toByKey = new Map(toRows.map((r) => [r.key, r]))
  const result: CopyResult = { added: [], updated: [], removed: [], skipped: [] }

  for (const source of fromRows) {
    if (wanted && !wanted.has(source.key)) continue
    const existing = toByKey.get(source.key)
    if (existing && !overwrite) {
      result.skipped.push(source.key)
      continue
    }
    const value = source.isSecret
      ? ((await vault.get('env_var', source.id, 'value').catch(() => null)) ?? '')
      : (source.value ?? '')

    const [row] = await db
      .insert(envVars)
      .values({
        workspaceId: app.workspaceId,
        serviceId,
        environment: to.slot,
        key: source.key,
        value: source.isSecret ? null : value,
        isSecret: source.isSecret,
      })
      .onConflictDoUpdate({
        target: [envVars.serviceId, envVars.environment, envVars.key],
        set: {
          value: source.isSecret ? null : value,
          isSecret: source.isSecret,
          updatedAt: new Date().toISOString(),
        },
      })
      .returning()
    if (!row) throw errors.internal('env var upsert failed')
    if (source.isSecret) await vault.put(app.workspaceId, 'env_var', row.id, 'value', value)
    else await vault.remove('env_var', row.id, 'value')
    ;(existing ? result.updated : result.added).push(source.key)
  }

  if (opts.prune) {
    const fromKeys = new Set(fromRows.filter((r) => !wanted || wanted.has(r.key)).map((r) => r.key))
    for (const target of toRows) {
      if (fromKeys.has(target.key)) continue
      if (wanted && !wanted.has(target.key)) continue
      await db.delete(envVars).where(eq(envVars.id, target.id))
      await vault.removeAll('env_var', target.id)
      result.removed.push(target.key)
    }
  }

  return result
}

async function copyPending(
  app: ApplicationRow,
  from: AppEnvironmentRow,
  to: AppEnvironmentRow,
  opts: { overwrite: boolean; wanted: Set<string> | null; prune: boolean },
): Promise<CopyResult> {
  const result: CopyResult = { added: [], updated: [], removed: [], skipped: [] }
  // two environments on one slot address the same variables — nothing to move
  if (from.slot === to.slot) return result
  const [fromVars, toVars] = await Promise.all([readPending(app, from.slot), readPending(app, to.slot)])
  const next = new Map(toVars.map((v) => [v.key, v]))
  const now = new Date().toISOString()
  for (const source of fromVars) {
    if (opts.wanted && !opts.wanted.has(source.key)) continue
    const existing = next.has(source.key)
    if (existing && !opts.overwrite) {
      result.skipped.push(source.key)
      continue
    }
    next.set(source.key, { ...source, updatedAt: now })
    ;(existing ? result.updated : result.added).push(source.key)
  }
  if (opts.prune) {
    const fromKeys = new Set(fromVars.map((v) => v.key))
    for (const target of toVars) {
      if (fromKeys.has(target.key)) continue
      if (opts.wanted && !opts.wanted.has(target.key)) continue
      next.delete(target.key)
      result.removed.push(target.key)
    }
  }
  await writePending(app, to.slot, [...next.values()])
  return result
}

// ---- approvals -----------------------------------------------------------------------------

/**
 * A4 builds the gate the A7 "Safe" template consumes: `requiresApproval` on the
 * environment row. Deploys through this module check it here rather than each
 * caller re-reading the flag, so the answer to "may this deploy run" has exactly
 * one implementation.
 */
export function assertDeployAllowed(
  environment: AppEnvironmentRow,
  opts: { approved?: boolean } = {},
): void {
  if (!environment.requiresApproval || opts.approved) return
  throw errors.conflict(
    'approval_required',
    `${environment.name} requires an approval before deploying. Approve the change, then deploy again.`,
    { environmentId: environment.id, environment: environment.name },
  )
}

/** Environments whose vars an app can be promoted from — everything but the target. */
export async function environmentsWithCounts(
  app: ApplicationRow,
  environments: AppEnvironmentRow[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!app.serviceId) {
    for (const env of environments) out.set(env.id, (await readPending(app, env.slot)).length)
    return out
  }
  const rows = await db
    .select({ environment: envVars.environment, count: sql<number>`count(*)::int` })
    .from(envVars)
    .where(and(eq(envVars.serviceId, app.serviceId), eq(envVars.workspaceId, app.workspaceId)))
    .groupBy(envVars.environment)
  const bySlot = new Map(rows.map((r) => [r.environment, Number(r.count)]))
  for (const env of environments) out.set(env.id, bySlot.get(env.slot) ?? 0)
  return out
}

/** Guard used by the routes: an archived app is read-only. */
export function assertAppWritable(app: ApplicationRow): void {
  if (app.archivedAt) {
    throw errors.conflict('application_archived', 'Un-archive the application before changing it')
  }
}
