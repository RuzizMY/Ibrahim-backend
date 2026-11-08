import { errors } from '../../lib/errors.js'
import type { JobMatrix, PipelineDef, PipelineJob } from './schemas.js'

/**
 * docs/CI_GAPS.md G5 (matrix) + G6 (parallelism) — one job written, N run.
 *
 * The stored definition keeps `matrix` / `parallelism` as written; this turns it
 * into ordinary jobs when a run starts (and when `validateDag` checks it), so the
 * runner, the run row, `/ci` job health and test reports only ever see jobs.
 *
 *   test + matrix {node: [18, 20]}   →  test-18 "test (18)", test-20 "test (20)"
 *   test + parallelism 3             →  test-1 "test (1/3)" … test-3 "test (3/3)"
 *
 * A job that `needs: test` waits for every copy.
 */

/**
 * Steps that act on the world rather than on the checkout. Run once per cell or
 * per node, each would act N times: N deploys, N images under one tag, N bursts
 * of load. A fanned-out job may not carry them — "one deploy per matrix cell" is
 * never what somebody meant.
 */
export const FAN_OUT_REFUSED_STEPS: ReadonlySet<string> = new Set([
  'deploy',
  'docker-push',
  'publish-static',
  'load-test',
  'security-gate',
])

/** Copies of one job — the cap keeps a 4-axis matrix from becoming a fork bomb. */
export const MAX_COPIES_PER_JOB = 16
/** The run as a whole, after expansion. */
export const MAX_EXPANDED_JOBS = 64

export interface JobGroup {
  /** the job id as written */
  of: string
  /** this copy's matrix values, as strings */
  matrix?: Record<string, string>
  /** G6 — 0-based like CircleCI's CIRCLE_NODE_INDEX */
  node?: { index: number; total: number }
}

/** A job as the runner sees it: ordinary, plus where it came from when it is a copy. */
export type RunJob = PipelineJob & { group?: JobGroup }
export type RunDef = Omit<PipelineDef, 'jobs'> & { jobs: RunJob[] }

const MATRIX_REF = /\$\{\{\s*matrix\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g

/** Every combination left after `exclude`, in axis order (the first axis varies slowest). */
export function matrixCells(matrix: JobMatrix): Record<string, string>[] {
  const axes = Object.keys(matrix).filter((k) => k !== 'exclude')
  let cells: Record<string, string>[] = [{}]
  for (const axis of axes) {
    const next: Record<string, string>[] = []
    for (const cell of cells) for (const value of matrix[axis]!) next.push({ ...cell, [axis]: String(value) })
    cells = next
  }
  const excludes = (matrix.exclude ?? []) as Record<string, unknown>[]
  return cells.filter((cell) => !excludes.some((ex) => Object.entries(ex).every(([k, v]) => cell[k] === String(v))))
}

/** `${{ matrix.node }}` → the cell's value. Anything else in `${{ }}` is left exactly as written. */
export function substituteMatrix(text: string, values: Record<string, string>): string {
  return text.replace(MATRIX_REF, (whole, key: string) => values[key] ?? whole)
}

function substituteDeep<T>(value: T, values: Record<string, string>): T {
  if (typeof value === 'string') return substituteMatrix(value, values) as T
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, values)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, values)])) as T
  }
  return value
}

/** Every `matrix.<key>` a job refers to, anywhere a value is written. */
function matrixRefs(job: PipelineJob): Set<string> {
  const out = new Set<string>()
  const { matrix: _m, ...rest } = job
  const walk = (v: unknown): void => {
    if (typeof v === 'string') for (const m of v.matchAll(MATRIX_REF)) out.add(m[1]!)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(rest)
  return out
}

const safeIdPart = (v: string): string => v.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x'

/** Refusals that hold for the job as written, before any copy exists. */
function checkFanOut(job: PipelineJob): void {
  const refs = matrixRefs(job)
  const axes = job.matrix ? Object.keys(job.matrix).filter((k) => k !== 'exclude') : []
  for (const ref of refs) {
    if (!axes.includes(ref)) {
      throw errors.badRequest(
        'unknown_matrix_key',
        job.matrix
          ? `Job "${job.id}" refers to matrix.${ref}, which its matrix does not define`
          : `Job "${job.id}" refers to matrix.${ref} but has no matrix`,
      )
    }
  }
  const fanned = Boolean(job.matrix) || (job.parallelism ?? 1) > 1
  if (!fanned) return
  const shipping = job.steps.find((s) => s.uses !== undefined && FAN_OUT_REFUSED_STEPS.has(s.uses))
  if (shipping) {
    throw errors.badRequest(
      'fanout_ships',
      `Job "${job.id}" runs more than once (${job.matrix ? 'matrix' : 'parallelism'}) and has a \`${shipping.uses}\` step — that would happen once per copy. Move it to a job that needs this one`,
    )
  }
  if (job.persist.length > 0) {
    throw errors.badRequest(
      'fanout_persist',
      `Job "${job.id}" runs more than once and persists files — every copy would write the same paths`,
    )
  }
}

/** One job → its copies (itself, unchanged, when it is not fanned out). */
function expandJob(job: PipelineJob): RunJob[] {
  checkFanOut(job)
  const cells = job.matrix ? matrixCells(job.matrix) : [null]
  if (cells.length === 0) throw errors.badRequest('empty_matrix', `Job "${job.id}"'s matrix excludes every combination`)
  const nodes = job.parallelism ?? 1
  if (cells.length * nodes > MAX_COPIES_PER_JOB) {
    throw errors.badRequest(
      'fanout_too_large',
      `Job "${job.id}" would run ${cells.length * nodes} copies — at most ${MAX_COPIES_PER_JOB} per job`,
    )
  }
  if (cells.length === 1 && cells[0] === null && nodes === 1) return [job]

  const label = job.name ?? job.id
  const out: RunJob[] = []
  for (const cell of cells) {
    const base = cell ? substituteDeep({ ...job, matrix: undefined }, cell) : { ...job }
    const cellSuffix = cell ? Object.values(cell).map(safeIdPart).join('-') : ''
    const cellLabel = cell ? Object.values(cell).join(', ') : ''
    for (let index = 0; index < nodes; index++) {
      const parts = [cellSuffix, nodes > 1 ? String(index + 1) : ''].filter(Boolean)
      const bits = [cellLabel, nodes > 1 ? `${index + 1}/${nodes}` : ''].filter(Boolean)
      const copy: RunJob = {
        ...base,
        matrix: undefined,
        parallelism: undefined,
        id: `${job.id}-${parts.join('-')}`.slice(0, 64),
        name: `${label} (${bits.join(', ')})`,
        group: {
          of: job.id,
          ...(cell ? { matrix: cell } : {}),
          ...(nodes > 1 ? { node: { index, total: nodes } } : {}),
        },
      }
      delete copy.matrix
      delete copy.parallelism
      out.push(copy)
    }
  }
  // values that sanitize alike (`1.0` / `1_0`) or a truncation would collide —
  // a duplicate id would make one copy invisible, so number them instead
  const seen = new Set<string>()
  for (const [i, copy] of out.entries()) {
    if (seen.has(copy.id)) copy.id = `${job.id}-${i + 1}`.slice(0, 64)
    seen.add(copy.id)
  }
  return out
}

/**
 * The definition with every matrix and parallelism expanded, `needs` rewritten
 * to the copies. Throws AppError on a refusal. A definition with neither comes
 * back with the same jobs.
 */
export function expandJobs(def: PipelineDef): RunDef {
  const copies = new Map<string, RunJob[]>()
  for (const job of def.jobs) copies.set(job.id, expandJob(job))
  const jobs: RunJob[] = []
  for (const job of def.jobs) {
    for (const copy of copies.get(job.id)!) {
      jobs.push({ ...copy, needs: copy.needs.flatMap((need) => copies.get(need)?.map((c) => c.id) ?? [need]) })
    }
  }
  if (jobs.length > MAX_EXPANDED_JOBS) {
    throw errors.badRequest('fanout_too_large', `This pipeline expands to ${jobs.length} jobs — at most ${MAX_EXPANDED_JOBS}`)
  }
  return { ...def, jobs }
}

/** `IBRAHIM_MATRIX_NODE=20`, `IBRAHIM_NODE_INDEX=1` … for a copy's container. */
export function groupEnv(group: JobGroup | undefined): string[] {
  if (!group) return []
  const env = Object.entries(group.matrix ?? {}).map(([k, v]) => `IBRAHIM_MATRIX_${k.toUpperCase()}=${v}`)
  if (group.node) env.push(`IBRAHIM_NODE_INDEX=${group.node.index}`, `IBRAHIM_NODE_TOTAL=${group.node.total}`)
  return env
}
