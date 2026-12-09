/**
 * "New environment" — the guided setup.
 *
 * Adding an environment used to be a three-field dialog, after which the user was
 * expected to know that three more screens existed: the deploy target, the
 * variables (a separate Copy dialog) and the domain. This module runs all of it
 * as ONE request, built entirely out of the functions those screens already call,
 * so there is no second implementation of "copy a secret" or "add a domain".
 *
 * Shape of the answer: the environment row is the only all-or-nothing step. Once
 * it exists, every following step reports `done · skipped · failed` on its own —
 * a domain that cannot be routed must never undo the secrets that were copied,
 * and the user gets a checklist with the one thing left to finish, not a 500.
 *
 * Variables are keyed on the SLOT (dev · staging · production), not the row
 * (see `environments.ts`). So the copy step refuses to write when the new
 * environment shares a slot with another one: "copying" there would overwrite
 * the OTHER environment's variables, which is the one thing a beginner flow
 * must never do quietly.
 */
import { and, eq, isNotNull } from 'drizzle-orm'
import { errors } from '../../lib/errors.js'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { resolveDefaultTargetId } from '../deployments/service.js'
import { syncEnvironmentBranches } from './branch-sync.js'
import { checkApproval } from './approvals.js'
import { addDomain, detectDnsProvider, listDomains, splitDomainInput } from './domains.js'
import { copyVars, listVarsView, putVars, type VarInput } from './environments.js'
import { assertRuntimeCompatible, deployApplication } from './provision.js'
import { runtimeOf } from './recipes.js'
import { PRIMARY_SLOT } from './env-workload.js'
import { enqueueDomainCheck } from './scheduling.js'
import type { AppEnvSlot, TrafficRouterConfig } from './schemas.js'
import {
  listEnvironments,
  serializeEnvironment,
  type ApplicationRow,
  type AppEnvironmentRow,
} from './service.js'

/** render order follows the slot, so a new environment lands next to its variable set */
export const SLOT_ORDER: Record<AppEnvSlot, number> = { dev: 0, staging: 1, production: 2 }

// ---- creating the row (shared with POST /applications/:id/environments) ------------------

export interface CreateEnvironmentInput {
  name: string
  slot: AppEnvSlot
  branchPattern: string
  autoDeploy: boolean
  targetId?: string | null
  namespace?: string | null
  trafficRouter?: TrafficRouterConfig | null
  requiresApproval: boolean
  order: number
}

/**
 * The one insert for an application environment. Duplicate names are refused, an
 * unset target falls back to the workspace default, and an impossible
 * runtime × target pair is refused at write time (PLAN_13).
 */
export async function createEnvironment(
  appRow: ApplicationRow,
  body: CreateEnvironmentInput,
): Promise<AppEnvironmentRow> {
  const existing = await listEnvironments(appRow.workspaceId, appRow.id)
  if (existing.some((e) => e.name.trim().toLowerCase() === body.name.trim().toLowerCase())) {
    throw errors.conflict('environment_exists', `Environment "${body.name}" already exists`)
  }
  const targetId = body.targetId ?? (await resolveDefaultTargetId(appRow.workspaceId))
  await assertRuntimeCompatible(appRow.workspaceId, runtimeOf(appRow.config), targetId)
  assertNamespaceAllowed(body.slot, body.namespace ?? null)
  const [row] = await db
    .insert(appEnvironments)
    .values({
      workspaceId: appRow.workspaceId,
      appId: appRow.id,
      name: body.name.trim(),
      slot: body.slot,
      branchPattern: body.branchPattern,
      autoDeploy: body.autoDeploy,
      targetId,
      namespace: body.namespace || null,
      trafficRouter: body.trafficRouter ?? null,
      requiresApproval: body.requiresApproval,
      order: body.order,
    })
    .returning()
  if (!row) throw errors.internal('app environment insert failed')
  await syncEnvironmentBranches(appRow)
  return row
}

/**
 * Production keeps the service's namespace: moving it would start a second copy
 * of the live app somewhere else and leave the first running, which is a
 * migration, not a setting.
 */
export function assertNamespaceAllowed(slot: string, namespace: string | null): void {
  if (namespace && slot === PRIMARY_SLOT) {
    throw errors.badRequest(
      'namespace_production',
      'Production deploys into the deploy target\'s namespace. Give another environment its own namespace instead.',
    )
  }
}

// ---- which settings probably differ (pure) ------------------------------------------------

/**
 * Keys whose value is almost always different per environment: where the app
 * finds its database, its cache, its callbacks. Copying production's
 * `DATABASE_URL` into Staging is how a test environment writes to real data.
 */
const PER_ENV_KEY = /(^|_)(URL|URI|DSN|HOST|HOSTNAME|ENDPOINT|DOMAIN|ORIGIN|CALLBACK|WEBHOOK|REDIRECT|DATABASE|DB|REDIS|BUCKET|QUEUE)(_|$)/i
/** Keys that name the environment itself. NODE_ENV is deliberately absent: a staging build still runs `production` mode. */
const ENV_NAME_KEY = /^(APP_ENV|ENV|ENVIRONMENT|DEPLOY_ENV|STAGE|RAILS_ENV|FLASK_ENV|SENTRY_ENVIRONMENT|OTEL_RESOURCE_ATTRIBUTES|OTEL_SERVICE_NAME)$/i

const SLOT_WORDS: Record<AppEnvSlot, string[]> = {
  production: ['production', 'prod'],
  staging: ['staging', 'stage', 'stg'],
  dev: ['development', 'dev'],
}

export interface SettingHint {
  likelyPerEnvironment: boolean
  /** a plain sentence the wizard shows next to the key */
  reason: string | null
  /** plain values only: the source value with the environment's name swapped. Never set for a secret */
  suggestedValue: string | null
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Words that identify the SOURCE environment in a value — its name plus its slot's usual spellings. */
function sourceWords(from: { name: string; slot: AppEnvSlot }): string[] {
  const words = new Set<string>([...SLOT_WORDS[from.slot]])
  const name = from.name.trim().toLowerCase()
  if (/^[a-z0-9-]{2,}$/.test(name)) words.add(name)
  // longest first, so "production" is replaced before "prod" could match inside it
  return [...words].sort((a, b) => b.length - a.length)
}

/** The word the new environment calls itself in a URL or a label: `Pre-staging` → `pre-staging`. */
export function environmentWord(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'env'
  )
}

/**
 * Decide whether one variable is likely to need a different value in the new
 * environment, and for a PLAIN value, propose one. A secret's value is never
 * read here — the hint for a secret comes from its key alone, so the answer
 * cannot leak anything about what the secret contains.
 */
export function settingHint(
  v: { key: string; isSecret: boolean; value: string | null },
  from: { name: string; slot: AppEnvSlot },
  toName: string,
): SettingHint {
  // a build mode, not an environment name: NODE_ENV=staging breaks Next.js and most Node builds
  if (/^NODE_ENV$/i.test(v.key)) return { likelyPerEnvironment: false, reason: null, suggestedValue: null }
  const words = sourceWords(from)
  const target = environmentWord(toName)
  const keyed = PER_ENV_KEY.test(v.key)
  const named = ENV_NAME_KEY.test(v.key)

  let suggestedValue: string | null = null
  let mentions = false
  if (!v.isSecret && v.value) {
    const re = new RegExp(`(?<![a-z0-9])(${words.map(escapeRe).join('|')})(?![a-z0-9])`, 'gi')
    mentions = re.test(v.value)
    if (mentions) {
      re.lastIndex = 0
      const swapped = v.value.replace(re, target)
      if (swapped !== v.value) suggestedValue = swapped
    }
  }

  if (mentions) {
    return { likelyPerEnvironment: true, reason: `Its value mentions ${from.name}.`, suggestedValue }
  }
  if (named) {
    return { likelyPerEnvironment: true, reason: 'It names the environment the app runs in.', suggestedValue: null }
  }
  if (keyed) {
    return {
      likelyPerEnvironment: true,
      reason: v.isSecret
        ? `Usually points somewhere different in each environment — ${from.name}'s value would reach ${from.name}'s systems.`
        : 'Usually points somewhere different in each environment.',
      suggestedValue: null,
    }
  }
  return { likelyPerEnvironment: false, reason: null, suggestedValue: null }
}

// ---- web address suggestion (pure) --------------------------------------------------------

/** Second-level labels a registrable domain hides behind: `shop.com.my` is an apex, not a subdomain. */
const SECOND_LEVEL = new Set(['com', 'net', 'org', 'co', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'my', 'biz'])

function apexOf(host: string): { apex: string; sub: string | null } {
  const labels = host.split('.')
  let keep = 2
  if (labels.length >= 3) {
    const sld = labels[labels.length - 2]!
    const tld = labels[labels.length - 1]!
    if (tld.length === 2 && SECOND_LEVEL.has(sld)) keep = 3
  }
  if (labels.length <= keep) return { apex: host, sub: null }
  return { apex: labels.slice(-keep).join('.'), sub: labels.slice(0, -keep).join('.') }
}

/**
 * A hostname for the new environment, built from one the app already serves.
 * Kept ONE label deep (`api-staging.shop.com`, not `staging.api.shop.com`):
 * a wildcard certificate — Cloudflare's universal one included — covers a
 * single level, so a nested name is the one that silently has no HTTPS.
 */
export function suggestHostname(existing: string, envName: string): string | null {
  const host = existing.trim().toLowerCase().replace(/\/.*$/, '')
  if (!host.includes('.')) return null
  const word = environmentWord(envName)
  const { apex, sub } = apexOf(host)
  if (!sub || sub === 'www') return `${word}.${apex}`
  if (sub.includes('.')) return null // already nested — guessing would be worse than asking
  return `${sub}-${word}.${apex}`
}

// ---- preview (read-only) -------------------------------------------------------------------

export interface SetupPreviewVar {
  key: string
  isSecret: boolean
  /** plain values only; a secret is null */
  value: string | null
  hint: SettingHint
}

export interface SetupPreview {
  from: { environmentId: string; name: string } | null
  vars: SetupPreviewVar[]
  domain: {
    /** the hostname the suggestion was built from */
    basedOn: string | null
    suggestion: string | null
  }
  /**
   * Namespaces other applications' environments already deploy into, so this one
   * can join them: apps that share a namespace reach each other by short name.
   */
  namespaces: Array<{ targetId: string | null; slot: string; namespace: string; apps: string[] }>
}

/**
 * What the wizard shows before anything is written: the source environment's
 * settings with a hint each, and a web address to start from.
 */
export async function setupPreview(
  appRow: ApplicationRow,
  opts: { from: AppEnvironmentRow | null; name: string },
): Promise<SetupPreview> {
  const name = opts.name.trim() || 'staging'
  const vars: SetupPreviewVar[] = []
  if (opts.from) {
    const items = await listVarsView(appRow, opts.from.slot)
    for (const item of items) {
      const value = item.isSecret ? null : (item.value ?? '')
      vars.push({
        key: item.key,
        isSecret: item.isSecret,
        value,
        hint: settingHint({ key: item.key, isSecret: item.isSecret, value }, opts.from, name),
      })
    }
    vars.sort((a, b) => Number(b.hint.likelyPerEnvironment) - Number(a.hint.likelyPerEnvironment) || a.key.localeCompare(b.key))
  }

  const domains = await listDomains(appRow)
  // prefer a hostname the source environment serves, else any the app has
  const pick =
    domains.find((d) => opts.from && d.environmentId === opts.from.id && !d.pathPrefix) ??
    domains.find((d) => !d.pathPrefix) ??
    null
  const suggestion = pick ? suggestHostname(pick.domain, name) : null

  return {
    from: opts.from ? { environmentId: opts.from.id, name: opts.from.name } : null,
    vars,
    domain: { basedOn: pick?.domain ?? null, suggestion },
    namespaces: await namespacesInUse(appRow),
  }
}

/** Every environment namespace set in the workspace, grouped by target + slot + name. */
async function namespacesInUse(appRow: ApplicationRow): Promise<SetupPreview['namespaces']> {
  const rows = await db
    .select({
      targetId: appEnvironments.targetId,
      slot: appEnvironments.slot,
      namespace: appEnvironments.namespace,
      app: applications.name,
    })
    .from(appEnvironments)
    .innerJoin(applications, eq(applications.id, appEnvironments.appId))
    .where(and(eq(appEnvironments.workspaceId, appRow.workspaceId), isNotNull(appEnvironments.namespace)))
  const groups = new Map<string, SetupPreview['namespaces'][number]>()
  for (const r of rows) {
    if (!r.namespace) continue
    const key = `${r.targetId ?? ''}\u0000${r.slot}\u0000${r.namespace}`
    const g = groups.get(key) ?? { targetId: r.targetId, slot: r.slot, namespace: r.namespace, apps: [] }
    if (!g.apps.includes(r.app)) g.apps.push(r.app)
    groups.set(key, g)
  }
  return [...groups.values()].sort((a, b) => b.apps.length - a.apps.length)
}

// ---- the setup itself -----------------------------------------------------------------------

export type SetupStepName = 'environment' | 'settings' | 'domain' | 'deploy'
export type SetupStepStatus = 'done' | 'skipped' | 'failed'

export interface SetupStep {
  step: SetupStepName
  status: SetupStepStatus
  message: string
  /** the API error code on a failure, so the UI can offer the right fix */
  code?: string
}

export interface SetupInput {
  name: string
  slot: AppEnvSlot
  branchPattern: string
  autoDeploy: boolean
  targetId?: string | null
  namespace?: string | null
  requiresApproval: boolean
  settings?: {
    fromEnvironmentId: string
    /** the keys to bring across; absent = all of them */
    keys?: string[]
    /** values the user typed for this environment, applied AFTER the copy */
    overrides?: VarInput[]
  } | null
  /** typed-in values with no source environment (the "start empty" path) */
  vars?: VarInput[]
  domain?: string | null
  deploy: boolean
}

export interface SetupResult {
  environment: ReturnType<typeof serializeEnvironment>
  steps: SetupStep[]
  deploy: { runId: string | null; deploymentId: string | null; phase: string } | null
}

const errMessage = (err: unknown): { message: string; code?: string } => {
  const e = err as { message?: string; code?: string }
  return { message: e?.message || 'Something went wrong', code: typeof e?.code === 'string' ? e.code : undefined }
}

/**
 * Create the environment, then — each step on its own — bring its settings
 * over, give it a web address, and start the first deploy.
 */
export async function setupEnvironment(
  appRow: ApplicationRow,
  input: SetupInput,
  actorId: string,
): Promise<SetupResult> {
  const before = await listEnvironments(appRow.workspaceId, appRow.id)
  const sharesWith = before.filter((e) => e.slot === input.slot)

  // 1 — the row. The only step that may fail the whole request: nothing exists yet.
  const env = await createEnvironment(appRow, {
    name: input.name,
    slot: input.slot,
    branchPattern: input.branchPattern,
    autoDeploy: input.autoDeploy,
    targetId: input.targetId,
    namespace: input.namespace ?? null,
    requiresApproval: input.requiresApproval,
    order: SLOT_ORDER[input.slot],
  })
  const steps: SetupStep[] = [{ step: 'environment', status: 'done', message: `${env.name} created.` }]

  // 2 — settings
  const wantsSettings = Boolean(input.settings) || (input.vars?.length ?? 0) > 0
  if (!wantsSettings) {
    steps.push({ step: 'settings', status: 'skipped', message: 'Started with no settings.' })
  } else if (sharesWith.length > 0) {
    // writing here would change the OTHER environment's settings too
    steps.push({
      step: 'settings',
      status: 'skipped',
      message: `${env.name} uses the same settings as ${sharesWith.map((e) => e.name).join(', ')}, so nothing was copied.`,
    })
  } else {
    try {
      let copied = 0
      if (input.settings) {
        const from = before.find((e) => e.id === input.settings!.fromEnvironmentId)
        if (!from) throw errors.notFound('app environment', input.settings.fromEnvironmentId)
        const result = await copyVars(appRow, from, env, { keys: input.settings.keys, overwrite: true, prune: false })
        copied = result.added.length + result.updated.length
      }
      const typed = [...(input.settings?.overrides ?? []), ...(input.vars ?? [])]
      if (typed.length > 0) await putVars(appRow, env.slot, typed)
      const parts: string[] = []
      if (input.settings) {
        const from = before.find((e) => e.id === input.settings!.fromEnvironmentId)!
        parts.push(`${copied} setting${copied === 1 ? '' : 's'} copied from ${from.name}`)
      }
      if (typed.length > 0) parts.push(`${typed.length} set for ${env.name}`)
      steps.push({ step: 'settings', status: 'done', message: `${parts.join(', ')}.` })
    } catch (err) {
      steps.push({ step: 'settings', status: 'failed', ...errMessage(err) })
    }
  }

  // 3 — web address
  const domainInput = input.domain?.trim()
  if (!domainInput) {
    steps.push({ step: 'domain', status: 'skipped', message: 'No web address yet — add one any time under Domains.' })
  } else {
    try {
      const { domain, pathPrefix } = splitDomainInput(domainInput)
      const dns = await detectDnsProvider(appRow.workspaceId, domain)
      const added = await addDomain({
        app: appRow,
        environment: env,
        domain,
        pathPrefix,
        provider: dns.provider,
        cloudAccountId: dns.cloudAccountId,
        actorId,
      })
      await enqueueDomainCheck(appRow.workspaceId).catch(() => undefined)
      steps.push({
        step: 'domain',
        status: 'done',
        message: added.record
          ? `${added.domain} added — one DNS record still has to be created.`
          : `${added.domain} added; its DNS record was published for you.`,
      })
    } catch (err) {
      steps.push({ step: 'domain', status: 'failed', ...errMessage(err) })
    }
  }

  // 4 — first deploy
  let deploy: SetupResult['deploy'] = null
  if (!input.deploy) {
    steps.push({ step: 'deploy', status: 'skipped', message: 'Not deployed yet — press Deploy when ready.' })
  } else {
    try {
      const verdict = await checkApproval({ app: appRow, environment: env, actorId })
      if (!verdict.allow) {
        steps.push({ step: 'deploy', status: 'skipped', message: verdict.reason || `${env.name} needs an approval before it deploys.` })
      } else {
        const result = await deployApplication(appRow, env, { actorId })
        deploy = { runId: result.runId, deploymentId: result.deploymentId, phase: result.phase }
        steps.push({ step: 'deploy', status: 'done', message: `First deploy to ${env.name} started.` })
      }
    } catch (err) {
      steps.push({ step: 'deploy', status: 'failed', ...errMessage(err) })
    }
  }

  return { environment: serializeEnvironment(env), steps, deploy }
}
