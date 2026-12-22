import { quantile, type RunLike } from './analysis.js'

/**
 * docs/BUILDKIT.md B5 / §6 rule 5 — image builds across a window: how long
 * they queued and built, how much of each build the cache answered, and which
 * builder did it. Read from `imageBuild` on each `docker-build` step, which the
 * runner writes; a step from before B5 has none and is not counted (never
 * counted as zero). These are the numbers that decide when `classic` retires.
 */

export interface ImageBuildLike {
  builder: 'classic' | 'buildkit'
  name: string | null
  queueMs: number
  buildMs: number
  steps: number
  cached: number
  spilled: boolean
  fallback: string | null
}

export interface ImageBuildGroup {
  /** `classic` / `buildkit`, or a builder's name */
  key: string
  builds: number
  failed: number
  /** successful builds only: a failed build stops early and would flatter the numbers */
  buildP50Ms: number | null
  buildP95Ms: number | null
  queueP50Ms: number | null
  queueP95Ms: number | null
  /** cached RUN/COPY/ADD over all of them; null when no build reported any */
  cacheHitRatio: number | null
  spilled: number
}

export interface ImageBuildReport {
  builds: number
  byBuilder: ImageBuildGroup[]
  /** BuildKit builds per pool member */
  byName: ImageBuildGroup[]
  /** why classic built when BuildKit was asked for, most common first */
  fallbacks: Array<{ reason: string; count: number }>
}

interface Row extends ImageBuildLike {
  ok: boolean
}

function group(key: string, rows: Row[]): ImageBuildGroup {
  const ok = rows.filter((r) => r.ok)
  const steps = rows.reduce((a, r) => a + r.steps, 0)
  const cached = rows.reduce((a, r) => a + r.cached, 0)
  return {
    key,
    builds: rows.length,
    failed: rows.length - ok.length,
    buildP50Ms: quantile(ok.map((r) => r.buildMs), 0.5),
    buildP95Ms: quantile(ok.map((r) => r.buildMs), 0.95),
    queueP50Ms: quantile(rows.map((r) => r.queueMs), 0.5),
    queueP95Ms: quantile(rows.map((r) => r.queueMs), 0.95),
    cacheHitRatio: steps > 0 ? cached / steps : null,
    spilled: rows.filter((r) => r.spilled).length,
  }
}

const isStats = (v: unknown): v is ImageBuildLike => {
  const o = v as Partial<ImageBuildLike> | null
  return !!o && (o.builder === 'classic' || o.builder === 'buildkit') && typeof o.buildMs === 'number' && typeof o.queueMs === 'number'
}

/** Pure. */
export function imageBuildReport(runs: RunLike[]): ImageBuildReport {
  const rows: Row[] = []
  for (const run of runs) {
    for (const job of Array.isArray(run.jobs) ? run.jobs : []) {
      for (const step of job.steps ?? []) {
        const stats = (step as { imageBuild?: unknown }).imageBuild
        if (!isStats(stats)) continue
        rows.push({ ...stats, steps: stats.steps ?? 0, cached: stats.cached ?? 0, ok: step.status === 'success' })
      }
    }
  }
  const byKey = (pick: (r: Row) => string | null) => {
    const map = new Map<string, Row[]>()
    for (const r of rows) {
      const k = pick(r)
      if (k === null) continue
      map.set(k, [...(map.get(k) ?? []), r])
    }
    return [...map.entries()].map(([k, list]) => group(k, list)).sort((a, b) => b.builds - a.builds)
  }
  const reasons = new Map<string, number>()
  for (const r of rows) if (r.fallback) reasons.set(r.fallback, (reasons.get(r.fallback) ?? 0) + 1)
  return {
    builds: rows.length,
    byBuilder: byKey((r) => r.builder),
    byName: byKey((r) => (r.builder === 'buildkit' ? (r.name ?? 'buildkit') : null)),
    fallbacks: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
  }
}
