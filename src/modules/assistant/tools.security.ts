import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { pentestFindings, pentestRuns, pentestTargets } from '../../db/schema/pentest.js'
import { errors } from '../../lib/errors.js'
import { guidanceFor } from '../pentest/remediation.js'
import { CHECK_CATEGORIES, FINDING_STATUSES, SEVERITIES, scopeOf } from '../pentest/schemas.js'
import { planForTarget } from '../pentest/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * BURPSUITE Phase 5 × PLAN_9 — the security testing read tools.
 *
 * These let the assistant answer "what are our open security findings", "what
 * would testing this API involve" and "how do I fix this one" from the same
 * rows the Security pages show.
 *
 * Reads only. A plan is built from the catalog and sends nothing. Starting a
 * run is an action behind the approval flow (actions.security.ts) — a model
 * never decides mid-conversation to send requests at somebody's system.
 *
 * Withheld on purpose: a target's auth profile (whether a credential exists is
 * nobody's question to a chat), the raw request/response of a finding beyond
 * what decided it, and any way to name a target that is not already registered —
 * there is no tool here that takes a URL.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number => Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({ type: 'integer', minimum: 1, maximum: config.ASSISTANT_MAX_TOOL_RESULTS, description })

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type TargetRow = typeof pentestTargets.$inferSelect

/** A target by id or by its exact name — always inside the caller's workspace. */
export async function resolveSecurityTarget(ctx: Pick<ToolContext, 'workspaceId'>, ref: string): Promise<TargetRow> {
  const key = ref.trim()
  const [row] = await db
    .select()
    .from(pentestTargets)
    .where(and(eq(pentestTargets.workspaceId, ctx.workspaceId), UUID_RE.test(key) ? eq(pentestTargets.id, key) : eq(pentestTargets.name, key)))
    .limit(1)
  if (!row) throw errors.notFound('security target', key)
  return row
}

const endpointOf = (f: { method: string | null; path: string | null }): string => (f.path ? `${f.method ?? ''} ${f.path}`.trim() : 'whole target')

// ---- targets -----------------------------------------------------------------------------------

const listSecurityTargetsInput = z.object({ limit: limitSchema })

const listSecurityTargets: AssistantTool<z.infer<typeof listSecurityTargetsInput>> = {
  name: 'listSecurityTargets',
  description:
    'List the security testing targets of this workspace: the applications and APIs that may be security-tested, whether each is approved, its environment, ' +
    'its scope, when it last ran and how many findings are open. Each row carries the name the other security tools take.',
  risk: 'read',
  input: listSecurityTargetsInput,
  parameters: objectSchema({ limit: limitField('how many targets to return (default 20)') }),
  async run(ctx, input) {
    const targets = await db
      .select()
      .from(pentestTargets)
      .where(eq(pentestTargets.workspaceId, ctx.workspaceId))
      .orderBy(desc(pentestTargets.updatedAt))
      .limit(clampLimit(input.limit))
    const ids = targets.map((t) => t.id)
    const open = new Map<string, number>()
    const lastRun = new Map<string, { status: string; mode: string; at: string }>()
    if (ids.length > 0) {
      const [counts, runs] = await Promise.all([
        db
          .select({ targetId: pentestFindings.targetId, n: sql<number>`count(*)::int` })
          .from(pentestFindings)
          .where(and(eq(pentestFindings.workspaceId, ctx.workspaceId), inArray(pentestFindings.targetId, ids), eq(pentestFindings.status, 'open')))
          .groupBy(pentestFindings.targetId),
        db
          .selectDistinctOn([pentestRuns.targetId])
          .from(pentestRuns)
          .where(and(eq(pentestRuns.workspaceId, ctx.workspaceId), inArray(pentestRuns.targetId, ids)))
          .orderBy(pentestRuns.targetId, desc(pentestRuns.createdAt), desc(pentestRuns.id)),
      ])
      for (const c of counts) open.set(c.targetId, c.n)
      for (const r of runs) lastRun.set(r.targetId, { status: r.status, mode: r.mode, at: r.createdAt })
    }
    return {
      items: targets.map((t) => {
        const scope = scopeOf(t)
        return {
          targetId: t.id,
          name: t.name,
          baseUrl: t.baseUrl,
          environment: t.environment,
          approval: t.approvalStatus,
          source: t.sourceKind,
          allowedMethods: scope.allowedMethods,
          blockedPaths: scope.blockedPaths.length,
          openFindings: open.get(t.id) ?? 0,
          lastRun: lastRun.get(t.id) ?? null,
        }
      }),
    }
  },
  cite: () => [],
}

// ---- plan --------------------------------------------------------------------------------------

const getSecurityPlanInput = z.object({ target: z.string().min(1).max(200) })

const getSecurityPlan: AssistantTool<z.infer<typeof getSecurityPlanInput>> = {
  name: 'getSecurityPlan',
  description:
    'What a security run of one target would check, and why — built from its API specification without sending anything to it. Returns each check with its ' +
    'severity, the endpoint it concerns, whether it only reads the specification or would send a request, and the reasoning. Name the target as listSecurityTargets shows it.',
  risk: 'read',
  input: getSecurityPlanInput,
  parameters: objectSchema({ target: { type: 'string', description: 'target name or id from listSecurityTargets' } }, ['target']),
  async run(ctx, input) {
    const target = await resolveSecurityTarget(ctx, input.target)
    const plan = await planForTarget(target, 'safe_active')
    const shown = plan.checks.slice(0, clampLimit(undefined, 40))
    return {
      targetId: target.id,
      target: target.name,
      environment: target.environment,
      approval: target.approvalStatus,
      href: `/security/targets/${target.id}`,
      specificationVersion: plan.source?.version ?? null,
      summary: plan.riskSummary,
      // most severe first, as the planner orders them; a long plan is cut and says so
      checks: shown.map((c) => ({
        title: c.title,
        category: c.category,
        severity: c.severity,
        endpoint: endpointOf(c),
        kind: !c.requiresActive ? 'reads the specification' : c.runnable ? 'sends one unauthenticated request' : 'planned only — no run executes it yet',
        why: c.explanation,
        owasp: c.owasp,
      })),
      checksOmitted: plan.checks.length - shown.length,
    }
  },
  cite: (_input, output) => {
    const plan = output as { targetId: string; target: string; href: string }
    return [{ kind: 'document' as const, label: `Security plan — ${plan.target}`, href: plan.href, resourceId: plan.targetId }]
  },
}

// ---- findings ----------------------------------------------------------------------------------

const listSecurityFindingsInput = z.object({
  target: z.string().min(1).max(200).optional(),
  severity: z.enum(SEVERITIES).optional(),
  status: z.enum(FINDING_STATUSES).optional(),
  category: z.enum(CHECK_CATEGORIES).optional(),
  limit: limitSchema,
})

const listSecurityFindings: AssistantTool<z.infer<typeof listSecurityFindingsInput>> = {
  name: 'listSecurityFindings',
  description:
    'List security findings — for one target when you name it, otherwise across the workspace — most severe first. Defaults to open findings; pass a status to see ' +
    'accepted, fixed, false_positive or risk_accepted ones. Each row carries the finding id getSecurityFinding takes.',
  risk: 'read',
  input: listSecurityFindingsInput,
  parameters: objectSchema({
    target: { type: 'string', description: 'target name or id; omit for every target' },
    severity: { type: 'string', enum: [...SEVERITIES] },
    status: { type: 'string', enum: [...FINDING_STATUSES], description: 'defaults to open' },
    category: { type: 'string', enum: [...CHECK_CATEGORIES] },
    limit: limitField('how many findings to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(pentestFindings.workspaceId, ctx.workspaceId), eq(pentestFindings.status, input.status ?? 'open')]
    if (input.target) conds.push(eq(pentestFindings.targetId, (await resolveSecurityTarget(ctx, input.target)).id))
    if (input.severity) conds.push(eq(pentestFindings.severity, input.severity))
    if (input.category) conds.push(eq(pentestFindings.category, input.category))
    const rows = await db
      .select({ finding: pentestFindings, target: pentestTargets.name })
      .from(pentestFindings)
      .leftJoin(pentestTargets, eq(pentestTargets.id, pentestFindings.targetId))
      .where(and(...conds))
      // worst first: the enum is stored as text, so the rank is spelled out
      .orderBy(
        sql`case ${pentestFindings.severity} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`,
        desc(pentestFindings.lastSeenAt),
      )
      .limit(clampLimit(input.limit))
    return {
      items: rows.map(({ finding: f, target }) => ({
        findingId: f.id,
        title: f.title,
        severity: f.severity,
        confidence: f.confidence,
        status: f.status,
        category: f.category,
        endpoint: endpointOf(f),
        target,
        lastSeenAt: f.lastSeenAt,
        hasSupportCase: f.caseId !== null,
      })),
    }
  },
  cite: () => [],
}

const getSecurityFindingInput = z.object({ findingId: z.string().uuid() })

const getSecurityFinding: AssistantTool<z.infer<typeof getSecurityFindingInput>> = {
  name: 'getSecurityFinding',
  description:
    'One security finding in full: what was observed, why it matters, the OWASP category, the recommended fix as ordered steps, how to verify the fix, and how the ' +
    'finding has been triaged. Use this to explain a finding or to say how to fix it.',
  risk: 'read',
  input: getSecurityFindingInput,
  parameters: objectSchema({ findingId: { type: 'string', description: 'finding id from listSecurityFindings' } }, ['findingId']),
  async run(ctx, input) {
    const [row] = await db
      .select({ finding: pentestFindings, target: pentestTargets.name, environment: pentestTargets.environment })
      .from(pentestFindings)
      .leftJoin(pentestTargets, eq(pentestTargets.id, pentestFindings.targetId))
      .where(and(eq(pentestFindings.id, input.findingId), eq(pentestFindings.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (!row) throw errors.notFound('security finding', input.findingId)
    const f = row.finding
    const guidance = guidanceFor(f.category)
    const evidence = (f.evidence ?? {}) as { kind?: string; expected?: string; observed?: unknown }
    return {
      findingId: f.id,
      href: `/security/findings?finding=${f.id}`,
      title: f.title,
      severity: f.severity,
      confidence: f.confidence,
      status: f.status,
      category: f.category,
      owasp: f.owasp,
      endpoint: endpointOf(f),
      target: row.target,
      environment: row.environment,
      firstSeenAt: f.firstSeenAt,
      lastSeenAt: f.lastSeenAt,
      // how it was established, and the part of the evidence that decided it — not the whole exchange
      establishedBy: evidence.kind === 'exchange' ? 'an active check (one request sent to the target)' : 'the API specification (nothing was sent)',
      whatWasExpected: evidence.expected ?? null,
      whatWasObserved: evidence.kind === 'exchange' ? (evidence.observed ?? null) : null,
      impact: f.impact,
      whyItMatters: guidance?.impact ?? null,
      fix: guidance ? { summary: guidance.summary, steps: guidance.steps, verify: guidance.verify, references: guidance.references.map((r) => r.url) } : { summary: f.recommendation },
      supportCaseId: f.caseId,
    }
  },
  cite: (_input, output) => {
    const f = output as { findingId: string; title: string; href: string }
    return [{ kind: 'document' as const, label: f.title, href: f.href, resourceId: f.findingId }]
  },
}

export const ASSISTANT_SECURITY_TOOLS: AssistantTool<never>[] = [
  listSecurityTargets,
  getSecurityPlan,
  listSecurityFindings,
  getSecurityFinding,
] as unknown as AssistantTool<never>[]
