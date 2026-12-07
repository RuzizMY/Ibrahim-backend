import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { rumStoreAvailable, rumVersionSplit, rumVersionsIn, type RumHealth } from '../../telemetry-store/index.js'
import type { CanaryRumConfig } from '../deployments/schemas.js'
import { versionMatches } from './correlate.js'

/**
 * docs/ANALYTICS.md R5 — real users as a canary signal (§7.12).
 *
 * The traces-based analysis (`deployments/canary.ts`) asks "did the SERVER get worse". This
 * asks "did the release get worse for the people using it" — a JavaScript error on checkout,
 * an INP regression from a heavier bundle — which no server span can see.
 *
 * The canary population is the sessions whose `app.version` matches this deployment by the
 * R3 rule (equal strings, or sha prefixes ≥ 7); the baseline is every OTHER version live in
 * the same hold window. Concurrent, not before/after: a quiet hour or a CDN wobble hits both.
 *
 * It can only fail a step. Inconclusive (no matching version, too few sessions, the store
 * down) is reported and never holds a rollout: at a 5% weight a quiet site may see no browser
 * in a hold at all, and letting that block every deploy would get the signal switched off.
 */

export type RumCanaryOutcome = 'pass' | 'fail' | 'inconclusive'

export interface RumCanaryVerdict {
  outcome: RumCanaryOutcome
  reason: string
  /** the versions counted as the canary */
  versions: string[]
  canary: RumHealth | null
  stable: RumHealth | null
  checks: Array<{ name: string; value: number | null; limit: number | null; ok: boolean }>
}

const round = (n: number): number => Math.round(n * 100) / 100
const rate = (h: RumHealth): number => (h.sessions > 0 ? (h.sessionsWithError / h.sessions) * 100 : 0)

/** Pure: everything that decides the real-user half of a canary step. */
export function judgeRumCanary(
  canary: RumHealth,
  stable: RumHealth | null,
  cfg: CanaryRumConfig,
  versions: string[] = [],
): RumCanaryVerdict {
  const checks: RumCanaryVerdict['checks'] = []
  const base = { versions, canary, stable, checks }
  if (canary.sessions < cfg.minSessions) {
    return {
      ...base,
      outcome: 'inconclusive',
      reason:
        canary.sessions === 0
          ? 'no real-user sessions ran this release in the hold window'
          : `only ${canary.sessions} real-user session(s) ran this release, ${cfg.minSessions} needed to judge`,
    }
  }
  const fail = (reason: string): RumCanaryVerdict => ({ ...base, outcome: 'fail', reason })

  const errRate = rate(canary)
  if (cfg.maxErrorRatePct !== null) {
    const ok = errRate <= cfg.maxErrorRatePct
    checks.push({ name: 'real-user error rate', value: round(errRate), limit: cfg.maxErrorRatePct, ok })
    if (!ok) return fail(`${round(errRate)}% of real-user sessions on this release saw an error, over the ${cfg.maxErrorRatePct}% limit`)
  }
  const inp = canary.vitals.INP?.p75 ?? null
  if (cfg.maxInpP75Ms !== null && inp !== null) {
    const ok = inp <= cfg.maxInpP75Ms
    checks.push({ name: 'INP p75', value: round(inp), limit: cfg.maxInpP75Ms, ok })
    if (!ok) return fail(`INP p75 ${round(inp)}ms on this release is over the ${cfg.maxInpP75Ms}ms limit`)
  }
  const lcp = canary.vitals.LCP?.p75 ?? null
  if (cfg.maxLcpP75Ms !== null && lcp !== null) {
    const ok = lcp <= cfg.maxLcpP75Ms
    checks.push({ name: 'LCP p75', value: round(lcp), limit: cfg.maxLcpP75Ms, ok })
    if (!ok) return fail(`LCP p75 ${round(lcp)}ms on this release is over the ${cfg.maxLcpP75Ms}ms limit`)
  }

  // comparisons need a stable side big enough to mean something — the same bar as the canary
  if (stable && stable.sessions >= cfg.minSessions) {
    if (cfg.maxErrorRateIncreasePct !== null) {
      const increase = errRate - rate(stable)
      const ok = increase <= cfg.maxErrorRateIncreasePct
      checks.push({ name: 'real-user error rate increase', value: round(increase), limit: cfg.maxErrorRateIncreasePct, ok })
      if (!ok) {
        return fail(
          `real-user error rate ${round(errRate)}% is ${round(increase)} points over the other versions' ${round(rate(stable))}%, past the ${cfg.maxErrorRateIncreasePct}-point limit`,
        )
      }
    }
    const stableInp = stable.vitals.INP?.p75 ?? null
    if (cfg.maxInpIncreasePct !== null && inp !== null && stableInp) {
      const increase = ((inp - stableInp) / stableInp) * 100
      const ok = increase <= cfg.maxInpIncreasePct
      checks.push({ name: 'INP p75 increase', value: round(increase), limit: cfg.maxInpIncreasePct, ok })
      if (!ok) {
        return fail(`INP p75 ${round(inp)}ms is ${round(increase)}% over the other versions' ${round(stableInp)}ms, past the ${cfg.maxInpIncreasePct}% limit`)
      }
    }
  }

  return {
    ...base,
    outcome: 'pass',
    reason: `${canary.sessions} real-user sessions, ${round(errRate)}% with an error${inp !== null ? `, INP p75 ${round(inp)}ms` : ''}`,
  }
}

const inconclusive = (reason: string): RumCanaryVerdict => ({
  outcome: 'inconclusive',
  reason,
  versions: [],
  canary: null,
  stable: null,
  checks: [],
})

/**
 * Read and judge one hold window. Never throws: a store that cannot answer is an
 * inconclusive verdict that says so, and inconclusive never blocks a step.
 */
export async function analyzeRumCanary(input: {
  workspaceId: string
  serviceId: string
  deployment: { version: string; commitSha: string }
  cfg: CanaryRumConfig
  from: Date
  to: Date
}): Promise<RumCanaryVerdict> {
  try {
    if (!rumStoreAvailable()) return inconclusive('real-user monitoring needs the platform Elasticsearch')
    const [app] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.serviceId, input.serviceId))
      .limit(1)
    if (!app) return inconclusive('this service belongs to no application, so no real-user data is attributed to it')
    const scope = {
      workspaceId: input.workspaceId,
      appId: app.id,
      fromMs: input.from.getTime(),
      toMs: input.to.getTime(),
      ...(input.cfg.env ? { env: input.cfg.env } : {}),
    }
    const seen = await rumVersionsIn(scope)
    const versions = seen.map((v) => v.version).filter((v) => versionMatches(v, input.deployment))
    if (!versions.length) {
      return inconclusive(
        seen.length
          ? `real users ran ${seen.length} version(s) in the hold window, none of them ${input.deployment.version} — is the snippet's data-version stamped with the release?`
          : 'no real-user sessions in the hold window',
      )
    }
    const split = await rumVersionSplit(scope, versions, ['INP', 'LCP'])
    if (split.partial) return inconclusive('the real-user read timed out or was partial')
    return judgeRumCanary(split.canary, split.stable, input.cfg, versions)
  } catch (err) {
    return inconclusive(`real-user read failed: ${(err as Error).message}`)
  }
}
