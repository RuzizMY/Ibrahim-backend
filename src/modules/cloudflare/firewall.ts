import { AppError, errors } from '../../lib/errors.js'
import { cfFetch, cfGet, invalidateAccountCache, isScopeDenied } from './client.js'
import type { CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C4 — the firewall, through the ruleset engine.
 *
 * This is the first surface in the connector where a bad write takes a customer's
 * site off the internet, so three properties are structural rather than advisory:
 *
 *   1. **Read-modify-write, always.** A phase entrypoint is replaced wholesale by
 *      Cloudflare's API — there is no per-rule PUT — so a caller that did not read
 *      the current version cannot be allowed to write. `expectedVersion` is
 *      required whenever the entrypoint exists; a mismatch is a 409, not a merge.
 *   2. **Round-trip fidelity.** Because a write replaces every rule in the phase,
 *      anything this module drops on the read is *deleted* on the next write. So
 *      `actionParameters` and `ratelimit` are carried opaquely rather than being
 *      modelled — an unknown field survives an edit to a neighbouring rule.
 *   3. **Managed rulesets are override-only.** Cloudflare's own WAF rulesets are
 *      never rewritten: the managed phase refuses a wholesale replace and accepts
 *      only per-rule overrides (on/off, action, categories).
 *
 * The deprecated `/firewall/rules` and Page Rules APIs are not implemented (§1).
 * IP/ASN/country lists live in `access-rules.ts` — a different, still-supported API.
 */

export const RULE_PHASES = [
  'http_request_firewall_custom',
  'http_ratelimit',
  'http_request_firewall_managed',
] as const
export type RulePhase = (typeof RULE_PHASES)[number]

/** Phases whose entrypoint this API will replace. The managed phase is not one. */
export const WRITABLE_PHASES: RulePhase[] = ['http_request_firewall_custom', 'http_ratelimit']

const PHASE_META: Record<RulePhase, { label: string; description: string }> = {
  http_request_firewall_custom: {
    label: 'Custom rules',
    description: 'Your own expressions, evaluated in order before the managed rulesets.',
  },
  http_ratelimit: {
    label: 'Rate limiting',
    description: 'Counts matching requests per client and acts once a threshold is crossed.',
  },
  http_request_firewall_managed: {
    label: 'Managed rulesets',
    description: "Cloudflare's own WAF. Can be turned on, off or overridden — never rewritten here.",
  },
}

/** Actions that stop or interrupt a request. A `log` rule matching everything is fine. */
const BLOCKING_ACTIONS = new Set(['block', 'challenge', 'js_challenge', 'managed_challenge'])

/**
 * Expressions that match every request. Cloudflare accepts several spellings of
 * "always", and each one paired with `block` is a site outage — so they are
 * recognised rather than pattern-matched loosely.
 */
function matchesEverything(expression: string): boolean {
  const normalized = expression.replace(/\s+/g, '').toLowerCase()
  if (normalized === 'true' || normalized === '(true)') return true
  // the idiomatic "match all" Cloudflare's own docs use
  if (/^\(?ip\.src(ne|!=)0\.0\.0\.0\)?$/.test(normalized)) return true
  if (/^\(?not\(?false\)?\)?$/.test(normalized)) return true
  return false
}

// ---- shapes -------------------------------------------------------------------------------------

export interface CfManagedOverrides {
  enabled?: boolean
  action?: string
  categories?: { category: string; action?: string; enabled?: boolean }[]
  rules?: { id: string; action?: string; enabled?: boolean }[]
}

export interface CfRule {
  id: string
  version: string | null
  action: string
  expression: string
  description: string | null
  enabled: boolean
  ref: string | null
  lastUpdated: string | null
  /** opaque passthrough — dropping it on a read would delete it on the next write */
  actionParameters: Record<string, unknown> | null
  ratelimit: Record<string, unknown> | null
  /** managed phase only: the Cloudflare ruleset this `execute` rule deploys */
  managed: { rulesetId: string; rulesetName: string | null; overrides: CfManagedOverrides | null } | null
  /** enabled, blocking, and matching every request — the outage shape */
  blocksEverything: boolean
}

export interface CfRulePhase {
  phase: RulePhase
  label: string
  description: string
  rulesetId: string | null
  /** Cloudflare's optimistic-concurrency token; required to write the phase back */
  version: string | null
  lastUpdated: string | null
  /** false when the zone has never had rules in this phase — a write creates it */
  exists: boolean
  /** false for the managed phase: overrides only */
  replaceable: boolean
  rules: CfRule[]
  /** set when this phase could not be read at all; the phase renders as unreadable */
  unavailable: string | null
}

interface RawRule {
  id?: string
  version?: string
  action?: string
  expression?: string
  description?: string
  enabled?: boolean
  ref?: string
  last_updated?: string
  action_parameters?: Record<string, unknown>
  ratelimit?: Record<string, unknown>
}

interface RawRuleset {
  id?: string
  name?: string
  description?: string
  kind?: string
  phase?: string
  version?: string
  last_updated?: string
  rules?: RawRule[]
}

function normalizeRule(raw: RawRule, managedNames: Map<string, string>): CfRule {
  const action = raw.action ?? 'unknown'
  const params = raw.action_parameters ?? null
  const managedId =
    action === 'execute' && params && typeof params.id === 'string' ? (params.id as string) : null

  return {
    id: raw.id ?? '',
    version: raw.version ?? null,
    action,
    expression: raw.expression ?? '',
    description: raw.description ?? null,
    enabled: raw.enabled !== false,
    ref: raw.ref ?? null,
    lastUpdated: raw.last_updated ?? null,
    actionParameters: params,
    ratelimit: raw.ratelimit ?? null,
    managed: managedId
      ? {
          rulesetId: managedId,
          rulesetName: managedNames.get(managedId) ?? null,
          overrides: (params?.overrides as CfManagedOverrides | undefined) ?? null,
        }
      : null,
    blocksEverything:
      raw.enabled !== false && BLOCKING_ACTIONS.has(action) && matchesEverything(raw.expression ?? ''),
  }
}

/** A normalized rule back into Cloudflare's shape, unknown fields intact. */
function denormalizeRule(rule: RuleWrite): Record<string, unknown> {
  const out: Record<string, unknown> = {
    action: rule.action,
    expression: rule.expression,
    enabled: rule.enabled ?? true,
  }
  if (rule.id) out.id = rule.id
  if (rule.description !== undefined && rule.description !== null) out.description = rule.description
  if (rule.ref) out.ref = rule.ref
  if (rule.actionParameters) out.action_parameters = rule.actionParameters
  if (rule.ratelimit) out.ratelimit = rule.ratelimit
  return out
}

export interface RuleWrite {
  /** present for an existing rule, absent for a new one */
  id?: string
  action: string
  expression: string
  description?: string | null
  enabled?: boolean
  ref?: string | null
  actionParameters?: Record<string, unknown> | null
  ratelimit?: Record<string, unknown> | null
}

// ---- reads --------------------------------------------------------------------------------------

/**
 * Managed ruleset ids are opaque, so their names come from the zone's ruleset
 * list. It is one extra cached read and it is what turns "deploy ruleset
 * efb7b8c949ac4650a09736fc376e9aee" into "Cloudflare Managed Ruleset".
 */
async function managedRulesetNames(ref: CloudflareAccountRef, zoneId: string, refresh: boolean): Promise<Map<string, string>> {
  try {
    const res = await cfGet<RawRuleset[]>(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/rulesets`, { refresh })
    return new Map((res.result ?? []).filter((r) => r.id && r.name).map((r) => [r.id as string, r.name as string]))
  } catch {
    // names are decoration; a denied list must not blank the rules themselves
    return new Map()
  }
}

async function readPhase(
  ref: CloudflareAccountRef,
  zoneId: string,
  phase: RulePhase,
  managedNames: Map<string, string>,
  refresh: boolean,
): Promise<CfRulePhase> {
  const base: CfRulePhase = {
    phase,
    label: PHASE_META[phase].label,
    description: PHASE_META[phase].description,
    rulesetId: null,
    version: null,
    lastUpdated: null,
    exists: false,
    replaceable: WRITABLE_PHASES.includes(phase),
    rules: [],
    unavailable: null,
  }

  try {
    const res = await cfGet<RawRuleset>(
      ref.ctx,
      `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${phase}/entrypoint`,
      { refresh },
    )
    const ruleset = res.result
    return {
      ...base,
      rulesetId: ruleset?.id ?? null,
      version: ruleset?.version ?? null,
      lastUpdated: ruleset?.last_updated ?? null,
      exists: !!ruleset?.id,
      rules: (ruleset?.rules ?? []).map((r) => normalizeRule(r, managedNames)),
    }
  } catch (err) {
    // A zone with no rules in a phase has no entrypoint at all — that is empty,
    // not broken, and a write is still allowed (Cloudflare creates it).
    const message = err instanceof Error ? err.message : String(err)
    if (err instanceof AppError && err.code === 'cloudflare_not_found') return base
    return {
      ...base,
      unavailable: isScopeDenied(err)
        ? 'The API token cannot read this phase. Add Firewall Services:Read to it.'
        : message,
    }
  }
}

/** Every phase, read independently so one denied phase does not blank the screen. */
export async function listRulePhases(
  ref: CloudflareAccountRef,
  zoneId: string,
  opts: { refresh?: boolean } = {},
): Promise<{ zoneId: string; phases: CfRulePhase[] }> {
  const refresh = opts.refresh ?? false
  const managedNames = await managedRulesetNames(ref, zoneId, refresh)
  const phases = await Promise.all(RULE_PHASES.map((p) => readPhase(ref, zoneId, p, managedNames, refresh)))
  return { zoneId, phases }
}

// ---- diffing ------------------------------------------------------------------------------------

export interface RuleDiff {
  added: { id: string | null; action: string; expression: string }[]
  removed: { id: string; action: string; expression: string }[]
  changed: { id: string; fields: string[]; before: string; after: string }[]
  reordered: boolean
}

/**
 * What a replace actually does to the phase. This is written to the audit row and
 * returned to the caller — "the rules were replaced" is not an answer to "who took
 * the site down at 14:02".
 */
export function diffRules(before: CfRule[], after: RuleWrite[]): RuleDiff {
  const beforeById = new Map(before.map((r) => [r.id, r]))
  const afterIds = new Set(after.map((r) => r.id).filter(Boolean) as string[])

  const added = after
    .filter((r) => !r.id || !beforeById.has(r.id))
    .map((r) => ({ id: r.id ?? null, action: r.action, expression: r.expression }))

  const removed = before
    .filter((r) => !afterIds.has(r.id))
    .map((r) => ({ id: r.id, action: r.action, expression: r.expression }))

  const changed: RuleDiff['changed'] = []
  for (const rule of after) {
    const prev = rule.id ? beforeById.get(rule.id) : undefined
    if (!prev) continue
    const fields: string[] = []
    if (prev.action !== rule.action) fields.push('action')
    if (prev.expression !== rule.expression) fields.push('expression')
    if (prev.enabled !== (rule.enabled ?? true)) fields.push('enabled')
    if ((prev.description ?? '') !== (rule.description ?? '')) fields.push('description')
    if (JSON.stringify(prev.actionParameters ?? null) !== JSON.stringify(rule.actionParameters ?? null)) {
      fields.push('parameters')
    }
    if (JSON.stringify(prev.ratelimit ?? null) !== JSON.stringify(rule.ratelimit ?? null)) {
      fields.push('ratelimit')
    }
    if (fields.length > 0) {
      changed.push({
        id: rule.id as string,
        fields,
        before: `${prev.action} ${prev.expression}`,
        after: `${rule.action} ${rule.expression}`,
      })
    }
  }

  const beforeOrder = before.map((r) => r.id).filter((id) => afterIds.has(id))
  const afterOrder = after.map((r) => r.id).filter((id): id is string => !!id && beforeById.has(id))
  const reordered = beforeOrder.join(',') !== afterOrder.join(',')

  return { added, removed, changed, reordered }
}

// ---- writes -------------------------------------------------------------------------------------

export interface ReplacePhaseInput {
  rules: RuleWrite[]
  /** the `version` from the read this edit was made against */
  expectedVersion?: string
  /** proceed with a rule that blocks or challenges every request */
  acknowledgeBlocksEverything?: boolean
}

export interface ReplacePhaseResult {
  phase: CfRulePhase
  diff: RuleDiff
}

export async function replacePhase(
  ref: CloudflareAccountRef,
  zoneId: string,
  phase: RulePhase,
  input: ReplacePhaseInput,
): Promise<ReplacePhaseResult> {
  if (!WRITABLE_PHASES.includes(phase)) {
    throw errors.badRequest(
      'managed_phase_override_only',
      "Cloudflare's managed rulesets cannot be replaced. Turn a ruleset off, or override one of its rules, instead.",
      { phase },
    )
  }

  const managedNames = await managedRulesetNames(ref, zoneId, true)
  const current = await readPhase(ref, zoneId, phase, managedNames, true)
  if (current.unavailable) {
    throw errors.badRequest('phase_unreadable', `Cannot write a phase that could not be read: ${current.unavailable}`)
  }

  // Read-modify-write, enforced. A caller without the version either never read
  // the phase or read it before someone else's change — both overwrite silently.
  if (current.exists && !input.expectedVersion) {
    throw errors.badRequest(
      'expected_version_required',
      'Replacing a phase requires the version it was read at. Re-read the rules and send `expectedVersion`.',
      { currentVersion: current.version },
    )
  }
  if (current.exists && input.expectedVersion !== current.version) {
    throw errors.conflict(
      'ruleset_changed',
      'These rules changed in Cloudflare since you loaded them. Reload and re-apply your edit.',
      { expectedVersion: input.expectedVersion, currentVersion: current.version },
    )
  }

  // The outage guard: a *new* catch-all block. An existing one is left alone —
  // refusing to save an unrelated edit because of a rule already live is noise.
  const alreadyBlocking = new Set(current.rules.filter((r) => r.blocksEverything).map((r) => r.id))
  const newCatchAlls = input.rules.filter(
    (r) =>
      (r.enabled ?? true) &&
      BLOCKING_ACTIONS.has(r.action) &&
      matchesEverything(r.expression) &&
      !(r.id && alreadyBlocking.has(r.id)),
  )
  if (newCatchAlls.length > 0 && input.acknowledgeBlocksEverything !== true) {
    throw errors.conflict(
      'rule_blocks_everything',
      `This ${newCatchAlls[0]?.action} rule matches every request to the zone — saving it takes the site offline for everyone.`,
      { rules: newCatchAlls.map((r) => ({ action: r.action, expression: r.expression })) },
    )
  }

  const diff = diffRules(current.rules, input.rules)

  await cfFetch(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/rulesets/phases/${phase}/entrypoint`, {
    method: 'PUT',
    body: { rules: input.rules.map(denormalizeRule) },
  })
  await invalidateAccountCache(ref.ctx.accountId)

  const after = await readPhase(ref, zoneId, phase, managedNames, true)
  return { phase: after, diff }
}

export interface PatchRuleInput {
  enabled?: boolean
  action?: string
  expression?: string
  description?: string | null
  /** managed phase only — per-ruleset / per-category / per-rule overrides */
  overrides?: CfManagedOverrides
  acknowledgeBlocksEverything?: boolean
}

/**
 * One rule, changed in place. This is how the managed phase is edited at all, and
 * the cheap path for "turn this custom rule off" — it needs no version because
 * Cloudflare's per-rule PATCH does not replace its neighbours.
 *
 * The merge happens here, against a fresh read: sending a partial rule to
 * Cloudflare would drop the fields left out.
 */
export async function patchRule(
  ref: CloudflareAccountRef,
  zoneId: string,
  phase: RulePhase,
  ruleId: string,
  input: PatchRuleInput,
): Promise<CfRulePhase> {
  const managedNames = await managedRulesetNames(ref, zoneId, false)
  const current = await readPhase(ref, zoneId, phase, managedNames, true)
  const rule = current.rules.find((r) => r.id === ruleId)
  if (!rule) throw errors.notFound('cloudflare_rule', ruleId)

  const isManaged = phase === 'http_request_firewall_managed'
  if (isManaged && (input.action !== undefined || input.expression !== undefined)) {
    throw errors.badRequest(
      'managed_rule_not_editable',
      'A managed ruleset deployment can be turned on or off and overridden, but its action and expression belong to Cloudflare.',
    )
  }
  if (!isManaged && input.overrides !== undefined) {
    throw errors.badRequest('overrides_managed_only', 'Overrides apply to managed rulesets only.')
  }

  const nextAction = input.action ?? rule.action
  const nextExpression = input.expression ?? rule.expression
  const nextEnabled = input.enabled ?? rule.enabled

  if (
    nextEnabled &&
    BLOCKING_ACTIONS.has(nextAction) &&
    matchesEverything(nextExpression) &&
    !rule.blocksEverything &&
    input.acknowledgeBlocksEverything !== true
  ) {
    throw errors.conflict(
      'rule_blocks_everything',
      `This ${nextAction} rule matches every request to the zone — enabling it takes the site offline for everyone.`,
      { rules: [{ action: nextAction, expression: nextExpression }] },
    )
  }

  // Merge onto the live rule so nothing outside the patch is lost.
  const body: Record<string, unknown> = {
    action: nextAction,
    expression: nextExpression,
    enabled: nextEnabled,
  }
  if (input.description !== undefined) body.description = input.description ?? ''
  else if (rule.description) body.description = rule.description
  if (rule.ref) body.ref = rule.ref
  if (rule.ratelimit) body.ratelimit = rule.ratelimit

  const params: Record<string, unknown> | null = rule.actionParameters
    ? { ...rule.actionParameters }
    : null
  if (isManaged && input.overrides !== undefined && params) {
    params.overrides = input.overrides
  }
  if (params) body.action_parameters = params

  if (!current.rulesetId) throw errors.notFound('cloudflare_ruleset', phase)

  await cfFetch(
    ref.ctx,
    `/zones/${encodeURIComponent(zoneId)}/rulesets/${encodeURIComponent(current.rulesetId)}/rules/${encodeURIComponent(ruleId)}`,
    { method: 'PATCH', body },
  )
  await invalidateAccountCache(ref.ctx.accountId)

  return readPhase(ref, zoneId, phase, managedNames, true)
}
