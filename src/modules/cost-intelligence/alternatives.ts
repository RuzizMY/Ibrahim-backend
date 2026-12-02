import { round2 } from './ccc/mapper.js'
import type { PriceBook } from './pricing.js'
import { candidateRegions, geographyOf } from './regions.js'
import {
  CLOUD_PROVIDERS,
  type Alternative,
  type CloudProvider,
  type Confidence,
  type EstimateLine,
  type LineAlternatives,
  type PricingRecord,
  type ProviderSummary,
} from './types.js'

/**
 * docs/CCC.md §7 / §14 / §15 — cross-cloud candidates for one compute line.
 *
 * A candidate must have at least the current vCPU and memory, the same CPU
 * architecture, the same GPU stance, and be current-generation. Among those the
 * cheapest wins, ties to the closest size. It is never called an "equivalent":
 * the best confidence a cross-cloud match can earn is MEDIUM, and it drops to
 * LOW for a region change, a much larger shape or a CPU model that differs in
 * kind (shared vs dedicated). Every candidate carries its reasons and caveats.
 */

const SIZE_SLACK = 1.5

const isArm = (arch: string[]) => arch.some((a) => /arm|aarch/i.test(a))

function shapeOf(line: EstimateLine, record: PricingRecord | undefined) {
  return {
    vcpu: line.vcpu ?? record?.vcpu ?? null,
    memoryGb: line.memoryGb ?? record?.memoryGb ?? null,
    arm: record ? isArm(record.arch) : false,
    gpu: record?.gpu ?? 0,
    burstable: record?.burstable ?? false,
  }
}

const SHARED_CPU: CloudProvider[] = ['digitalocean']

export async function alternativesForLine(
  book: PriceBook,
  line: EstimateLine,
  current: PricingRecord | undefined,
  targets: CloudProvider[] = [...CLOUD_PROVIDERS],
): Promise<LineAlternatives> {
  const shape = shapeOf(line, current)
  const result: LineAlternatives = {
    address: line.address,
    component: line.component,
    current: {
      provider: line.provider,
      sku: line.sku,
      region: line.region,
      monthlyUsd: line.monthlyUsd,
    },
    candidates: [],
    missing: [],
  }
  if (shape.vcpu == null || shape.memoryGb == null) {
    for (const p of targets)
      if (p !== line.provider)
        result.missing.push({
          provider: p,
          reason: 'The current size has no known vCPU/memory to match against',
        })
    return result
  }
  const geo = geographyOf(line.provider, line.region)
  for (const target of targets) {
    if (target === line.provider) continue
    const regions = candidateRegions(target, geo)
    if (!regions.length) {
      result.missing.push({
        provider: target,
        reason: geo
          ? `No ${target} region serves ${geo.name} or a nearby geography`
          : `Region ${line.region ?? '(none)'} is not mapped to a geography`,
      })
      continue
    }
    let found: Alternative | null = null
    let lastReason = 'No size with at least the same vCPU and memory'
    for (const choice of regions) {
      const answer = await book.price({
        category: 'compute',
        provider: [target],
        region: choice.region,
        minVcpu: shape.vcpu,
        maxVcpu: Math.ceil(shape.vcpu * 2),
        minMemoryGb: shape.memoryGb,
        maxMemoryGb: Math.ceil(shape.memoryGb * 2),
      })
      const fits = answer.records.filter(
        (r) =>
          r.provider === target &&
          r.vcpu != null &&
          r.memoryGb != null &&
          r.vcpu >= shape.vcpu! &&
          r.memoryGb >= shape.memoryGb! * 0.98 &&
          !r.previousGeneration &&
          (shape.gpu > 0 ? r.gpu >= shape.gpu : r.gpu === 0) &&
          (r.arch.length === 0 || isArm(r.arch) === shape.arm),
      )
      if (!fits.length) {
        if (answer.gaps.length) lastReason = answer.gaps.map((g) => g.reason).join('; ')
        continue
      }
      fits.sort((a, b) => a.hourlyUsd - b.hourlyUsd || a.vcpu! + a.memoryGb! - (b.vcpu! + b.memoryGb!))
      const best = fits[0]!
      found = describe(line, shape, best, choice.regionChanged, choice.note)
      break
    }
    if (found) result.candidates.push(found)
    else result.missing.push({ provider: target, reason: lastReason })
  }
  result.candidates.sort((a, b) => a.monthlyUsd - b.monthlyUsd)
  return result
}

function describe(
  line: EstimateLine,
  shape: ReturnType<typeof shapeOf>,
  r: PricingRecord,
  regionChanged: boolean,
  regionNote: string | null,
): Alternative {
  const monthly = round2(r.monthlyUsd * line.quantity)
  const savings = round2(line.monthlyUsd - monthly)
  const reasons: string[] = []
  const caveats: string[] = [
    'Cross-cloud match by vCPU and memory — not an identical machine',
    'Network egress and storage are priced differently and not included',
  ]
  let confidence: Confidence = 'medium'

  if (savings > 0) reasons.push('Lower on-demand list price')
  reasons.push(`${r.vcpu} vCPU / ${r.memoryGb} GB vs ${shape.vcpu} vCPU / ${shape.memoryGb} GB today`)
  if (regionChanged) {
    confidence = 'low'
    caveats.push(regionNote ?? 'Different region')
  } else reasons.push('Same target geography')
  if (r.vcpu! > shape.vcpu! * SIZE_SLACK || r.memoryGb! > shape.memoryGb! * SIZE_SLACK) {
    confidence = 'low'
    caveats.push('The nearest size on this provider is much larger')
  }
  if (r.burstable && !shape.burstable) {
    confidence = 'low'
    caveats.push('Burstable CPU (credits) where today runs on a dedicated vCPU')
  }
  if (SHARED_CPU.includes(r.provider) && !shape.burstable) {
    confidence = 'low'
    caveats.push('Shared-CPU droplet where today runs on a dedicated vCPU')
  }
  if (r.freshness === 'stale') caveats.push('Price is from a stale copy')
  if (r.note) caveats.push(r.note)
  return {
    provider: r.provider,
    sku: r.sku,
    region: r.region,
    regionChanged,
    regionNote,
    vcpu: r.vcpu,
    memoryGb: r.memoryGb,
    unitMonthlyUsd: r.monthlyUsd,
    monthlyUsd: monthly,
    savingsMonthlyUsd: savings,
    savingsPercent: line.monthlyUsd > 0 ? Math.round((savings / line.monthlyUsd) * 1000) / 10 : 0,
    confidence,
    reasons,
    caveats,
    source: r.source,
    freshness: r.freshness,
  }
}

const RANK: Record<Confidence, number> = { high: 2, medium: 1, low: 0 }
export const lowest = (xs: Confidence[]): Confidence => xs.reduce<Confidence>((acc, c) => (RANK[c] < RANK[acc] ? c : acc), 'high')

/** Per-provider totals over the compute lines that provider could match. */
export function summarizeProviders(lines: EstimateLine[], alts: LineAlternatives[]): ProviderSummary[] {
  const compute = lines.filter((l) => l.category === 'compute' || (l.category === 'kubernetes' && l.vcpu != null))
  const currentProviders = new Set(compute.map((l) => l.provider))
  const out: ProviderSummary[] = []
  for (const provider of CLOUD_PROVIDERS) {
    let total = 0
    let compared = 0
    let matched = 0
    let regionChanged = false
    const confidences: Confidence[] = []
    for (const line of compute) {
      if (line.provider === provider) {
        total += line.monthlyUsd
        compared += line.monthlyUsd
        matched++
        confidences.push(line.confidence)
        continue
      }
      const alt = alts
        .find((a) => a.address === line.address && a.component === line.component)
        ?.candidates.find((c) => c.provider === provider)
      if (!alt) continue
      total += alt.monthlyUsd
      compared += line.monthlyUsd
      matched++
      regionChanged ||= alt.regionChanged
      confidences.push(alt.confidence)
    }
    if (!matched && !currentProviders.has(provider)) continue
    out.push({
      provider,
      computeMonthlyUsd: round2(total),
      comparedCurrentUsd: round2(compared),
      matchedLines: matched,
      unmatchedLines: compute.length - matched,
      regionChanged,
      confidence: lowest(confidences),
    })
  }
  return out.sort((a, b) => a.computeMonthlyUsd - b.computeMonthlyUsd)
}
