import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { runOneShotJson } from '../assistant/oneshot.js'
import {
  driverFor,
  type CloudResource,
  type Config as DriverConfig,
  type CostBreakdownReport,
  type CostExtras,
  type CostPeriod,
  type CostReport,
  type RightsizingRec,
  type Secrets,
} from './drivers.js'
import { costCapabilities, previousWindow } from './cost-detail.js'
import type { Provider } from './registry.js'

/**
 * Cost analysis — what the bill means and what to do about it.
 *
 * Three rules shape this file, and each of them is a refusal:
 *
 * 1. The SERVER assembles the evidence. The model gets no credential, no
 *    account id and no tool — it reads a rendered summary of what we already
 *    read, exactly like PLAN_12 D6's insights.
 * 2. The model never emits a number. Every dollar figure in the output came
 *    from the provider (AWS's own rightsizing recommendation, or the bill), and
 *    a recommendation the platform cannot price says "not priced" rather than
 *    inventing a saving somebody would budget against.
 * 3. The safety is the validator, not the prompt (the PLAN_11 R5 precedent):
 *    a finding naming a service that is not on the bill, or a resource that is
 *    not in the enumeration, is DROPPED with a warning the reviewer sees.
 */

// --- deterministic signals ------------------------------------------------

export interface CostSignal {
  kind: 'stopped_instance' | 'idle_load_balancer' | 'nat_gateway' | 'unhealthy_targets' | 'rightsizing'
  resourceId: string
  name: string
  region: string
  service: string
  detail: string
  /** only ever set from the provider's own priced recommendation */
  estimatedMonthlySaving: number | null
  currency: string | null
}

const metaString = (r: CloudResource, key: string): string =>
  typeof r.metadata?.[key] === 'string' ? (r.metadata[key] as string) : ''

/**
 * What the SHIPPED resource enumeration can honestly say about waste. Nothing
 * here is inferred from a metric we do not collect: an unattached EBS volume
 * and an unassociated Elastic IP are the classic findings and are deliberately
 * absent, because `listResources` does not enumerate either and guessing at
 * them from an instance's volume list would report volumes that are attached.
 */
export function deterministicSignals(resources: CloudResource[], rightsizing: RightsizingRec[]): CostSignal[] {
  const out: CostSignal[] = []

  for (const r of resources) {
    const service = metaString(r, 'service')

    // A stopped instance bills nothing for compute but keeps every volume it
    // had — which is why the finding names the volumes, not the instance size.
    if (r.type === 'compute' && service === 'ec2' && r.status === 'stopped') {
      const volumes = Array.isArray(r.metadata?.volumeIds) ? (r.metadata.volumeIds as unknown[]).length : 0
      out.push({
        kind: 'stopped_instance',
        resourceId: r.id,
        name: r.name,
        region: r.region,
        service: 'ec2',
        detail: `stopped instance still holding ${volumes} EBS volume(s)`,
        estimatedMonthlySaving: null,
        currency: null,
      })
    }

    if (r.type === 'loadbalancer' && service === 'elbv2') {
      const groups = Array.isArray(r.metadata?.targetGroups)
        ? (r.metadata.targetGroups as Array<{ health?: Array<{ state?: string }> }>)
        : []
      const targets = groups.flatMap((g) => g.health ?? [])
      const healthy = targets.filter((t) => (t.state ?? '').toLowerCase() === 'healthy').length
      if (groups.length === 0 || targets.length === 0) {
        out.push({
          kind: 'idle_load_balancer',
          resourceId: r.id,
          name: r.name,
          region: r.region,
          service: 'elbv2',
          detail: groups.length === 0 ? 'load balancer with no target group' : 'load balancer with no registered targets',
          estimatedMonthlySaving: null,
          currency: null,
        })
      } else if (healthy === 0) {
        out.push({
          kind: 'unhealthy_targets',
          resourceId: r.id,
          name: r.name,
          region: r.region,
          service: 'elbv2',
          detail: `${targets.length} target(s) registered, none healthy`,
          estimatedMonthlySaving: null,
          currency: null,
        })
      }
    }

    // Billed per hour AND per GB processed. Not waste by itself — context for a
    // data-transfer line nobody can otherwise explain.
    if (r.type === 'network' && service === 'nat_gateway') {
      out.push({
        kind: 'nat_gateway',
        resourceId: r.id,
        name: r.name,
        region: r.region,
        service: 'nat_gateway',
        detail: 'NAT gateway — hourly charge plus per-GB data processing',
        estimatedMonthlySaving: null,
        currency: null,
      })
    }
  }

  for (const rec of rightsizing) {
    out.push({
      kind: 'rightsizing',
      resourceId: rec.resourceId,
      name: rec.name,
      region: rec.region ?? '',
      service: 'ec2',
      detail:
        rec.action === 'terminate'
          ? `AWS recommends terminating this ${rec.currentType ?? 'instance'}`
          : `AWS recommends ${rec.currentType ?? 'instance'} → ${rec.recommendedType ?? 'a smaller type'}`,
      estimatedMonthlySaving: rec.estimatedMonthlySaving,
      currency: rec.currency,
    })
  }

  return out
}

// --- evidence -------------------------------------------------------------

export interface CostEvidence {
  provider: Provider
  period: CostPeriod
  previousPeriod: CostPeriod
  summary: CostReport | null
  byService: CostBreakdownReport | null
  daily: CostBreakdownReport | null
  extras: CostExtras | null
  signals: CostSignal[]
  /** what could not be read, so the analysis can say so instead of assuming */
  gaps: string[]
}

export async function gatherCostEvidence(
  provider: Provider,
  config: DriverConfig,
  secrets: Secrets,
  period: CostPeriod,
): Promise<CostEvidence> {
  const driver = driverFor(provider)
  const caps = costCapabilities(provider)
  const gaps: string[] = []
  const soft = async <T>(label: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run()
    } catch (err) {
      gaps.push(`${label}: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  const [summary, byService, daily, extras, resources] = await Promise.all([
    soft('bill', () => driver.getCost(config, secrets, period)),
    caps.breakdown && driver.getCostBreakdown
      ? soft('service breakdown', () =>
          driver.getCostBreakdown!(config, secrets, {
            ...period,
            groupBy: 'service',
            granularity: 'MONTHLY',
            limit: 20,
            compare: true,
          }),
        )
      : Promise.resolve(null),
    caps.granularities.includes('DAILY') && driver.getCostBreakdown
      ? soft('daily trend', () =>
          driver.getCostBreakdown!(config, secrets, {
            ...period,
            groupBy: 'service',
            granularity: 'DAILY',
            limit: 8,
            compare: false,
          }),
        )
      : Promise.resolve(null),
    driver.getCostExtras ? soft('credits and recommendations', () => driver.getCostExtras!(config, secrets, period)) : Promise.resolve(null),
    soft('resource inventory', () => driver.listResources(config, secrets, {})),
  ])

  return {
    provider,
    period,
    previousPeriod: previousWindow(period),
    summary,
    byService,
    daily,
    extras,
    signals: deterministicSignals(resources ?? [], extras?.rightsizing ?? []),
    gaps,
  }
}

// --- prompt ---------------------------------------------------------------

const money = (n: number, currency: string): string => `${currency} ${n.toFixed(2)}`

/**
 * The evidence as text. Deliberately compact and deliberately complete about
 * what is MISSING: a model told nothing about a gap will fill it with a
 * confident sentence, so every unread source is listed by name.
 */
export function renderEvidence(ev: CostEvidence): string {
  const lines: string[] = []
  const currency = ev.summary?.currency ?? ev.byService?.currency ?? 'USD'

  lines.push(`Provider: ${ev.provider}`)
  lines.push(`Window: ${ev.period.from} → ${ev.period.to} (previous comparable window ${ev.previousPeriod.from} → ${ev.previousPeriod.to})`)
  if (ev.summary) lines.push(`Total for the window: ${money(ev.summary.total, currency)}`)

  if (ev.byService) {
    lines.push('', 'Cost by service (this window vs the previous one):')
    for (const item of ev.byService.items) {
      const delta =
        item.changePct == null
          ? item.prevCost === 0
            ? ' [new this window]'
            : ''
          : ` [${item.changePct >= 0 ? '+' : ''}${item.changePct.toFixed(1)}% vs ${money(item.prevCost ?? 0, currency)}]`
      lines.push(`- ${item.key}: ${money(item.cost, currency)} (${(item.share * 100).toFixed(1)}% of the bill)${delta}`)
    }
    if (ev.byService.truncated) {
      lines.push(`- ${ev.byService.truncated.count} smaller services totalling ${money(ev.byService.truncated.cost, currency)}`)
    }
  }

  if (ev.daily && ev.daily.series.length > 1) {
    const totals = ev.daily.series.map((p) => ({
      day: p.start,
      cost: p.groups.reduce((s, g) => s + g.cost, 0),
    }))
    lines.push('', 'Daily total:')
    lines.push(totals.map((t) => `${t.day}=${t.cost.toFixed(2)}`).join(' '))
  }

  const extras = ev.extras
  if (extras) {
    if (extras.credits && extras.credits.length > 0) {
      lines.push('', 'Non-usage line items (credits, refunds, tax, commitment fees):')
      for (const c of extras.credits) lines.push(`- ${c.service}: ${money(c.cost, c.currency)}`)
    }
    if (extras.savingsPlans) {
      lines.push(
        '',
        `Savings Plans: ${extras.savingsPlans.utilizationPct.toFixed(1)}% utilized, ${money(extras.savingsPlans.unusedCommitment, currency)} of commitment unused.`,
      )
    }
    if (extras.reservations) {
      lines.push(
        `Reserved instances: ${extras.reservations.utilizationPct.toFixed(1)}% utilized (${extras.reservations.usedHours.toFixed(0)} of ${extras.reservations.purchasedHours.toFixed(0)} purchased hours).`,
      )
    }
    if (extras.anomalies.length > 0) {
      lines.push('', "The provider's own anomaly detection flagged:")
      for (const a of extras.anomalies) {
        lines.push(
          `- ${a.service}${a.region ? ` in ${a.region}` : ''} from ${a.startDate}: ${money(a.totalImpact, currency)} above expected${a.impactPct != null ? ` (+${a.impactPct.toFixed(0)}%)` : ''}`,
        )
      }
    }
    if (extras.forecast) {
      lines.push('', `Provider forecast to ${extras.forecast.to}: ${money(extras.forecast.amount, extras.forecast.currency)}`)
    }
  }

  if (ev.signals.length > 0) {
    lines.push('', 'Resources the platform enumerated that are worth looking at (resourceId in brackets):')
    for (const s of ev.signals) {
      const priced =
        s.estimatedMonthlySaving != null ? ` — provider-estimated saving ${money(s.estimatedMonthlySaving, s.currency ?? currency)}/month` : ''
      lines.push(`- [${s.resourceId}] ${s.name} (${s.service}${s.region ? `, ${s.region}` : ''}): ${s.detail}${priced}`)
    }
  }

  if (ev.gaps.length > 0) {
    lines.push('', 'NOT AVAILABLE for this account (do not assume anything about these):')
    for (const g of ev.gaps) lines.push(`- ${g}`)
  }

  return lines.join('\n')
}

const SYSTEM = `You are a cloud cost analyst reading one account's bill for the platform's operators.

Everything you know is in the evidence below. You have no console, no metrics beyond what is quoted, and no
pricing catalogue.

Rules you must follow:
- NEVER write a dollar figure, a percentage saving, or any number that is not already in the evidence. If a
  recommendation would save money but the evidence does not price it, say so — savingBasis "not_priced".
- Only name a service that appears in the cost breakdown, and only name a resourceId that appears in brackets
  in the evidence.
- Label each finding FACT (directly stated in the evidence) or INFERENCE (a likely reading of it). A correlation
  between a cost rise and a resource is an INFERENCE, never a cause.
- A source listed as NOT AVAILABLE means you do not know. Say you do not know; do not assume it is fine or zero.
- Prefer the biggest drivers of the bill over the most obvious cleanups: a 40% line item growing is worth more
  attention than an idle load balancer.
- Be specific and short. An operator should be able to act on each recommendation without asking a follow-up.

Reply with ONLY a JSON object — no prose before or after, no code fences.
Shape:
{"summary":"2-4 sentences on what this bill is and what changed",
 "drivers":[{"service":"...","why":"why this line is what it is, or what changed"}],
 "findings":[{"kind":"idle|oversized|commitment|anomaly|growth|storage|architecture","severity":"high|medium|low",
   "title":"...","service":"...|null","resourceId":"...|null","label":"FACT|INFERENCE",
   "evidence":["quote the number or line you read"],"confidence":0.0}],
 "recommendations":[{"title":"...","action":"what to do","effort":"low|medium|high","risk":"what could go wrong",
   "steps":["..."],"resourceId":"...|null","savingBasis":"provider_estimate|not_priced","addresses":["finding title"]}]}`

const modelSchema = z.object({
  summary: z.string().max(2000).default(''),
  drivers: z
    .array(z.object({ service: z.string().max(200), why: z.string().max(600).default('') }))
    .max(12)
    .default([]),
  findings: z
    .array(
      z.object({
        kind: z
          .enum(['idle', 'oversized', 'commitment', 'anomaly', 'growth', 'storage', 'architecture'])
          .catch('architecture'),
        severity: z.enum(['high', 'medium', 'low']).catch('medium'),
        title: z.string().max(200),
        service: z.string().max(200).nullish().default(null),
        resourceId: z.string().max(400).nullish().default(null),
        label: z.enum(['FACT', 'INFERENCE']).catch('INFERENCE'),
        evidence: z.array(z.string().max(400)).max(8).default([]),
        confidence: z.coerce.number().min(0).max(1).catch(0.5),
      }),
    )
    .max(25)
    .default([]),
  recommendations: z
    .array(
      z.object({
        title: z.string().max(200),
        action: z.string().max(1000).default(''),
        effort: z.enum(['low', 'medium', 'high']).catch('medium'),
        risk: z.string().max(600).default(''),
        steps: z.array(z.string().max(400)).max(8).default([]),
        resourceId: z.string().max(400).nullish().default(null),
        savingBasis: z.enum(['provider_estimate', 'not_priced']).catch('not_priced'),
        addresses: z.array(z.string().max(200)).max(6).default([]),
      }),
    )
    .max(20)
    .default([]),
})

// --- validated output -----------------------------------------------------

export interface CostAnalysis {
  summary: string
  drivers: Array<{ service: string; cost: number; share: number; changePct: number | null; why: string }>
  findings: Array<{
    kind: string
    severity: 'high' | 'medium' | 'low'
    title: string
    service: string | null
    resourceId: string | null
    label: 'FACT' | 'INFERENCE'
    evidence: string[]
    confidence: number
    /** filled from the provider's own priced recommendation, never by the model */
    estimatedMonthlySaving: number | null
    currency: string | null
  }>
  recommendations: Array<{
    title: string
    action: string
    effort: 'low' | 'medium' | 'high'
    risk: string
    steps: string[]
    resourceId: string | null
    savingBasis: 'provider_estimate' | 'not_priced'
    estimatedMonthlySaving: number | null
    currency: string | null
    addresses: string[]
  }>
  /** provider-priced savings only — the sum of what somebody else was willing to state */
  pricedMonthlySaving: { amount: number; currency: string; from: number } | null
  /** what the validator dropped, and why. Shown to the reviewer, never hidden. */
  warnings: string[]
  gaps: string[]
  model: string
  period: CostPeriod
  generatedAt: string
}

/**
 * Re-resolve every claim against the evidence. This is the safety, not the
 * prompt: a service that is not on the bill, or a resource that is not in the
 * enumeration, cannot survive being mentioned.
 */
export function enforceAnalysisInvariants(
  raw: z.infer<typeof modelSchema>,
  ev: CostEvidence,
  modelName: string,
): CostAnalysis {
  const warnings: string[] = []
  const currency = ev.summary?.currency ?? ev.byService?.currency ?? 'USD'

  const serviceCosts = new Map<string, { cost: number; share: number; changePct: number | null }>()
  for (const item of ev.byService?.items ?? []) {
    serviceCosts.set(item.key.toLowerCase(), { cost: item.cost, share: item.share, changePct: item.changePct })
  }
  for (const item of ev.summary?.items ?? []) {
    if (!serviceCosts.has(item.service.toLowerCase())) {
      serviceCosts.set(item.service.toLowerCase(), { cost: item.cost, share: 0, changePct: null })
    }
  }

  const signalsById = new Map(ev.signals.map((s) => [s.resourceId, s]))

  const knownService = (name: string | null | undefined): string | null => {
    if (!name) return null
    const hit = serviceCosts.get(name.toLowerCase())
    return hit ? name : null
  }

  const drivers = raw.drivers.flatMap((d) => {
    const known = serviceCosts.get(d.service.toLowerCase())
    if (!known) {
      warnings.push(`Dropped driver "${d.service}" — no line by that name on this bill.`)
      return []
    }
    return [{ service: d.service, cost: known.cost, share: known.share, changePct: known.changePct, why: d.why }]
  })

  const findings = raw.findings.flatMap((f) => {
    if (f.resourceId && !signalsById.has(f.resourceId)) {
      warnings.push(`Dropped finding "${f.title}" — resource ${f.resourceId} is not in this account's enumeration.`)
      return []
    }
    if (f.service && !knownService(f.service) && !f.resourceId) {
      warnings.push(`Dropped finding "${f.title}" — service "${f.service}" is not on this bill.`)
      return []
    }
    const signal = f.resourceId ? signalsById.get(f.resourceId) : undefined
    return [
      {
        kind: f.kind,
        severity: f.severity,
        title: f.title,
        service: knownService(f.service) ?? signal?.service ?? null,
        resourceId: f.resourceId ?? null,
        label: f.label,
        evidence: f.evidence,
        confidence: f.confidence,
        estimatedMonthlySaving: signal?.estimatedMonthlySaving ?? null,
        currency: signal?.currency ?? null,
      },
    ]
  })

  const recommendations = raw.recommendations.map((r) => {
    const signal = r.resourceId ? signalsById.get(r.resourceId) : undefined
    if (r.resourceId && !signal) {
      warnings.push(`Recommendation "${r.title}" named an unknown resource ${r.resourceId}; the reference was removed.`)
    }
    const priced = signal?.estimatedMonthlySaving ?? null
    // The model may claim a provider estimate; it only survives if the provider
    // actually made one for that resource.
    const basis: 'provider_estimate' | 'not_priced' = priced != null ? 'provider_estimate' : 'not_priced'
    if (r.savingBasis === 'provider_estimate' && priced == null) {
      warnings.push(`Recommendation "${r.title}" claimed a provider estimate that does not exist; reported as not priced.`)
    }
    return {
      title: r.title,
      action: r.action,
      effort: r.effort,
      risk: r.risk,
      steps: r.steps,
      resourceId: signal ? r.resourceId! : null,
      savingBasis: basis,
      estimatedMonthlySaving: priced,
      currency: priced != null ? (signal?.currency ?? currency) : null,
      addresses: r.addresses,
    }
  })

  const pricedSignals = ev.signals.filter((s) => s.estimatedMonthlySaving != null)
  const pricedMonthlySaving =
    pricedSignals.length > 0
      ? {
          amount: pricedSignals.reduce((sum, s) => sum + (s.estimatedMonthlySaving ?? 0), 0),
          currency: pricedSignals[0]!.currency ?? currency,
          from: pricedSignals.length,
        }
      : null

  return {
    summary: raw.summary,
    drivers,
    findings,
    recommendations,
    pricedMonthlySaving,
    warnings,
    gaps: ev.gaps,
    model: modelName,
    period: ev.period,
    generatedAt: new Date().toISOString(),
  }
}

export async function analyzeAccountCost(opts: {
  workspaceId: string
  provider: Provider
  config: DriverConfig
  secrets: Secrets
  period: CostPeriod
  modelId?: string | null
}): Promise<CostAnalysis> {
  const ev = await gatherCostEvidence(opts.provider, opts.config, opts.secrets, opts.period)
  // Nothing read means nothing to analyze. Handing a model an empty page and
  // printing whatever it says is how a flat bill gets described in detail.
  if (!ev.summary && !ev.byService) {
    throw errors.badRequest(
      'cost_unreadable',
      `No cost data could be read for this ${opts.provider} account${ev.gaps.length > 0 ? `: ${ev.gaps[0]}` : ''}`,
      { gaps: ev.gaps },
    )
  }
  const result = await runOneShotJson({
    workspaceId: opts.workspaceId,
    modelId: opts.modelId ?? null,
    system: SYSTEM,
    user: renderEvidence(ev),
    schema: modelSchema,
  })
  return enforceAnalysisInvariants(result.data, ev, result.modelName)
}
