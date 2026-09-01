import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { datasetPolicies } from '../../db/schema/dashboards.js'
import { AppError, errors } from '../../lib/errors.js'
import type { Role } from '../../plugins/auth.js'
import { filterOperators, FIELD_KEY_RE, NO_VALUE_OPERATORS, type AnalyticsFilter } from './schemas.js'

/**
 * PLAN_12 D5 §27 — row-level and column-level security.
 *
 * Everything here answers one question: *which rows and which columns is this
 * particular caller allowed to see out of this dataset?* The answer is computed
 * once, before a plan exists, and handed to the planner — which then appends
 * the row filter after the request's own filters, in the same compilation pass,
 * as bound parameters. There is no second execution path and no SQL string.
 *
 * Three rules hold throughout:
 *
 * 1. **A policy restricts.** Policies matching one caller are AND-ed. A second
 *    policy can only ever narrow, so adding one is always safe.
 * 2. **A refusal, never a silent drop.** A masked field named by a query is a
 *    400; a claim the caller does not carry fails the whole query. Anything
 *    that quietly returns fewer rows than asked for teaches people to trust a
 *    number that is not the number.
 * 3. **The caller supplies values, never structure** — the D3 rule again. An
 *    embed's `rls` claim can fill in `{ claim: "branch" }` inside a stored
 *    policy; it can never introduce a predicate of its own.
 */

// ── the security context ────────────────────────────────────────────────────

/**
 * Who is asking. Assembled at the edge — a session for the app, a verified
 * embed token for an iframe, the workflow author for a scheduled digest (the
 * precedent PLAN_10's `investigate` set) — and never assembled from a request
 * body.
 */
export interface SecurityContext {
  userId: string | null
  role: Role | null
  /** a verified embed's id — policies may name it as a subject */
  embedId?: string | null
  /** values a signed embed's `rls` claim carried; fills `{ claim }` placeholders */
  claims?: Record<string, unknown>
}

// ── policy shape ────────────────────────────────────────────────────────────

const scalar = z.union([z.string().max(1000), z.number(), z.boolean()])

/** A claim reference — resolved from the security context, refused when absent. */
export const claimRefSchema = z.object({ claim: z.string().min(1).max(64) }).strict()

export const policyFilterSchema = z.object({
  field: z.string().regex(FIELD_KEY_RE),
  operator: z.enum(filterOperators),
  value: z.union([scalar, z.array(scalar).max(200), claimRefSchema]).optional(),
})

export type PolicyFilter = z.infer<typeof policyFilterSchema>

const policyBodySchema = z.object({
  name: z.string().max(255).default(''),
  subjectType: z.enum(['role', 'user', 'embed']),
  subjectId: z.string().min(1).max(64),
  rowFilter: z.array(policyFilterSchema).max(20).default([]),
  maskedFields: z.array(z.string().regex(FIELD_KEY_RE)).max(200).default([]),
  maskSensitive: z.boolean().default(false),
})

const WORKSPACE_ROLES: Role[] = ['viewer', 'editor', 'admin', 'owner']

/** A policy that restricts nothing is a policy somebody will believe in. */
const hasEffect = (p: { rowFilter: PolicyFilter[]; maskedFields: string[]; maskSensitive: boolean }): boolean =>
  p.rowFilter.length > 0 || p.maskedFields.length > 0 || p.maskSensitive

export const createPolicySchema = policyBodySchema
  .refine((p) => p.subjectType !== 'role' || WORKSPACE_ROLES.includes(p.subjectId as Role), {
    message: `a role subject must be one of ${WORKSPACE_ROLES.join(', ')}`,
    path: ['subjectId'],
  })
  .refine(hasEffect, {
    message: 'a policy must restrict something — a row filter, masked fields, or masked sensitive fields',
    path: ['rowFilter'],
  })

export const patchPolicySchema = policyBodySchema
  .partial()
  .refine((p) => Object.keys(p).length > 0, { message: 'empty patch' })
  .refine((p) => p.subjectType !== 'role' || !p.subjectId || WORKSPACE_ROLES.includes(p.subjectId as Role), {
    message: `a role subject must be one of ${WORKSPACE_ROLES.join(', ')}`,
    path: ['subjectId'],
  })

/**
 * "What would this subject see?" — the request an admin makes instead of
 * logging in as somebody else. Carries a subject and, optionally, the claims a
 * signed embed would present.
 */
export const simulatePolicySchema = z
  .object({
    userId: z.string().uuid().optional(),
    role: z.enum(['viewer', 'editor', 'admin', 'owner']).optional(),
    embedId: z.string().uuid().optional(),
    claims: z.record(z.string().max(64), z.unknown()).optional(),
  })
  .refine((s) => !!(s.userId || s.role || s.embedId), { message: 'name a subject: userId, role or embedId' })

export type PolicyRow = typeof datasetPolicies.$inferSelect

// ── resolution ──────────────────────────────────────────────────────────────

/**
 * What one caller's policies add up to, on one dataset.
 *
 * `filters` are already claim-resolved and shaped like any other planner
 * filter, so nothing downstream can tell a policy predicate from a chart's own
 * — which is what keeps them in one parameterized statement.
 */
export interface PolicyEffect {
  filters: AnalyticsFilter[]
  masked: Set<string>
  maskSensitive: boolean
  /** ids of the policies that matched — recorded on the execution log */
  applied: string[]
}

export const EMPTY_EFFECT: PolicyEffect = { filters: [], masked: new Set(), maskSensitive: false, applied: [] }

export function listPolicies(workspaceId: string, datasetId: string): Promise<PolicyRow[]> {
  return db
    .select()
    .from(datasetPolicies)
    .where(and(eq(datasetPolicies.workspaceId, workspaceId), eq(datasetPolicies.datasetId, datasetId)))
}

/**
 * Does this policy name this caller?
 *
 * Nobody is implicitly covered and nobody is implicitly exempt: an admin is
 * unaffected unless a policy names the admin role or their user id. The
 * alternative — an automatic exemption for privileged roles — would make a
 * policy mean something different depending on who wrote it.
 */
export function policyMatches(policy: Pick<PolicyRow, 'subjectType' | 'subjectId'>, ctx: SecurityContext): boolean {
  switch (policy.subjectType) {
    case 'role':
      return ctx.role !== null && policy.subjectId === ctx.role
    case 'user':
      return ctx.userId !== null && policy.subjectId === ctx.userId
    case 'embed':
      return !!ctx.embedId && policy.subjectId === ctx.embedId
  }
}

/**
 * A policy refusal. 403 with its own code, so a caller can tell "you may not
 * see this" from "you asked for something that does not exist" — and so a
 * mis-minted embed token surfaces as a fixable configuration error rather than
 * as an empty chart.
 */
const policyRefusal = (message: string, details: Record<string, unknown>): AppError =>
  new AppError('policy_denied', message, 403, details)

/**
 * Substitute a `{ claim }` value out of the caller's context.
 *
 * A missing claim throws. One embed serving a hundred of somebody's customers
 * is exactly the case this exists for, and the failure mode that must not exist
 * is a token minted without `branch` seeing every branch.
 */
function resolveValue(filter: PolicyFilter, ctx: SecurityContext, policyId: string): unknown {
  const { value } = filter
  if (value === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const name = (value as { claim: string }).claim
  const claims = ctx.claims ?? {}
  if (!(name in claims)) {
    throw policyRefusal(`This view is restricted by "${name}", and the request carries no such value`, {
      policyId,
      claim: name,
    })
  }
  const resolved = claims[name]
  if (resolved === null || resolved === undefined) {
    throw policyRefusal(`This view is restricted by "${name}", and the request carries no such value`, {
      policyId,
      claim: name,
    })
  }
  return resolved
}

/** Value arity, re-checked after substitution: a claim can arrive the wrong shape. */
function checkArity(filter: AnalyticsFilter, policyId: string): void {
  const takesNone = NO_VALUE_OPERATORS.includes(filter.operator)
  if (takesNone) return
  if (filter.value === undefined) {
    throw errors.internal(`policy ${policyId}: ${filter.operator} requires a value`)
  }
  const isList = filter.operator === 'in' || filter.operator === 'not_in'
  if (isList && (!Array.isArray(filter.value) || filter.value.length === 0)) {
    throw policyRefusal('This view is restricted to an empty set of values', { policyId })
  }
  if (filter.operator === 'between' && (!Array.isArray(filter.value) || filter.value.length !== 2)) {
    throw errors.internal(`policy ${policyId}: between requires exactly two values`)
  }
  if (!isList && filter.operator !== 'between' && Array.isArray(filter.value)) {
    throw policyRefusal('This view is restricted by a single value but received a list', { policyId })
  }
}

/** Fold every matching policy into one effect. Pure — the tests plan without a database. */
export function resolvePolicies(policies: PolicyRow[], ctx: SecurityContext): PolicyEffect {
  const matched = policies.filter((policy) => policyMatches(policy, ctx))
  if (matched.length === 0) return { filters: [], masked: new Set(), maskSensitive: false, applied: [] }

  const filters: AnalyticsFilter[] = []
  const masked = new Set<string>()
  let maskSensitive = false

  for (const policy of matched) {
    for (const raw of (policy.rowFilter as PolicyFilter[]) ?? []) {
      const filter: AnalyticsFilter = {
        field: raw.field,
        operator: raw.operator,
        value: resolveValue(raw, ctx, policy.id) as AnalyticsFilter['value'],
      }
      checkArity(filter, policy.id)
      filters.push(filter)
    }
    for (const key of policy.maskedFields ?? []) masked.add(key)
    if (policy.maskSensitive) maskSensitive = true
  }

  return { filters, masked, maskSensitive, applied: matched.map((p) => p.id) }
}

export async function loadPolicyEffect(
  workspaceId: string,
  datasetId: string,
  ctx: SecurityContext | null,
): Promise<PolicyEffect> {
  // No context means no caller to restrict — the internal paths that have one
  // pass it, and the ones that do not (a filter's option list runs as the
  // dashboard) inherit the caller's effect from their own call site.
  if (!ctx) return EMPTY_EFFECT
  const policies = await listPolicies(workspaceId, datasetId)
  if (policies.length === 0) return EMPTY_EFFECT
  return resolvePolicies(policies, ctx)
}

export const serializePolicy = (row: PolicyRow) => ({
  id: row.id,
  datasetId: row.datasetId,
  name: row.name,
  subjectType: row.subjectType,
  subjectId: row.subjectId,
  rowFilter: row.rowFilter,
  maskedFields: row.maskedFields,
  maskSensitive: row.maskSensitive,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})
