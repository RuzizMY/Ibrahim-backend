import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { createItem, createLibraryItemSchema, rewriteVisualPipeline, type LibraryInput } from './library.js'
import { isLibraryRef, normalizePipelineDef, type PipelineDef, type PipelineStep } from './schemas.js'

/**
 * docs/CI_GAPS.md G8 — where library items come from in practice: copy and
 * paste. Two questions, one engine:
 *
 *   - **duplicates** — which runs of steps appear, near-identically, in more than
 *     one pipeline of this workspace? ("4 pipelines repeat these 3 steps")
 *   - **extract** — the steps somebody selected on the canvas: what would they
 *     look like as a library item, and which values should be inputs?
 *
 * "Near-identical" is defined narrowly so a suggestion is never a guess: two
 * runs of steps match when every step has the same SHAPE — the same built-in,
 * the same `with` keys, the same control fields, and a shell command with the
 * same words in the same places except for some of them. The words that differ
 * become inputs; everything else is copied literally. More than
 * `MAX_INPUTS` differing values means the runs only look alike, and nothing is
 * proposed. Names are not part of the shape: "Test" and "Run tests" are the same
 * step written by two people.
 *
 * Reads only stored `visual` definitions — a pipeline whose file lives in the
 * repository is read at run time and is counted, never guessed at (the usage
 * page's rule). A step that is already a library reference is never part of a
 * run: you cannot nest one item inside another.
 */

export const MAX_INPUTS = 5
const MAX_RUN_LENGTH = 6
const MAX_SUGGESTIONS = 10

export interface StepWindow {
  projectId: string
  projectName: string
  jobId: string
  jobName: string
  /** index of the first step in the job */
  from: number
  steps: PipelineStep[]
}

export interface Generalized {
  inputs: LibraryInput[]
  /** the library item's steps, with `${{ inputs.x }}` where the windows differ */
  steps: PipelineStep[]
  /** per window, in the order given: what each input is for that window */
  values: Record<string, string | number | boolean>[]
}

// ---- shape ----------------------------------------------------------------------------

/** Words and the separators between them, kept so a command can be rebuilt exactly. */
const tokenize = (run: string): string[] => run.split(/(\s+|=)/)
const isSeparator = (t: string) => t === '=' || /^\s+$/.test(t) || t === ''

/** Everything about a step that must be EQUAL for two steps to be the same step. */
export function stepShape(step: PipelineStep): string {
  return JSON.stringify({
    uses: step.uses ?? null,
    with: step.with ? Object.keys(step.with).sort() : [],
    run: step.run === undefined ? null : tokenize(step.run).map((t) => (isSeparator(t) ? t : '•')).join(''),
    env: step.env ? Object.keys(step.env).sort() : [],
    always: step.always ?? false,
    continueOnError: step.continueOnError ?? false,
    timeoutSeconds: step.timeoutSeconds ?? null,
    retry: step.retry ?? null,
    if: step.if ?? null,
  })
}

const windowKey = (steps: PipelineStep[]) => steps.map(stepShape).join('|')

// ---- generalize -----------------------------------------------------------------------

const camel = (s: string) =>
  s
    .replace(/^-+/, '')
    .replace(/[^a-zA-Z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^[0-9]+/, '')

/** A readable input name for a differing word, from what is written around it. */
function nameFor(tokens: string[], at: number, values: unknown[]): string {
  const words = tokens.map((t, i) => ({ t, i })).filter((w) => !isSeparator(w.t))
  const idx = words.findIndex((w) => w.i === at)
  const prev = words[idx - 1]?.t
  const sepBefore = tokens[at - 1]
  if (prev === 'cd' || prev === '--prefix' || prev === '-C' || prev === '--cwd') return 'dir'
  if (sepBefore === '=' && prev && /^-{1,2}[a-zA-Z]/.test(prev)) return camel(prev) || 'value'
  if (prev && /^-{1,2}[a-zA-Z]/.test(prev)) return camel(prev) || 'value'
  if (prev === 'run' || prev === 'run-script') return 'script'
  if (values.every((v) => /^\d+(\.\d+)*$/.test(String(v)))) return 'version'
  if (values.every((v) => /[/.]/.test(String(v)))) return 'path'
  return 'value'
}

const mostCommon = <T>(values: T[]): T => {
  const counts = new Map<string, { v: T; n: number }>()
  for (const v of values) {
    const k = JSON.stringify(v)
    counts.set(k, { v, n: (counts.get(k)?.n ?? 0) + 1 })
  }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]!.v
}

/**
 * Same-shape windows → one library item. With a single window there is nothing
 * to compare against, so only the value people most often need to change — the
 * folder a command `cd`s into — is offered as an input. Returns null when the
 * windows differ in more than `MAX_INPUTS` places.
 */
export function generalize(windows: PipelineStep[][], labels: string[] = []): Generalized | null {
  if (windows.length === 0) return null
  const first = windows[0]!
  const inputs: LibraryInput[] = []
  const values: Record<string, string | number | boolean>[] = windows.map(() => ({}))
  // the same differing values in two places (the `dir` every step cds into) are ONE input
  const byVector = new Map<string, string>()

  const declare = (base: string, vector: (string | number | boolean)[], type: LibraryInput['type']): string => {
    const key = JSON.stringify(vector)
    const known = byVector.get(key)
    if (known) return known
    let name = /^[a-zA-Z_]/.test(base) ? base.slice(0, 32) : 'value'
    for (let n = 2; inputs.some((i) => i.name === name); n++) name = `${base.slice(0, 30)}${n}`
    const distinct = [...new Set(vector.map(String))]
    inputs.push({
      name,
      type,
      required: false,
      default: mostCommon(vector),
      description:
        windows.length > 1
          ? `Differs between ${labels.length ? 'pipelines' : 'copies'}: ${distinct.slice(0, 4).join(', ')}${distinct.length > 4 ? '…' : ''}`
          : `Was ${vector[0]} where these steps came from`,
    })
    byVector.set(key, name)
    vector.forEach((v, w) => (values[w]![name] = v))
    return name
  }

  const steps = first.map((step, s): PipelineStep => {
    const out: PipelineStep = { ...step, name: mostCommon(windows.map((w) => w[s]!.name ?? '')) || step.name }
    if (!out.name) delete out.name

    if (step.run !== undefined) {
      const runs = windows.map((w) => w[s]!.run!)
      // a `${{ … }}` is a substitution of its own; cutting words out of one would break it
      if (runs.some((r) => r.includes('${{'))) {
        if (new Set(runs).size > 1) return null as unknown as PipelineStep
        return out
      }
      const tokenRows = runs.map(tokenize)
      const tokens = [...tokenRows[0]!]
      for (let t = 0; t < tokens.length; t++) {
        if (isSeparator(tokens[t]!)) continue
        const vector = tokenRows.map((row) => row[t]!)
        const differs = new Set(vector).size > 1
        const singleDir = windows.length === 1 && nameFor(tokens, t, vector) === 'dir'
        if (differs || singleDir) tokens[t] = `\${{ inputs.${declare(nameFor(tokens, t, vector), vector, 'string')} }}`
      }
      out.run = tokens.join('')
    }

    if (step.with) {
      const w: Record<string, unknown> = {}
      for (const key of Object.keys(step.with)) {
        const vector = windows.map((win) => win[s]!.with![key])
        const scalar = vector.every((v) => ['string', 'number', 'boolean'].includes(typeof v))
        if (scalar && new Set(vector.map((v) => JSON.stringify(v))).size > 1) {
          const type = vector.every((v) => typeof v === 'number') ? 'number' : vector.every((v) => typeof v === 'boolean') ? 'boolean' : 'string'
          w[key] = `\${{ inputs.${declare(camel(key) || 'value', vector as (string | number | boolean)[], type)} }}`
        } else if (!scalar && new Set(vector.map((v) => JSON.stringify(v))).size > 1) {
          return null as unknown as PipelineStep // a structured value that differs cannot be an input
        } else {
          w[key] = step.with[key]
        }
      }
      out.with = w
    }
    return out
  })

  if (steps.some((s) => s === null)) return null
  if (inputs.length > MAX_INPUTS) return null
  return { inputs, steps, values }
}

// ---- windows over the workspace -------------------------------------------------------

/** Every stored visual pipeline, normalized, with the ones that could not be read counted. */
export async function workspacePipelines(workspaceId: string): Promise<{ rows: { id: string; name: string; def: PipelineDef }[]; unscanned: number }> {
  const all = await db
    .select({ id: projects.id, name: projects.name, source: projects.pipelineSource })
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId))
  const rows: { id: string; name: string; def: PipelineDef }[] = []
  let unscanned = 0
  for (const row of all) {
    const source = row.source as { type?: string; definition?: unknown } | null
    if (source?.type !== 'visual' || !source.definition) {
      unscanned++
      continue
    }
    try {
      rows.push({ id: row.id, name: row.name, def: normalizePipelineDef(source.definition) })
    } catch {
      unscanned++
    }
  }
  return { rows, unscanned }
}

/** A run is worth an item when it holds real work: at least one command, no library reference. */
const usable = (steps: PipelineStep[]) => steps.some((s) => s.run !== undefined && s.run.trim().length > 0) && !steps.some((s) => isLibraryRef(s.uses))

function windowsOf(rows: { id: string; name: string; def: PipelineDef }[], length: number): StepWindow[] {
  const out: StepWindow[] = []
  for (const row of rows) {
    for (const job of row.def.jobs) {
      if (job.uses) continue
      for (let from = 0; from + length <= job.steps.length; from++) {
        const steps = job.steps.slice(from, from + length)
        if (usable(steps)) out.push({ projectId: row.id, projectName: row.name, jobId: job.id, jobName: job.name ?? job.id, from, steps })
      }
    }
  }
  return out
}

export interface DuplicateSuggestion extends Generalized {
  id: string
  /** the shape every copy shares — server-side only, to re-check a copy before replacing it */
  key: string
  /** how many distinct pipelines repeat it */
  pipelines: number
  occurrences: Omit<StepWindow, 'steps'>[]
}

/** Pure, over already-loaded pipelines (exported for tests). */
export function findDuplicates(rows: { id: string; name: string; def: PipelineDef }[]): DuplicateSuggestion[] {
  const found: DuplicateSuggestion[] = []
  const covered: { projectId: string; jobId: string; from: number; to: number }[] = []
  // longest first, so a 4-step block is proposed once rather than as three 2-step blocks
  for (let length = MAX_RUN_LENGTH; length >= 2; length--) {
    const groups = new Map<string, StepWindow[]>()
    for (const w of windowsOf(rows, length)) {
      const key = windowKey(w.steps)
      groups.set(key, [...(groups.get(key) ?? []), w])
    }
    for (const [key, group] of groups) {
      if (new Set(group.map((w) => w.projectId)).size < 2) continue
      // inside a block already proposed at a longer length: the longer one says it better
      const inside = (w: StepWindow) =>
        covered.some((c) => c.projectId === w.projectId && c.jobId === w.jobId && w.from >= c.from && w.from + length <= c.to)
      if (group.every(inside)) continue
      const g = generalize(group.map((w) => w.steps), group.map((w) => w.projectName))
      if (!g) continue
      found.push({
        id: createHash('sha256').update(key).digest('hex').slice(0, 12),
        key,
        pipelines: new Set(group.map((w) => w.projectId)).size,
        occurrences: group.map(({ steps: _s, ...rest }) => rest),
        ...g,
      })
      for (const w of group) covered.push({ projectId: w.projectId, jobId: w.jobId, from: w.from, to: w.from + length })
    }
  }
  return found.sort((a, b) => b.pipelines - a.pipelines || b.steps.length - a.steps.length).slice(0, MAX_SUGGESTIONS)
}

export interface ExtractPreview extends Omit<Generalized, 'values'> {
  /** the inputs as they apply to the steps that were selected */
  values: Record<string, string | number | boolean>
  /** other pipelines that hold the same steps — they could use the item too */
  matches: { projectId: string; projectName: string; jobId: string; jobName: string }[]
}

/** Pure (exported for tests): the selected steps against the rest of the workspace. */
export function previewExtract(
  selected: PipelineStep[],
  rows: { id: string; name: string; def: PipelineDef }[],
  excludeProjectId?: string,
): ExtractPreview | null {
  const key = windowKey(selected)
  const others = windowsOf(rows.filter((r) => r.id !== excludeProjectId), selected.length).filter((w) => windowKey(w.steps) === key)
  // compare against the others when that still makes an item; otherwise stand alone
  const g = (others.length ? generalize([selected, ...others.map((o) => o.steps)], ['selected', ...others.map((o) => o.projectName)]) : null) ?? generalize([selected])
  if (!g) return null
  return {
    inputs: g.inputs,
    steps: g.steps,
    values: g.values[0]!,
    matches: g.values.length > 1 ? others.map(({ steps: _s, from: _f, ...rest }) => rest) : [],
  }
}

/**
 * "Make one library item" from a duplicate: create the item, then — only in the
 * pipelines the person ticked — swap each copy of the steps for a reference to
 * it, with that copy's own values as `with`. The suggestion is RECOMPUTED from
 * the pipelines as they are now and looked up by id (the B5 precedent), so a
 * pipeline edited since the page loaded is re-read rather than overwritten, and
 * a copy that no longer matches is reported, not replaced.
 */
export async function applyDuplicate(
  workspaceId: string,
  userId: string | null,
  id: string,
  body: { name: string; description?: string; replace: string[] },
) {
  const { rows } = await workspacePipelines(workspaceId)
  const dup = findDuplicates(rows).find((d) => d.id === id)
  if (!dup) throw errors.conflict('duplicate_changed', 'Those pipelines changed since this suggestion was made — reload to see what repeats now')
  const created = await createItem(
    workspaceId,
    userId,
    createLibraryItemSchema.parse({
      name: body.name,
      kind: 'step',
      description: body.description ?? `Repeated in ${dup.pipelines} pipelines`,
      inputs: dup.inputs,
      definition: { steps: dup.steps },
      changelog: `Made from steps repeated in ${dup.occurrences.map((o) => o.projectName).filter((n, i, a) => a.indexOf(n) === i).join(', ')}`,
    }),
  )
  const ref = `ws/${created.item.name}@1`
  const length = dup.steps.length
  const key = dup.key

  const results: { projectId: string; projectName: string; replaced: number; status: 'updated' | 'unchanged' | 'refused'; reason?: string }[] = []
  for (const projectId of [...new Set(body.replace)]) {
    const mine = dup.occurrences.map((o, i) => ({ ...o, values: dup.values[i]! })).filter((o) => o.projectId === projectId)
    if (mine.length === 0) {
      results.push({ projectId, projectName: projectId, replaced: 0, status: 'refused', reason: 'these steps are not in that pipeline' })
      continue
    }
    let stale = false
    const result = await rewriteVisualPipeline(workspaceId, projectId, (def) => {
      const jobs = def.jobs.map((job) => {
        // from the last copy backwards, so an earlier index is still right after a later swap
        const here = mine.filter((o) => o.jobId === job.id).sort((a, b) => b.from - a.from)
        if (here.length === 0) return job
        const steps = [...job.steps]
        for (const o of here) {
          if (windowKey(steps.slice(o.from, o.from + length)) !== key) {
            stale = true
            continue
          }
          steps.splice(o.from, length, { name: steps[o.from]?.name ?? created.item.name, uses: ref as PipelineStep['uses'], with: o.values, always: false, continueOnError: false })
        }
        return { ...job, steps }
      })
      return stale ? null : { def: { ...def, jobs } }
    })
    results.push({
      projectId,
      projectName: mine[0]!.projectName,
      replaced: stale ? 0 : mine.length,
      ...(stale ? { status: 'refused' as const, reason: 'the steps changed since this was suggested' } : result),
    })
  }
  return { item: created.item, version: created.version, results }
}
