import { and, desc, eq, inArray } from 'drizzle-orm'
import { parse as parseYaml, stringify } from 'yaml'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { pipelineLibraryItems, pipelineLibraryVersions, projects } from '../../db/schema/pipelines.js'
import { AppError, errors } from '../../lib/errors.js'
import {
  isLibraryRef,
  jobSchema,
  LIBRARY_REF_RE,
  normalizePipelineDef,
  stepSchema,
  type PipelineDef,
  type PipelineJob,
  type PipelineStep,
} from './schemas.js'

/**
 * docs/CI_GAPS.md G8 — the workspace step library.
 *
 *   steps:
 *     - uses: ws/lint-node@2          # a library STEP: expands into its steps
 *       with: { dir: apps/web }
 *   jobs:
 *     test:
 *       uses: ws/node-ci@1            # a library JOB: the template supplies the body
 *       with: { node: 20 }
 *       needs: build
 *
 * Expanded when a pipeline is resolved for a run and when one is saved, never
 * stored expanded — the definition keeps the reference and its pin. The
 * expansion is then put through `normalizePipelineDef` again, so every shipped
 * invariant (`deploy` cannot be excused, a gating scan cannot be skipped, a
 * fanned-out job cannot ship) is checked on what will actually run, not on the
 * reference that hid it. A library item may not reference another: one level,
 * so "what does this run" is always one lookup away.
 */

export type LibraryItemRow = typeof pipelineLibraryItems.$inferSelect
export type LibraryVersionRow = typeof pipelineLibraryVersions.$inferSelect

export const LIBRARY_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const INPUT_REF = /\$\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g

export const libraryInputSchema = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/, 'an input name is an identifier'),
  type: z.enum(['string', 'number', 'boolean']).default('string'),
  required: z.boolean().default(false),
  default: z.union([z.string().max(1000), z.number(), z.boolean()]).optional(),
  description: z.string().max(500).optional(),
})
export type LibraryInput = z.infer<typeof libraryInputSchema>

/** A job template's body: a job without the parts the CALLER owns (id, needs, if, fan-out). */
const jobTemplateSchema = jobSchema
  .omit({ id: true, needs: true, if: true, matrix: true, parallelism: true, uses: true, with: true, attach: true })
  .extend({ steps: z.array(stepSchema).min(1).max(50) })

export const libraryVersionBodySchema = z.object({
  inputs: z.array(libraryInputSchema).max(30).default([]),
  /** kind step → { steps }; kind job → { job } */
  definition: z.union([
    z.object({ steps: z.array(stepSchema).min(1).max(20) }).strict(),
    z.object({ job: jobTemplateSchema }).strict(),
  ]),
  changelog: z.string().max(2000).default(''),
})

export const createLibraryItemSchema = libraryVersionBodySchema.extend({
  name: z.string().regex(LIBRARY_NAME_RE, 'a library name is lowercase letters, digits and dashes'),
  kind: z.enum(['step', 'job']),
  description: z.string().max(1000).default(''),
})

type VersionBody = z.infer<typeof libraryVersionBodySchema>

/** Every `uses:` a body holds, at any depth. */
function refsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => refsIn(v, out))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'uses' && isLibraryRef(v)) out.push(v as string)
      else refsIn(v, out)
    }
  }
  return out
}

function inputRefs(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') for (const m of value.matchAll(INPUT_REF)) out.add(m[1]!)
  else if (Array.isArray(value)) value.forEach((v) => inputRefs(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => inputRefs(v, out))
  return out
}

/** Write-time checks a version must pass before it can be pinned by anyone. */
export function checkVersionBody(kind: string, body: VersionBody): void {
  const isSteps = 'steps' in body.definition
  if ((kind === 'step') !== isSteps) {
    throw errors.badRequest('library_kind_mismatch', kind === 'step' ? 'a library step is `{ steps: [...] }`' : 'a job template is `{ job: {...} }`')
  }
  const nested = refsIn(body.definition)
  if (nested.length > 0) {
    throw errors.badRequest('library_nested', `a library item cannot use another (${nested[0]}) — copy its steps in instead`)
  }
  const names = new Set<string>()
  for (const input of body.inputs) {
    if (names.has(input.name)) throw errors.badRequest('duplicate_input', `input "${input.name}" is declared twice`)
    names.add(input.name)
    if (input.default !== undefined && typeof input.default !== input.type) {
      throw errors.badRequest('input_default_type', `input "${input.name}" is a ${input.type}, but its default is not`)
    }
  }
  const undeclared = [...inputRefs(body.definition)].filter((n) => !names.has(n))
  if (undeclared.length > 0) {
    throw errors.badRequest('undeclared_input', `the definition uses inputs.${undeclared[0]}, which is not declared`)
  }
  // the template must expand into a pipeline that would actually be accepted
  const probeInputs = Object.fromEntries(body.inputs.map((i) => [i.name, i.default ?? (i.type === 'number' ? 1 : i.type === 'boolean' ? true : 'x')]))
  const substituted = substituteInputs(body.definition, stringInputs(body.inputs, probeInputs, 'probe'))
  try {
    normalizePipelineDef({
      jobs: [
        'steps' in substituted
          ? { id: 'probe', steps: substituted.steps }
          : { id: 'probe', ...(substituted as { job: Record<string, unknown> }).job },
      ],
    })
  } catch (err) {
    if (err instanceof AppError) throw err
    if (err instanceof z.ZodError) {
      throw errors.badRequest('invalid_library_item', `This item would not make a valid pipeline: ${err.errors[0]?.message ?? 'shape mismatch'}`)
    }
    throw err
  }
}

/** Caller's `with:` → the strings substituted in, typed and defaulted. Throws naming what is wrong. */
export function stringInputs(declared: LibraryInput[], given: Record<string, unknown> | undefined, ref: string): Record<string, string> {
  const out: Record<string, string> = {}
  const supplied = given ?? {}
  for (const key of Object.keys(supplied)) {
    if (!declared.some((d) => d.name === key)) {
      throw errors.badRequest('unknown_input', `${ref} has no input "${key}" (it takes ${declared.map((d) => d.name).join(', ') || 'none'})`)
    }
  }
  for (const input of declared) {
    const raw = supplied[input.name] ?? input.default
    if (raw === undefined) {
      if (input.required) throw errors.badRequest('missing_input', `${ref} needs input "${input.name}"`)
      out[input.name] = ''
      continue
    }
    // a matrix value or another expression arrives as text and resolves later
    const expression = typeof raw === 'string' && raw.includes('${{')
    if (!expression) {
      if (input.type === 'number' && !Number.isFinite(Number(raw))) {
        throw errors.badRequest('input_type', `${ref} input "${input.name}" must be a number`)
      }
      if (input.type === 'boolean' && !['true', 'false'].includes(String(raw))) {
        throw errors.badRequest('input_type', `${ref} input "${input.name}" must be true or false`)
      }
    }
    out[input.name] = String(raw)
  }
  return out
}

function substituteInputs<T>(value: T, inputs: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(INPUT_REF, (whole, k: string) => inputs[k] ?? whole) as T
  if (Array.isArray(value)) return value.map((v) => substituteInputs(v, inputs)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteInputs(v, inputs)])) as T
  }
  return value
}

export interface ResolvedVersion {
  kind: 'step' | 'job'
  inputs: LibraryInput[]
  definition: VersionBody['definition']
}

/** `ws/name@N` → the stored version, for every reference a definition holds. */
async function loadRefs(workspaceId: string, refs: string[]): Promise<Map<string, ResolvedVersion>> {
  const out = new Map<string, ResolvedVersion>()
  if (refs.length === 0) return out
  const parsed = [...new Set(refs)].map((ref) => {
    const m = LIBRARY_REF_RE.exec(ref)!
    return { ref, name: m[1]!, version: Number(m[2]) }
  })
  const rows = await db
    .select({ name: pipelineLibraryItems.name, kind: pipelineLibraryItems.kind, version: pipelineLibraryVersions.version, inputs: pipelineLibraryVersions.inputs, definition: pipelineLibraryVersions.definition })
    .from(pipelineLibraryVersions)
    .innerJoin(pipelineLibraryItems, eq(pipelineLibraryItems.id, pipelineLibraryVersions.itemId))
    .where(and(eq(pipelineLibraryItems.workspaceId, workspaceId), inArray(pipelineLibraryItems.name, parsed.map((p) => p.name))))
  for (const p of parsed) {
    const row = rows.find((r) => r.name === p.name && r.version === p.version)
    if (!row) {
      const known = rows.some((r) => r.name === p.name)
      throw errors.badRequest(
        'unknown_library_ref',
        known ? `${p.ref}: the library has no version ${p.version} of "${p.name}"` : `${p.ref}: no library item "${p.name}" in this workspace`,
      )
    }
    out.set(p.ref, { kind: row.kind as 'step' | 'job', inputs: row.inputs as LibraryInput[], definition: row.definition as VersionBody['definition'] })
  }
  return out
}

/** The fields a referencing step lays over each step it expands into. */
function overlay(ref: PipelineStep, step: Record<string, unknown>): Record<string, unknown> {
  return {
    ...step,
    env: ref.env || step.env ? { ...((step.env as Record<string, string>) ?? {}), ...(ref.env ?? {}) } : undefined,
    ...(ref.always ? { always: true } : {}),
    ...(ref.if ? { if: step.if ? `(${ref.if}) && (${String(step.if)})` : ref.if } : {}),
    ...(ref.continueOnError ? { continueOnError: true } : {}),
    ...(ref.timeoutSeconds !== undefined ? { timeoutSeconds: ref.timeoutSeconds } : {}),
    ...(ref.retry ? { retry: ref.retry } : {}),
  }
}

/** Pure expansion over already-loaded versions (exported for tests). */
export function expandWithVersions(def: PipelineDef, versions: Map<string, ResolvedVersion>): PipelineDef {
  const jobs = def.jobs.map((job): Record<string, unknown> => {
    let body: Record<string, unknown> = { ...job }
    if (job.uses) {
      const v = versions.get(job.uses)!
      if (v.kind !== 'job') throw errors.badRequest('library_kind_mismatch', `${job.uses} is a library step — use it under \`steps:\`, not as a job`)
      const template = substituteInputs((v.definition as { job: Record<string, unknown> }).job, stringInputs(v.inputs, job.with, job.uses))
      const { uses: _u, with: _w, steps: _s, ...caller } = job
      body = { ...template, ...pick(caller, ['id', 'name', 'needs', 'if', 'matrix', 'parallelism', 'attach', 'oidc', 'placement']) }
      if (template.runsOn === undefined) body.runsOn = job.runsOn
    }
    const steps = (body.steps as PipelineStep[]).flatMap((step) => {
      if (!isLibraryRef(step.uses)) return [step]
      const ref = step.uses as string
      const v = versions.get(ref)!
      if (v.kind !== 'step') throw errors.badRequest('library_kind_mismatch', `${step.uses} is a job template — use it as a job's \`uses\`, not as a step`)
      const expanded = substituteInputs((v.definition as { steps: Record<string, unknown>[] }).steps, stringInputs(v.inputs, step.with, ref))
      return expanded.map((s, i) => overlay(step, { ...s, name: s.name ?? `${step.name ?? step.uses} · ${s.uses ?? `step ${i + 1}`}` }))
    })
    return { ...body, steps }
  })
  // the invariants, on what will run
  return normalizePipelineDef({ triggers: def.triggers, jobs })
}

function pick<T extends object>(from: T, keys: string[]): Partial<T> {
  return Object.fromEntries(Object.entries(from).filter(([k, v]) => keys.includes(k) && v !== undefined)) as Partial<T>
}

/** The definition with every library reference expanded. A definition with none comes back as it is. */
export async function expandLibraryRefs(workspaceId: string, def: PipelineDef): Promise<PipelineDef> {
  const refs = refsIn(def.jobs)
  if (refs.length === 0) return def
  return expandWithVersions(def, await loadRefs(workspaceId, refs))
}

// ---- reads + writes --------------------------------------------------------------

export async function listLibrary(workspaceId: string) {
  const items = await db.select().from(pipelineLibraryItems).where(eq(pipelineLibraryItems.workspaceId, workspaceId)).orderBy(pipelineLibraryItems.name)
  if (items.length === 0) return []
  const versions = await db
    .select()
    .from(pipelineLibraryVersions)
    .where(inArray(pipelineLibraryVersions.itemId, items.map((i) => i.id)))
    .orderBy(desc(pipelineLibraryVersions.version))
  return items.map((item) => {
    const latest = versions.find((v) => v.itemId === item.id)
    return { ...serializeItem(item), latestVersion: latest?.version ?? 0, inputs: (latest?.inputs as LibraryInput[]) ?? [] }
  })
}

export async function loadItem(workspaceId: string, id: string): Promise<LibraryItemRow> {
  const [item] = await db
    .select()
    .from(pipelineLibraryItems)
    .where(and(eq(pipelineLibraryItems.workspaceId, workspaceId), eq(pipelineLibraryItems.id, id)))
    .limit(1)
  if (!item) throw errors.notFound('Library item', id)
  return item
}

export async function itemVersions(itemId: string): Promise<LibraryVersionRow[]> {
  return db.select().from(pipelineLibraryVersions).where(eq(pipelineLibraryVersions.itemId, itemId)).orderBy(desc(pipelineLibraryVersions.version))
}

export async function createItem(workspaceId: string, userId: string | null, body: z.infer<typeof createLibraryItemSchema>) {
  checkVersionBody(body.kind, body)
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: pipelineLibraryItems.id })
      .from(pipelineLibraryItems)
      .where(and(eq(pipelineLibraryItems.workspaceId, workspaceId), eq(pipelineLibraryItems.name, body.name)))
      .limit(1)
    if (existing) throw errors.conflict('library_name_taken', `ws/${body.name} already exists — publish a new version of it instead`)
    const [item] = await tx
      .insert(pipelineLibraryItems)
      .values({ workspaceId, name: body.name, kind: body.kind, description: body.description, createdBy: userId })
      .returning()
    const [version] = await tx
      .insert(pipelineLibraryVersions)
      .values({ itemId: item!.id, workspaceId, version: 1, inputs: body.inputs, definition: body.definition, changelog: body.changelog, createdBy: userId })
      .returning()
    return { item: item!, version: version! }
  })
}

export async function publishVersion(item: LibraryItemRow, userId: string | null, body: VersionBody & { description?: string }) {
  checkVersionBody(item.kind, body)
  return db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ version: pipelineLibraryVersions.version })
      .from(pipelineLibraryVersions)
      .where(eq(pipelineLibraryVersions.itemId, item.id))
      .orderBy(desc(pipelineLibraryVersions.version))
      .limit(1)
    // the unique index makes a concurrent publish fail rather than share a number
    const [version] = await tx
      .insert(pipelineLibraryVersions)
      .values({ itemId: item.id, workspaceId: item.workspaceId, version: (latest?.version ?? 0) + 1, inputs: body.inputs, definition: body.definition, changelog: body.changelog, createdBy: userId })
      .returning()
    await tx
      .update(pipelineLibraryItems)
      .set({ updatedAt: new Date().toISOString(), ...(body.description !== undefined ? { description: body.description } : {}) })
      .where(eq(pipelineLibraryItems.id, item.id))
    return version!
  })
}

export interface LibraryUsage {
  projectId: string
  projectName: string
  version: number
  where: string[]
}

/**
 * Which pipelines pin which version — read from the STORED definitions. A
 * pipeline whose file lives in its repository is read at run time and is not
 * listed; the response says how many of those there are.
 */
export async function libraryUsage(workspaceId: string, name: string): Promise<{ usage: LibraryUsage[]; unscanned: number }> {
  const rows = await db
    .select({ id: projects.id, name: projects.name, source: projects.pipelineSource })
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId))
  const usage: LibraryUsage[] = []
  let unscanned = 0
  for (const row of rows) {
    const source = row.source as { type?: string; definition?: { jobs?: PipelineJob[] } } | null
    if (source?.type !== 'visual') {
      unscanned++
      continue
    }
    const byVersion = new Map<number, string[]>()
    for (const job of source.definition?.jobs ?? []) {
      const note = (ref: unknown, where: string) => {
        if (!isLibraryRef(ref)) return
        const m = LIBRARY_REF_RE.exec(ref as string)!
        if (m[1] !== name) return
        const v = Number(m[2])
        byVersion.set(v, [...(byVersion.get(v) ?? []), where])
      }
      note(job.uses, `job ${job.id}`)
      for (const [i, step] of (job.steps ?? []).entries()) note(step.uses, `job ${job.id} · step ${step.name ?? i + 1}`)
    }
    for (const [version, where] of byVersion) usage.push({ projectId: row.id, projectName: row.name, version, where })
  }
  return { usage: usage.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.version - b.version), unscanned }
}

export async function deleteItem(item: LibraryItemRow): Promise<void> {
  const { usage } = await libraryUsage(item.workspaceId, item.name)
  if (usage.length > 0) {
    throw errors.conflict(
      'library_in_use',
      `ws/${item.name} is used by ${usage.map((u) => `${u.projectName} (@${u.version})`).join(', ')} — remove it from those pipelines first`,
    )
  }
  await db.transaction(async (tx) => {
    await tx.delete(pipelineLibraryVersions).where(eq(pipelineLibraryVersions.itemId, item.id))
    await tx.delete(pipelineLibraryItems).where(eq(pipelineLibraryItems.id, item.id))
  })
}

/**
 * The library editor's text → a version body. `inputs:` plus either `steps:`
 * (a library step) or `job:` (a template). Steps and jobs go through the same
 * normalizer a pipeline does, so GitHub spellings (`runs-on`, `if: always()`,
 * `timeout-minutes`) mean what they mean everywhere else.
 */
export function versionFromSource(text: string): Pick<VersionBody, 'inputs' | 'definition'> {
  if (text.length > 64 * 1024) throw errors.badRequest('library_source_too_large', 'A library item is at most 64 KB of YAML')
  let doc: Record<string, unknown>
  try {
    doc = (parseYaml(text) ?? {}) as Record<string, unknown>
  } catch (err) {
    throw errors.badRequest('invalid_library_yaml', `YAML parse error: ${(err as Error).message.split('\n')[0]}`)
  }
  if (typeof doc !== 'object' || Array.isArray(doc)) throw errors.badRequest('invalid_library_yaml', 'Expected a map with `inputs` and `steps` or `job`')
  const inputs = z.array(libraryInputSchema).max(30).parse(doc.inputs ?? [])
  if (Boolean(doc.steps) === Boolean(doc.job)) {
    throw errors.badRequest('invalid_library_yaml', 'Write `steps:` for a library step or `job:` for a job template — exactly one')
  }
  // normalize through a probe job; refusals here are about shape, not about inputs
  const raw = doc.steps ? { steps: doc.steps } : (doc.job as Record<string, unknown>)
  let job: PipelineJob
  try {
    job = normalizePipelineDef({ jobs: [{ id: 'probe', ...raw }] }).jobs[0]!
  } catch (err) {
    if (err instanceof z.ZodError) throw errors.badRequest('invalid_library_item', err.errors[0]?.message ?? 'shape mismatch')
    throw err
  }
  if (doc.steps) return { inputs, definition: { steps: job.steps } }
  const template = pick(job, ['name', 'runsOn', 'services', 'resources', 'persist', 'steps'])
  return { inputs, definition: { job: template as z.infer<typeof jobTemplateSchema> } }
}

/** A version as YAML — what the diff is computed over and what the page shows. */
export const versionYaml = (v: Pick<LibraryVersionRow, 'inputs' | 'definition'>): string =>
  stringify({ inputs: v.inputs, ...(v.definition as object) }, { lineWidth: 0 })

export type DiffLine = { op: ' ' | '+' | '-'; text: string }

/** Line diff by longest common subsequence — library items are dozens of lines, not thousands. */
export function lineDiff(from: string, to: string): DiffLine[] {
  const a = from.split('\n')
  const b = to.split('\n')
  if (a.length * b.length > 4_000_000) {
    return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))]
  }
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i]! })
      i++
      j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: '-', text: a[i++]! })
    else out.push({ op: '+', text: b[j++]! })
  }
  while (i < a.length) out.push({ op: '-', text: a[i++]! })
  while (j < b.length) out.push({ op: '+', text: b[j++]! })
  return out
}

export const serializeItem = (item: LibraryItemRow) => ({
  id: item.id,
  name: item.name,
  ref: `ws/${item.name}`,
  kind: item.kind,
  description: item.description,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
})

export const serializeVersion = (v: LibraryVersionRow) => ({
  version: v.version,
  inputs: v.inputs,
  definition: v.definition,
  changelog: v.changelog,
  createdBy: v.createdBy,
  createdAt: v.createdAt,
})

// ---- writes into pipelines that use the library ------------------------------------------

type StoredVisualSource = { type: 'visual'; definition: unknown; source?: string } & Record<string, unknown>

/**
 * Change one stored visual pipeline, then put the result through the same
 * check every save path runs (expansion + the normalizer's invariants). A
 * refusal is returned as a reason rather than thrown, so a bulk action can
 * report which pipelines moved and which did not.
 */
export async function rewriteVisualPipeline(
  workspaceId: string,
  projectId: string,
  change: (def: PipelineDef, source: StoredVisualSource) => { def: PipelineDef; text?: string } | null,
): Promise<{ status: 'updated' | 'unchanged' | 'refused'; reason?: string }> {
  const [row] = await db
    .select({ source: projects.pipelineSource })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
    .limit(1)
  if (!row) return { status: 'refused', reason: 'not found in this workspace' }
  const source = row.source as StoredVisualSource | null
  if (source?.type !== 'visual') return { status: 'refused', reason: 'its pipeline lives in the repository — change the file there' }
  let current: PipelineDef
  try {
    current = normalizePipelineDef(source.definition)
  } catch {
    return { status: 'refused', reason: 'its stored pipeline does not parse' }
  }
  const next = change(current, source)
  if (!next) return { status: 'unchanged' }
  try {
    await expandLibraryRefs(workspaceId, next.def)
  } catch (err) {
    if (err instanceof AppError || err instanceof z.ZodError) return { status: 'refused', reason: err instanceof AppError ? err.message : (err.errors[0]?.message ?? 'invalid') }
    throw err
  }
  const stored: StoredVisualSource = { ...source, definition: next.def }
  if (next.text !== undefined) stored.source = next.text
  await db.update(projects).set({ pipelineSource: stored }).where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
  return { status: 'updated' }
}

/**
 * "2 pipelines are on @1 — upgrade to @3." Moves every pin of this item in the
 * named pipelines to `to`. The YAML text a person saved is patched too, by the
 * reference alone, so their comments survive and the pane keeps showing it.
 * Each pipeline is re-checked against the NEW version — an input the new
 * version requires and the pipeline does not give is that pipeline's refusal.
 */
export async function upgradePins(item: LibraryItemRow, to: number, projectIds: string[]) {
  const versions = await itemVersions(item.id)
  if (!versions.some((v) => v.version === to)) throw errors.badRequest('unknown_library_version', `ws/${item.name} has no version ${to}`)
  const pin = new RegExp(`^ws/${item.name}@(\\d+)$`)
  const textPin = new RegExp(`ws/${item.name}@\\d+\\b`, 'g')
  const { usage } = await libraryUsage(item.workspaceId, item.name)
  const results: { projectId: string; projectName: string; from: number[]; status: 'updated' | 'unchanged' | 'refused'; reason?: string }[] = []
  for (const projectId of [...new Set(projectIds)]) {
    const rows = usage.filter((u) => u.projectId === projectId)
    const from = rows.map((r) => r.version).filter((v) => v !== to)
    const result = await rewriteVisualPipeline(item.workspaceId, projectId, (def, source) => {
      let changed = false
      const move = (uses: string | undefined) => {
        if (!uses || !pin.test(uses) || uses === `ws/${item.name}@${to}`) return uses
        changed = true
        return `ws/${item.name}@${to}`
      }
      const jobs = def.jobs.map((job) => ({ ...job, uses: move(job.uses), steps: job.steps.map((s) => ({ ...s, uses: move(s.uses) as PipelineStep['uses'] })) }))
      if (!changed) return null
      return {
        def: { ...def, jobs } as PipelineDef,
        text: typeof source.source === 'string' ? source.source.replace(textPin, `ws/${item.name}@${to}`) : undefined,
      }
    })
    results.push({ projectId, projectName: rows[0]?.projectName ?? projectId, from, ...result })
  }
  return results
}
