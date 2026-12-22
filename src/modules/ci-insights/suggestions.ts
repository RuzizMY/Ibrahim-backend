import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { projects } from '../../db/schema/pipelines.js'
import { stableStringify } from '../../lib/cache.js'
import { errors } from '../../lib/errors.js'
import { definitionHash, pipelineToYaml, readPipelineSource } from '../applications/pipeline-source.js'
import { lineDiff, type DiffLine } from '../pipelines/library.js'
import { normalizePipelineDef, SHIPPING_STEPS, type PipelineDef, type PipelineSource, type PipelineStep } from '../pipelines/schemas.js'
import { driverForProject, type CommitRef, type ProjectRow } from '../pipelines/service.js'
import { flattenExecutions, quantile, type RunLike } from './analysis.js'
import { applications } from '../../db/schema/applications.js'
import { IMAGE_STEP_NAME } from '../applications/templates.js'
import { slimmable } from '../applications/slim-image.js'
import { loadRuns } from './service.js'

/**
 * docs/CI_GAPS.md B5 — a pipeline that proposes its own fixes.
 *
 * Every suggestion is DERIVED from what the last 30 days of builds recorded —
 * the same rows `/ci` reads — and every one carries the evidence sentence that
 * produced it. A model can surface them (the assistant's `getPipelineSuggestions`
 * and the approval-gated `proposePipelineChange`), but a model never writes the
 * change: what is applied is a typed patch computed here, and
 * `enforceChangeInvariants` decides whether the patched definition may be stored —
 * the PLAN_11 R5 rule, "the validator decides, not the prompt", applied to an
 * EDIT rather than a generation. It refuses anything that would touch a step that
 * ships, a gating scan, a job's set of steps, or a trigger other than the push
 * path filter.
 *
 * Kinds, and the evidence each needs:
 *
 *  - `retry_flaky_step` — the same step failed on a commit that then passed, at
 *    least twice: add `retry: { attempts: 2 }` to that step (never to one that ships).
 *  - `ignore_docs_pushes` — builds whose recorded changed files were all
 *    documentation, at least 3 and 10% of the recorded builds: add `pathsIgnore`.
 *  - `step_timeout` — a step with no timeout ran more than 10× its usual time
 *    (and over 10 minutes): give it three times its p95.
 *  - `split_tests` — ADVISORY ONLY: a reporting test job whose median is over 8
 *    minutes. Splitting needs the test command to read `$IBRAHIM_TEST_FILES`,
 *    which only a person can write, so there is no patch to apply.
 *  - `next_standalone` — ADVISORY ONLY: a Next.js app packaged from the
 *    generated image (`COPY . .` of the whole checkout) whose image step takes
 *    over 90 s at the median, and Try standalone not already on. The app's
 *    settings turn the trial on (`config.tryStandalone`, slim-image.ts); the
 *    permanent fix is `output: 'standalone'` in next.config, which is the user's.
 */

const HISTORY_DAYS = 30
const DAY = 86_400_000
const FLAKY_MIN = 2
const DOCS_MIN = 3
const HANG_FACTOR = 10
const HANG_MIN_MS = 10 * 60_000
const SPLIT_MIN_MS = 8 * 60_000
const PACKAGE_MIN_MS = 90_000
const STANDALONE_MIN_RUNS = 3
const DOC_FILE = /(\.(md|mdx|txt|rst|adoc)$)|(^|\/)docs?\/|(^|\/)(LICENSE|CHANGELOG|AUTHORS|CODEOWNERS)(\.[a-z]+)?$/i
const DOCS_PATTERNS = ['**/*.md', 'docs/**']
const RETRYABLE_USES = new Set(['checkout', 'install', 'test', 'build'])
/** the steps a patch may never touch, beyond SHIPPING_STEPS */
const UNTOUCHABLE = new Set(['publish-static', 'load-test', 'security-gate', 'scan'])

export type SuggestionPatch =
  | { op: 'step_retry'; jobId: string; stepIndex: number; attempts: number; backoffSeconds: number }
  | { op: 'step_timeout'; jobId: string; stepIndex: number; timeoutSeconds: number }
  | { op: 'push_paths_ignore'; patterns: string[] }

export type SuggestionKind = 'retry_flaky_step' | 'ignore_docs_pushes' | 'step_timeout' | 'split_tests' | 'next_standalone'

/** What the application wrapping this pipeline says about itself — absent for a bare pipeline. */
export interface SuggestContext {
  framework?: string | null
  nextStandalone?: boolean | null
  /** Try standalone is already on — nothing left to suggest */
  tryStandalone?: boolean | null
}

export interface PipelineSuggestion {
  id: string
  kind: SuggestionKind
  title: string
  /** the evidence, one sentence */
  why: string
  /** what it is worth, in runner minutes over the window, when that can be counted */
  savesMinutes: number | null
  patch: SuggestionPatch | null
  /** a YAML diff of the change, context lines included; null for an advisory */
  diff: DiffLine[] | null
}

export interface SuggestionReport {
  projectId: string
  /** the stored definition's version: an apply names it so a stale proposal is refused */
  hash: string | null
  /** can a patch be applied here, or does the pipeline live in the repository */
  applicable: boolean
  reason: string | null
  windowDays: number
  runsRead: number
  items: PipelineSuggestion[]
}

// ---- pure ---------------------------------------------------------------------------------

const ms = (iso?: string) => (iso ? Date.parse(iso) : NaN)
const minutesOf = (n: number) => Math.round(n / 60_000)

/** a job whose steps came from the library cannot be patched by index — the run saw the expansion */
const patchableJob = (job: PipelineDef['jobs'][number]) => !job.uses && !job.steps.some((s) => s.uses?.startsWith('ws/'))

const retryable = (step: PipelineStep) =>
  (step.retry?.attempts ?? 1) <= 1 && (!step.uses || RETRYABLE_USES.has(step.uses) || step.uses.startsWith('setup-'))

/** the stored job a run's job state belongs to — a matrix or parallel copy names its parent in `group.of` */
const defJobOf = (stateJob: { id: string; group?: { of?: string } }) => stateJob.group?.of ?? stateJob.id

type StateJob = RunLike['jobs'][number] & { group?: { of?: string } }

export function suggest(def: PipelineDef, runs: RunLike[], ctx: SuggestContext = {}): PipelineSuggestion[] {
  const out: PipelineSuggestion[] = []
  const execs = flattenExecutions(runs)
  const runMinutes = new Map<string, number>()
  for (const e of execs) runMinutes.set(e.runId, (runMinutes.get(e.runId) ?? 0) + e.durationMs)
  const medianRunMs = quantile([...runMinutes.values()], 0.5) ?? 0
  const flakyExec = new Set(execs.filter((e) => e.flaky === 'failed_then_passed').map((e) => `${e.runId}\u0000${e.jobId}`))

  // ---- 1. a step that fails and then passes on the same commit
  const flakySteps = new Map<string, { jobId: string; stepIndex: number; count: number; rerunMs: number }>()
  for (const run of runs) {
    for (const job of (Array.isArray(run.jobs) ? run.jobs : []) as StateJob[]) {
      if (!flakyExec.has(`${run.id}\u0000${job.id}`)) continue
      const idx = (job.steps ?? []).findIndex((s) => s.status === 'error')
      if (idx < 0) continue
      const jobId = defJobOf(job)
      const key = `${jobId}:${idx}`
      const cur = flakySteps.get(key) ?? { jobId, stepIndex: idx, count: 0, rerunMs: 0 }
      cur.count++
      cur.rerunMs += runMinutes.get(run.id) ?? medianRunMs
      flakySteps.set(key, cur)
    }
  }
  for (const f of flakySteps.values()) {
    if (f.count < FLAKY_MIN) continue
    const job = def.jobs.find((j) => j.id === f.jobId)
    const step = job?.steps[f.stepIndex]
    if (!job || !step || !patchableJob(job) || !retryable(step)) continue
    const name = step.name ?? step.uses ?? `step ${f.stepIndex + 1}`
    out.push({
      id: `retry_flaky_step:${f.jobId}:${f.stepIndex}`,
      kind: 'retry_flaky_step',
      title: `Retry "${name}" in ${job.name ?? job.id} once before failing the build`,
      why: `"${name}" failed and then passed on the same commit ${f.count} times in ${HISTORY_DAYS} days — something other than the code decided, and each time the whole build was run again.`,
      savesMinutes: minutesOf(f.rerunMs),
      patch: { op: 'step_retry', jobId: f.jobId, stepIndex: f.stepIndex, attempts: 2, backoffSeconds: 10 },
      diff: null,
    })
  }

  // ---- 2. pushes that only changed documentation
  const push = def.triggers.push as { paths?: string[]; pathsIgnore?: string[] } | undefined
  if (push && !push.paths?.length && !push.pathsIgnore?.length) {
    const recorded = runs.filter((r) => r.trigger === 'push' && Array.isArray((r.commit as CommitRef | null)?.changedFiles))
    const docsOnly = recorded.filter((r) => {
      const files = (r.commit as CommitRef).changedFiles!
      return files.length > 0 && files.every((f) => DOC_FILE.test(f))
    })
    if (docsOnly.length >= DOCS_MIN && docsOnly.length >= recorded.length * 0.1) {
      const saved = docsOnly.reduce((n, r) => n + (runMinutes.get(r.id) ?? 0), 0)
      out.push({
        id: 'ignore_docs_pushes',
        kind: 'ignore_docs_pushes',
        title: 'Skip builds for pushes that only change documentation',
        why: `${docsOnly.length} of the ${recorded.length} pushes with a recorded file list changed only documentation, and each ran the whole pipeline.`,
        savesMinutes: minutesOf(saved),
        patch: { op: 'push_paths_ignore', patterns: DOCS_PATTERNS },
        diff: null,
      })
    }
  }

  // ---- 3. a step with no timeout that hung
  const durations = new Map<string, { ok: number[]; hung: number }>()
  for (const run of runs) {
    for (const job of (Array.isArray(run.jobs) ? run.jobs : []) as StateJob[]) {
      ;(job.steps ?? []).forEach((s, i) => {
        const d = ms(s.finishedAt) - ms(s.startedAt)
        if (!Number.isFinite(d)) return
        const key = `${defJobOf(job)}:${i}`
        const cur = durations.get(key) ?? { ok: [], hung: 0 }
        if (s.status === 'success') cur.ok.push(d)
        durations.set(key, cur)
      })
    }
  }
  for (const run of runs) {
    for (const job of (Array.isArray(run.jobs) ? run.jobs : []) as StateJob[]) {
      ;(job.steps ?? []).forEach((s, i) => {
        if (s.status === 'success') return
        const d = ms(s.finishedAt) - ms(s.startedAt)
        const cur = durations.get(`${defJobOf(job)}:${i}`)
        const median = cur ? quantile(cur.ok, 0.5) : null
        if (cur && median !== null && cur.ok.length >= 5 && d > HANG_MIN_MS && d > median * HANG_FACTOR) cur.hung++
      })
    }
  }
  for (const [key, d] of durations) {
    if (d.hung === 0) continue
    const [jobId, idx] = [key.slice(0, key.lastIndexOf(':')), Number(key.slice(key.lastIndexOf(':') + 1))]
    const job = def.jobs.find((j) => j.id === jobId)
    const step = job?.steps[idx]
    if (!job || !step || !patchableJob(job) || step.timeoutSeconds !== undefined) continue
    if (step.uses && (SHIPPING_STEPS.has(step.uses) || UNTOUCHABLE.has(step.uses))) continue
    const p95 = quantile(d.ok, 0.95) ?? 0
    const timeoutSeconds = Math.max(300, Math.ceil((p95 * 3) / 60_000) * 60)
    const name = step.name ?? step.uses ?? `step ${idx + 1}`
    out.push({
      id: `step_timeout:${jobId}:${idx}`,
      kind: 'step_timeout',
      title: `Stop "${name}" after ${Math.round(timeoutSeconds / 60)} minutes`,
      why: `"${name}" usually finishes in ${Math.max(1, Math.round((quantile(d.ok, 0.5) ?? 0) / 60_000))} min (p95 ${Math.max(1, Math.round(p95 / 60_000))} min), but ran over ${HANG_FACTOR}× that ${d.hung} time${d.hung === 1 ? '' : 's'} before failing — a hang holds a runner until the job timeout.`,
      savesMinutes: null,
      patch: { op: 'step_timeout', jobId, stepIndex: idx, timeoutSeconds },
      diff: null,
    })
  }

  // ---- 4. a slow test job that could split (advisory)
  for (const job of def.jobs) {
    if ((job.parallelism ?? 1) > 1 || !job.steps.some((s) => s.uses === 'test-report') || job.steps.some((s) => s.uses === 'test-split')) continue
    const own = execs.filter((e) => e.jobId === job.id && e.status === 'success')
    const median = quantile(own.map((e) => e.durationMs), 0.5)
    if (own.length < 5 || median === null || median < SPLIT_MIN_MS) continue
    const nodes = Math.min(4, Math.ceil(median / (4 * 60_000)))
    out.push({
      id: `split_tests:${job.id}`,
      kind: 'split_tests',
      title: `Split ${job.name ?? job.id} across ${nodes} machines`,
      why: `${job.name ?? job.id} takes ${Math.round(median / 60_000)} min at the median over ${own.length} green builds and publishes test reports, so its per-file timings are already recorded. Add \`parallelism: ${nodes}\`, a \`test-split\` step, and run your test command on \`$(cat $IBRAHIM_TEST_FILES)\` — that last edit is yours to make, so this one is not applied for you.`,
      savesMinutes: null,
      patch: null,
      diff: null,
    })
  }

  // ---- 5. a Next.js image built from the whole checkout (advisory)
  if (ctx.framework === 'nextjs' && ctx.nextStandalone !== true && ctx.tryStandalone !== true) {
    for (const job of def.jobs) {
      const image = job.steps.find((s) => s.name === IMAGE_STEP_NAME && typeof s.run === 'string')
      const dockerfile = image ? /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(image.run as string)?.[1] : null
      if (!dockerfile || !slimmable(dockerfile)) continue
      const pack = job.steps.find((s) => s.uses === 'docker-build')
      const packName = pack?.name ?? 'docker-build'
      const took: number[] = []
      for (const run of runs) {
        if (run.status !== 'ready') continue
        for (const j of (Array.isArray(run.jobs) ? run.jobs : []) as StateJob[]) {
          if (defJobOf(j) !== job.id) continue
          const st = (j.steps ?? []).find((x) => x.name === packName && x.status === 'success')
          const d = ms(st?.finishedAt) - ms(st?.startedAt)
          if (Number.isFinite(d) && d > 0) took.push(d)
        }
      }
      const median = quantile(took, 0.5)
      if (took.length < STANDALONE_MIN_RUNS || median === null || median < PACKAGE_MIN_MS) continue
      out.push({
        id: `next_standalone:${job.id}`,
        kind: 'next_standalone',
        title: 'Try a standalone Next.js server for a much smaller image',
        why: `${packName} takes ${(median / 60_000).toFixed(1)} min at the median over ${took.length} green builds, because the image carries the whole checkout and its node_modules. Try standalone builds it as one folder holding only the files the server loads, and falls back to today's image if the build cannot make one. Check the pages that read files at runtime after the first deploy; once it works, add \`output: 'standalone'\` to next.config to make it permanent.`,
        savesMinutes: null,
        patch: null,
        diff: null,
      })
    }
  }

  return out.sort((a, b) => (b.savesMinutes ?? -1) - (a.savesMinutes ?? -1))
}

/** Apply a patch to a copy of the definition. Throws when the patch no longer fits it. */
export function applyPatch(def: PipelineDef, patch: SuggestionPatch): PipelineDef {
  const next = JSON.parse(JSON.stringify(def)) as PipelineDef
  if (patch.op === 'push_paths_ignore') {
    if (!next.triggers.push) throw errors.conflict('suggestion_stale', 'This pipeline no longer builds on push')
    ;(next.triggers.push as { pathsIgnore?: string[] }).pathsIgnore = patch.patterns
    return next
  }
  const step = next.jobs.find((j) => j.id === patch.jobId)?.steps[patch.stepIndex]
  if (!step) throw errors.conflict('suggestion_stale', `Job "${patch.jobId}" no longer has that step`)
  if (patch.op === 'step_retry') step.retry = { attempts: patch.attempts, backoffSeconds: patch.backoffSeconds }
  else step.timeoutSeconds = patch.timeoutSeconds
  return next
}

/** the fields a suggestion is allowed to move — everything else must be byte-identical */
const MOVABLE_STEP_KEYS = new Set(['retry', 'timeoutSeconds'])

/**
 * The validator. A patched definition may be stored only if it differs from the
 * stored one in the fields a suggestion is allowed to move, and the shipped
 * normalizer (zod + `validateDag`) still accepts it.
 */
export function enforceChangeInvariants(before: PipelineDef, after: PipelineDef): PipelineDef {
  const a = normalizePipelineDef(before)
  const b = normalizePipelineDef(after)
  const refuse = (why: string) => errors.badRequest('suggestion_refused', `This change was refused: ${why}`)
  const { push: pushA, ...restA } = a.triggers as Record<string, unknown>
  const { push: pushB, ...restB } = b.triggers as Record<string, unknown>
  if (stableStringify(restA) !== stableStringify(restB)) throw refuse('it changes a trigger other than push')
  const stripPush = (p: unknown) => {
    const { pathsIgnore: _ignored, ...rest } = (p ?? {}) as Record<string, unknown>
    return rest
  }
  if (stableStringify(stripPush(pushA)) !== stableStringify(stripPush(pushB))) throw refuse('it changes the push trigger beyond its ignored paths')
  if (a.jobs.length !== b.jobs.length) throw refuse('it adds or removes a job')
  a.jobs.forEach((ja, i) => {
    const jb = b.jobs[i]!
    const { steps: sa, ...jobA } = ja
    const { steps: sb, ...jobB } = jb
    if (stableStringify(jobA) !== stableStringify(jobB)) throw refuse(`it changes job "${ja.id}" itself`)
    if (sa.length !== sb.length) throw refuse(`it adds or removes a step in "${ja.id}"`)
    sa.forEach((stepA, k) => {
      const stepB = sb[k]!
      const fixed = (s: PipelineStep) => Object.fromEntries(Object.entries(s).filter(([key]) => !MOVABLE_STEP_KEYS.has(key)))
      if (stableStringify(fixed(stepA)) !== stableStringify(fixed(stepB))) throw refuse(`it changes what step ${k + 1} of "${ja.id}" runs`)
      const moved = stableStringify(stepA) !== stableStringify(stepB)
      if (moved && stepB.uses && (SHIPPING_STEPS.has(stepB.uses) || UNTOUCHABLE.has(stepB.uses))) {
        throw refuse(`step ${k + 1} of "${ja.id}" ships or gates (${stepB.uses}) and is never changed by a suggestion`)
      }
    })
  })
  return b
}

/** only the changed lines and three either side — what an approver reads */
function hunks(lines: DiffLine[], context = 3): DiffLine[] {
  const keep = new Set<number>()
  lines.forEach((l, i) => {
    if (l.op === ' ') return
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep.add(k)
  })
  const out: DiffLine[] = []
  let last = -1
  for (const i of [...keep].sort((x, y) => x - y)) {
    if (last >= 0 && i > last + 1) out.push({ op: ' ', text: '…' })
    out.push(lines[i]!)
    last = i
  }
  return out
}

export function withDiff(def: PipelineDef, s: PipelineSuggestion): PipelineSuggestion {
  if (!s.patch) return s
  try {
    const next = enforceChangeInvariants(def, applyPatch(def, s.patch))
    return { ...s, diff: hunks(lineDiff(pipelineToYaml(def), pipelineToYaml(next))) }
  } catch {
    // a suggestion the validator would refuse is not offered at all
    return { ...s, patch: null, diff: null }
  }
}

// ---- reads + the one write ------------------------------------------------------------------

async function definitionOf(project: ProjectRow): Promise<{ def: PipelineDef; stored: boolean } | null> {
  const source = project.pipelineSource as PipelineSource
  if (source.type === 'visual') return { def: normalizePipelineDef(source.definition), stored: true }
  try {
    const driver = await driverForProject(project)
    const text = await driver.fetchFile(project.repo, project.defaultBranch, source.path)
    if (text === null) return null
    return { def: readPipelineSource(text).definition, stored: false }
  } catch {
    return null
  }
}

export async function pipelineSuggestions(project: ProjectRow): Promise<SuggestionReport> {
  const now = Date.now()
  const window = await loadRuns({
    workspaceId: project.workspaceId,
    projectId: project.id,
    from: new Date(now - HISTORY_DAYS * DAY).toISOString(),
    to: new Date(now).toISOString(),
  })
  const base = { projectId: project.id, windowDays: HISTORY_DAYS, runsRead: window.runs.length }
  const found = await definitionOf(project)
  if (!found) return { ...base, hash: null, applicable: false, reason: 'The pipeline definition could not be read', items: [] }
  const app = await db
    .select({ detected: applications.detected, config: applications.config })
    .from(applications)
    .where(and(eq(applications.projectId, project.id), eq(applications.workspaceId, project.workspaceId)))
    .limit(1)
    .then((rows) => rows[0])
  const detected = app?.detected as { framework?: string | null; nextStandalone?: boolean | null } | undefined
  const ctx: SuggestContext = {
    framework: detected?.framework ?? null,
    nextStandalone: detected?.nextStandalone ?? null,
    tryStandalone: (app?.config as { tryStandalone?: boolean } | undefined)?.tryStandalone ?? null,
  }
  const items = suggest(found.def, window.runs, ctx).map((s) => withDiff(found.def, s))
  const source = project.pipelineSource as PipelineSource
  return {
    ...base,
    hash: found.stored ? definitionHash((source as { definition?: unknown }).definition) : null,
    applicable: found.stored,
    reason: found.stored
      ? null
      : `This pipeline lives in ${(source as { path?: string }).path ?? 'the repository'}, so a change has to be committed there — the diff shows what to edit.`,
    items,
  }
}

/**
 * Apply one suggestion: recomputed NOW (never replayed from a stored proposal),
 * pinned to the definition version it was offered against, validated, stored.
 * The text a person typed in the YAML pane is kept and — as after any canvas
 * edit — shown as set aside until it is saved again.
 */
export async function applySuggestion(
  project: ProjectRow,
  suggestionId: string,
  expectedHash: string,
): Promise<{ suggestion: PipelineSuggestion; hash: string; definition: PipelineDef }> {
  const source = project.pipelineSource as PipelineSource & { definition?: unknown }
  if (source.type !== 'visual') {
    throw errors.conflict('yaml_pipeline', 'This pipeline lives in the repository — commit the change there')
  }
  if (definitionHash(source.definition) !== expectedHash) {
    throw errors.conflict('pipeline_changed', 'The pipeline changed since this suggestion was made — look at it again')
  }
  const report = await pipelineSuggestions(project)
  const suggestion = report.items.find((s) => s.id === suggestionId)
  if (!suggestion) throw errors.conflict('suggestion_stale', 'That suggestion no longer applies to this pipeline')
  if (!suggestion.patch) throw errors.badRequest('suggestion_advisory', 'That suggestion is advice to act on by hand — there is nothing to apply')
  const before = normalizePipelineDef(source.definition)
  const definition = enforceChangeInvariants(before, applyPatch(before, suggestion.patch))
  await db
    .update(projects)
    .set({ pipelineSource: { ...source, type: 'visual', definition } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, project.workspaceId)))
  return { suggestion, hash: definitionHash(definition), definition }
}
