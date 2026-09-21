import { and, desc, eq, ilike } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { maintenanceWindows, remediationPolicies } from '../../db/schema/remediation.js'
import { errors } from '../../lib/errors.js'
import { listTransitions } from '../alerts/transitions.js'
import { getSettings, windowOpenAt } from '../remediation/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 4 — incident triage depth.
 *
 * Waves 1–3 answered "why is this down" for a host and for the data. This wave answers the
 * two questions an incident review asks afterwards, and the assistant could answer neither
 * because both are about things that did **not** happen:
 *
 *   why did nothing FIRE?    `listAlerts` reads fired alerts only, so a rule that is disabled,
 *                            never evaluated, erroring, or sitting at `ok` because its
 *                            threshold is wrong is indistinguishable from "no rule exists"
 *   why did nothing get FIXED? `listAutoFixExecutions` reads executions only, so a policy
 *                            that never ran — halted kill switch, open maintenance window,
 *                            disabled, dry-run — leaves nothing to read at all
 *
 * Silence is the hardest evidence to reason about, and the shape both tools share is that
 * they report the CONFIGURATION beside the state, so the model can name which of the two it
 * is looking at instead of guessing from an empty list.
 *
 * Every tool here is a read. Acknowledging and silencing an alert are the writes §7 ranks
 * first and they stay out of this wave: they belong behind the N6 approval flow, not beside
 * the reads that explain them.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface RuleEvalState {
  status?: 'ok' | 'warning' | 'pending' | 'firing'
  lastValue?: number | null
  lastEvaluatedAt?: string | null
  lastError?: string | null
  activeAlertId?: string | null
  incidentCaseId?: string | null
}

const stateOf = (row: { evalState: unknown }): RuleEvalState => (row.evalState as RuleEvalState | null) ?? {}

/**
 * A condition in one line. The stored condition is a discriminated union with a query object
 * per kind, and a model reading eight nested fields to learn "CPU above 90" spends the turn's
 * bytes on shape rather than meaning.
 */
function describeCondition(raw: unknown): { kind: string; summary: string; threshold: number | null } {
  const cond = (raw ?? {}) as {
    query?: { kind?: string; metric?: string; expr?: string; check?: string; field?: string; serviceId?: string }
    operator?: string
    threshold?: number
    for?: string
    warnThreshold?: number
  }
  const q = cond.query ?? {}
  const subject = q.metric ?? q.expr ?? q.check ?? q.field ?? q.kind ?? 'value'
  const parts = [subject, cond.operator ?? '', cond.threshold ?? ''].filter((p) => p !== '' && p !== undefined)
  return {
    kind: q.kind ?? 'unknown',
    summary: `${parts.join(' ')}${cond.for ? ` for ${cond.for}` : ''}`.trim(),
    threshold: cond.threshold ?? null,
  }
}

// ---- alert rules ---------------------------------------------------------------------------

const listAlertRulesInput = z.object({
  q: z.string().max(200).optional(),
  enabled: z.boolean().optional(),
  status: z.enum(['ok', 'warning', 'pending', 'firing']).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  limit: limitSchema,
})

const listAlertRules: AssistantTool<z.infer<typeof listAlertRulesInput>> = {
  name: 'listAlertRules',
  description:
    'The alert rules configured in this workspace — what each one measures, its threshold, whether it is enabled, ' +
    'its current evaluation status (ok, warning, pending, firing), when it last evaluated and whether that evaluation ERRORED. ' +
    'This is the tool for "why did nothing alert us": listAlerts shows only rules that fired, so a rule that is disabled, ' +
    'never evaluated, failing to evaluate, or simply set above what happened is invisible there and visible here. ' +
    'It also tells you whether a rule for this symptom exists at all.',
  risk: 'read',
  input: listAlertRulesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the rule name' },
    enabled: { type: 'boolean', description: 'only enabled (true) or only disabled (false) rules' },
    status: {
      type: 'string',
      enum: ['ok', 'warning', 'pending', 'firing'],
      description: 'only rules whose last evaluation left them in this state',
    },
    severity: { type: 'string', enum: ['info', 'warning', 'critical'], description: 'only rules of this severity' },
    limit: limitField('how many rules to return (default 20)'),
  }),
  async run(ctx: ToolContext, input) {
    const conds = [eq(alertRules.workspaceId, ctx.workspaceId)]
    if (input.enabled !== undefined) conds.push(eq(alertRules.enabled, input.enabled))
    if (input.severity) conds.push(eq(alertRules.severity, input.severity))
    if (input.q) conds.push(ilike(alertRules.name, `%${input.q}%`))
    const rows = await db
      .select()
      .from(alertRules)
      .where(and(...conds))
      .orderBy(desc(alertRules.createdAt))
      .limit(clampLimit(input.limit))

    const items = rows
      .map((row) => ({ row, state: stateOf(row) }))
      .filter((entry) => !input.status || (entry.state.status ?? 'ok') === input.status)
      .map(({ row, state }) => {
        const condition = describeCondition(row.condition)
        return {
          id: row.id,
          name: row.name,
          enabled: row.enabled,
          severity: row.severity,
          kind: condition.kind,
          condition: condition.summary,
          threshold: condition.threshold,
          status: state.status ?? 'ok',
          lastValue: state.lastValue ?? null,
          lastEvaluatedAt: state.lastEvaluatedAt ?? null,
          // an erroring rule is not a quiet rule: it is a rule that cannot answer, and
          // it reports `ok` in every list that does not read this field
          lastError: state.lastError ?? null,
          activeAlertId: state.activeAlertId ?? null,
          incidentCaseId: state.incidentCaseId ?? null,
          channels: ((row.channels as Array<{ type?: string }> | null) ?? []).map((c) => c.type ?? 'unknown'),
        }
      })

    const disabled = items.filter((item) => !item.enabled).length
    const erroring = items.filter((item) => item.lastError).length
    return {
      total: items.length,
      disabled,
      erroring,
      items,
      ...(erroring > 0
        ? { note: 'Some rules failed their last evaluation. A rule that cannot evaluate never fires, and its status still reads "ok".' }
        : {}),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((rule) => ({
      kind: 'alert' as const,
      label: rule.name,
      href: '/alerts',
      resourceId: rule.id,
    })),
}

// ---- transitions ---------------------------------------------------------------------------

const listAlertTransitionsInput = z.object({ rule: z.string().min(1).max(200), limit: limitSchema })

/** Rules are named, not slugged — a model will say "API error rate", not a uuid. */
async function resolveRule(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) {
    const [byId] = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.id, ref), eq(alertRules.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (byId) return byId
  }
  const [byName] = await db
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.name, ref), eq(alertRules.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byName) return byName
  const [byLike] = await db
    .select()
    .from(alertRules)
    .where(and(ilike(alertRules.name, `%${ref}%`), eq(alertRules.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byLike) return byLike
  throw errors.notFound('alert rule', ref)
}

const listAlertTransitions: AssistantTool<z.infer<typeof listAlertTransitionsInput>> = {
  name: 'listAlertTransitions',
  description:
    'Every recorded change of one alert rule\'s evaluation status — ok → warning → pending → firing and back — newest first, ' +
    'with the value and threshold at each change. This is how you tell a rule that flapped twenty times from one that fired once and stayed, ' +
    'and how you place the moment a symptom started against a deploy or a host event. A warning transition never created an alert, so it appears only here.',
  risk: 'read',
  input: listAlertTransitionsInput,
  parameters: objectSchema(
    {
      rule: { type: 'string', description: 'the alert rule, by name or id (from listAlertRules)' },
      limit: limitField('how many transitions to return (default 20)'),
    },
    ['rule'],
  ),
  async run(ctx, input) {
    const rule = await resolveRule(ctx, input.rule)
    const items = await listTransitions(ctx.workspaceId, rule.id, clampLimit(input.limit))
    const state = stateOf(rule)
    return {
      rule: { id: rule.id, name: rule.name, enabled: rule.enabled, status: state.status ?? 'ok' },
      total: items.length,
      items,
      ...(items.length === 0
        ? {
            note:
              'No transitions are recorded for this rule. Transitions are written from the moment a rule changes state, so a rule that has ' +
              'never left "ok" — or one older than this history — legitimately has none. It is not evidence that it never fired.',
          }
        : {}),
    }
  },
  cite: (_input, output) => {
    const rule = (output as { rule: { id: string; name: string } }).rule
    return [{ kind: 'alert', label: `${rule.name} — state changes`, href: '/alerts', resourceId: rule.id }]
  },
}

// ---- remediation ----------------------------------------------------------------------------

const listRemediationPoliciesInput = z.object({ enabled: z.boolean().optional(), limit: limitSchema })

const listRemediationPolicies: AssistantTool<z.infer<typeof listRemediationPoliciesInput>> = {
  name: 'listRemediationPolicies',
  description:
    'The Auto-Fix (self-healing) policies in this workspace — what triggers each one, what it would do, which hosts it targets, ' +
    'whether it is enabled or in dry-run, and its rate limits — together with the two things that stop ALL of them: ' +
    'the workspace kill switch, and any maintenance window that is open right now. ' +
    'This is the tool for "why did the platform not fix it": listAutoFixExecutions shows runs, so a policy that never ran leaves nothing there to read.',
  risk: 'read',
  input: listRemediationPoliciesInput,
  parameters: objectSchema({
    enabled: { type: 'boolean', description: 'only enabled (true) or only disabled (false) policies' },
    limit: limitField('how many policies to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(remediationPolicies.workspaceId, ctx.workspaceId)]
    if (input.enabled !== undefined) conds.push(eq(remediationPolicies.enabled, input.enabled))
    const now = new Date()
    const [rows, settings, windows] = await Promise.all([
      db
        .select()
        .from(remediationPolicies)
        .where(and(...conds))
        .orderBy(desc(remediationPolicies.createdAt))
        .limit(clampLimit(input.limit)),
      getSettings(ctx.workspaceId),
      db
        .select()
        .from(maintenanceWindows)
        .where(and(eq(maintenanceWindows.workspaceId, ctx.workspaceId), eq(maintenanceWindows.enabled, true))),
    ])

    /**
     * `activeMaintenanceWindow` answers for ONE node, because a window's scope may name
     * hosts. With no node in hand the honest answer is which windows are open at all —
     * `windowOpenAt` is the same predicate the guard chain uses, so an "open" here is the
     * one the engine would see.
     */
    const open = windows.filter((row) => windowOpenAt(row, now))

    return {
      // the two answers that make every policy below irrelevant, so they come first
      killSwitch: {
        halted: settings.killSwitch,
        since: settings.killSwitchAt,
        by: settings.killSwitchBy,
        reason: settings.killSwitchReason,
      },
      maintenanceWindowsOpen: open.map((row) => ({
        id: row.id,
        name: row.name,
        scope: row.scope,
        cron: row.cron,
        timezone: row.timezone,
        durationSeconds: row.durationSeconds,
      })),
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        enabled: row.enabled,
        // a dry-run policy "ran" and changed nothing — the distinction an execution list
        // records but a reader skimming it will miss
        dryRun: row.dryRun,
        trigger: row.trigger,
        target: row.target,
        steps: ((row.steps as Array<{ type?: string; action?: string }> | null) ?? []).map(
          (step) => step.action ?? step.type ?? 'step',
        ),
        cooldownSeconds: row.cooldownSeconds,
        maxPerWindow: row.maxPerWindow,
        windowSeconds: row.windowSeconds,
        maxNodes: row.maxNodes,
        lastTriggeredAt: row.lastTriggeredAt,
      })),
      note: settings.killSwitch
        ? 'Actuation is HALTED for this workspace: no policy runs and none will, whatever their triggers say, until the kill switch is lifted.'
        : open.length > 0
          ? 'A maintenance window is open: policies whose targets fall in its scope are skipped while it lasts.'
          : 'Actuation is not halted and no maintenance window is open, so a policy that did not run was stopped by its own trigger, guards or rate limits.',
    }
  },
  cite: () => [{ kind: 'audit', label: 'Auto-Fix policies', href: '/remediation' }],
}

// ---- probes ----------------------------------------------------------------------------------

const listProbesInput = z.object({ limit: limitSchema })

interface HttpScrape {
  type?: string
  url?: string
  method?: string
  expectStatus?: string
  contentMatch?: string
  timeoutMs?: number
  intervalSeconds?: number
}

const listProbes: AssistantTool<z.infer<typeof listProbesInput>> = {
  name: 'listProbes',
  description:
    'The HTTP checks running in this workspace: which URL each one calls, how often, what it expects back, and whether the last check passed. ' +
    'A probe is a monitored service on the http driver — this is what answers "is the site up from our side" and "when did it start failing", ' +
    'as opposed to what the application itself reports. Use getServiceMetrics on the same name for uptime and latency over time.',
  risk: 'read',
  input: listProbesInput,
  parameters: objectSchema({ limit: limitField('how many probes to return (default 20)') }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(monitoredServices)
      .where(eq(monitoredServices.workspaceId, ctx.workspaceId))
      .orderBy(desc(monitoredServices.createdAt))
      .limit(200)
    const probes = rows.filter((row) => (row.scrape as HttpScrape).type === 'http')
    const limit = clampLimit(input.limit)
    return {
      total: probes.length,
      items: probes.slice(0, limit).map((row) => {
        const scrape = row.scrape as HttpScrape
        return {
          id: row.id,
          name: row.name,
          env: row.env,
          enabled: row.enabled,
          url: scrape.url ?? null,
          method: scrape.method ?? 'GET',
          expectStatus: scrape.expectStatus ?? '2xx',
          contentMatch: scrape.contentMatch ?? null,
          intervalSeconds: scrape.intervalSeconds ?? null,
          timeoutMs: scrape.timeoutMs ?? null,
          // the scraper's own verdicts, so this costs no aggregation
          status: row.computedStatus,
          lastCheck: row.lastScrapeStatus,
          lastCheckAt: row.lastScrapeAt,
          lastError: row.lastScrapeError,
          /**
           * `headers` and `body` are deliberately absent. A probe's headers are where an
           * API key or a session cookie lives — the check's own credential — and the
           * question ("what does this probe call, and did it pass?") is answered without them.
           */
        }
      }),
      ...(probes.length > limit ? { truncated: true } : {}),
      ...(probes.length === 0
        ? { note: 'No HTTP probes are configured. Other monitored services may still exist — listServices shows every driver.' }
        : {}),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((probe) => ({
      kind: 'metric' as const,
      label: probe.name,
      href: `/observe/${probe.id}`,
      resourceId: probe.id,
    })),
}

export const ASSISTANT_TRIAGE_TOOLS: AssistantTool<never>[] = [
  listAlertRules,
  listAlertTransitions,
  listRemediationPolicies,
  listProbes,
] as unknown as AssistantTool<never>[]
