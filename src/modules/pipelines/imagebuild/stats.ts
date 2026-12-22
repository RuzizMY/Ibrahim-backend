import type { ImageBuildNote, ImageBuilderName } from './types.js'

/**
 * docs/BUILDKIT.md B5 / §6 rule 5 — what one `docker-build` cost, recorded on
 * the step in `pipeline_runs.jobs` (the way `scan` and `tests` are), so CI
 * insights reads it from the rows it already reads and the numbers cannot drift
 * from the runs they describe.
 */
export interface ImageBuildStats {
  builder: ImageBuilderName
  /** which buildkitd; null for classic */
  name: string | null
  queueMs: number
  /** the step's time less the queue — what building took */
  buildMs: number
  /** RUN / COPY / ADD instructions executed or reused */
  steps: number
  cached: number
  spilled: boolean
  /** why classic built when BuildKit was asked for */
  fallback: string | null
}

/**
 * Counts cache hits off the build log, for both builders, over the same
 * instructions: RUN, COPY and ADD. FROM is always "reused" and metadata
 * instructions (ENV, CMD, EXPOSE) are not build steps on BuildKit, so counting
 * either would make the two builders' ratios mean different things.
 *
 *   BuildKit (plain progress):  `#7 [stage-0 3/5] RUN npm ci`  …  `#7 CACHED`
 *   classic:                    `Step 3/5 : RUN npm ci`  then  `---> Using cache`
 */
export class CacheCounter {
  private readonly vertices = new Set<string>()
  private readonly cachedVertices = new Set<string>()
  private classicSteps = 0
  private classicCached = 0
  private classicCurrentCounts = false
  private classicCurrentCached = false

  push(line: string): void {
    const text = line.trim()
    const header = /^#(\d+) \[(?!internal\]|auth\])[^\]]*\b\d+\/\d+\] (RUN|COPY|ADD)\b/.exec(text)
    if (header) {
      this.vertices.add(header[1]!)
      return
    }
    const cached = /^#(\d+) CACHED$/.exec(text)
    if (cached) {
      if (this.vertices.has(cached[1]!)) this.cachedVertices.add(cached[1]!)
      return
    }
    const step = /^Step \d+\/\d+ : (\w+)/.exec(text)
    if (step) {
      this.classicCurrentCounts = ['RUN', 'COPY', 'ADD'].includes(step[1]!.toUpperCase())
      this.classicCurrentCached = false
      if (this.classicCurrentCounts) this.classicSteps++
      return
    }
    if (/^---> Using cache$/.test(text) && this.classicCurrentCounts && !this.classicCurrentCached) {
      this.classicCurrentCached = true
      this.classicCached++
    }
  }

  /** a multi-platform build runs each step once per platform; each counts */
  result(): { steps: number; cached: number } {
    return {
      steps: this.vertices.size + this.classicSteps,
      cached: this.cachedVertices.size + this.classicCached,
    }
  }
}

/** The step's record from what the driver noted, its own clock and the log. Pure. */
export function imageBuildStats(note: Partial<ImageBuildNote>, elapsedMs: number, counts: { steps: number; cached: number }): ImageBuildStats {
  const queueMs = Math.max(0, Math.round(note.queueMs ?? 0))
  return {
    builder: note.builder ?? 'classic',
    name: note.name ?? null,
    queueMs,
    buildMs: Math.max(0, Math.round(elapsedMs) - queueMs),
    steps: counts.steps,
    cached: counts.cached,
    spilled: note.spilled ?? false,
    fallback: note.fallback ?? null,
  }
}
