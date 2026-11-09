import { createHash } from 'node:crypto'
import { isMap, isPair, isScalar, isSeq, LineCounter, parseDocument, stringify, type Node } from 'yaml'
import { z } from 'zod'
import { stableStringify } from '../../lib/cache.js'
import { AppError } from '../../lib/errors.js'
import { GH_ACTION_BUILTINS, normalizePipelineDef, type PipelineDef } from '../pipelines/schemas.js'

/**
 * The YAML tier of the pipeline builder — the WORKFLOW_DAG W7 shape applied to
 * an application's pipeline.
 *
 * One definition, two editors. The YAML is not a second copy that has to be
 * kept in step with the canvas: it is the stored `pipelineSource.definition`
 * rendered by the server and parsed back by the same `normalizePipelineDef` the
 * runner uses, so "what the editor accepted" and "what will execute" cannot
 * disagree.
 *
 * The text somebody typed is kept beside the definition (`pipelineSource.source`)
 * so their comments and layout survive a save — but it is only ever SHOWN while
 * it still parses to exactly the stored definition. Anything else that edits the
 * definition (the canvas, an environment's branch, the start-command sync) does
 * not rewrite that text, and showing it then would show a pipeline that is not
 * the one that runs. In that case the generated rendering is shown instead and
 * the response says the user's own text was set aside.
 */

/** Upper bound on the stored text — the definition itself is capped far below this. */
export const PIPELINE_SOURCE_MAX_BYTES = 256 * 1024

export interface SourceIssue {
  message: string
  /** canonical path into the definition, e.g. `jobs.1.steps.3.uses` */
  path: string | null
  /** 1-based; null when the problem has no single place (a `needs` cycle) */
  line: number | null
  col: number | null
}

export interface ParsedSource {
  definition: PipelineDef
  /** things that parsed but will be ignored — never a reason to refuse */
  warnings: SourceIssue[]
  /** GitHub Actions spellings that were understood, and what they were read as */
  spellings: SourceIssue[]
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16)

/** Canonical form for comparison: normalized, defaults filled, keys sorted. */
export function canonicalDefinition(definition: unknown): string | null {
  try {
    return stableStringify(normalizePipelineDef(definition))
  } catch {
    return null
  }
}

/**
 * The version token a YAML save must name. Derived from the stored definition,
 * so a canvas save in another tab — which never touches the text — still moves it.
 */
export function definitionHash(definition: unknown): string {
  return sha(canonicalDefinition(definition) ?? stableStringify(definition ?? null))
}

// ---- definition → YAML --------------------------------------------------------------------

type Loose = Record<string, unknown>

const nonEmpty = (v: unknown): boolean =>
  v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as Loose).length === 0)

/** Copy `keys` in that order, dropping empties — the order a reader expects, not insertion order. */
function pick(from: Loose, keys: string[]): Loose {
  const out: Loose = {}
  for (const key of keys) if (nonEmpty(from[key])) out[key] = from[key]
  return out
}

/**
 * Render a definition as YAML. Defaults are left out (`always: false`,
 * `needs: []`, `manual: true`…) so the file reads like something a person
 * would write; parsing fills them back in, which the round-trip test pins.
 * Jobs and services are written as maps keyed by id — the GitHub Actions
 * spelling, which `normalizePipelineDef` reads in document order.
 */
export function pipelineToYaml(definition: unknown): string {
  const def = normalizePipelineDef(definition)

  const triggers: Loose = pick(def.triggers as Loose, ['push', 'pullRequest', 'tags', 'schedule'])
  if (def.triggers.manual === false) triggers.manual = false

  const jobs: Loose = {}
  for (const job of def.jobs) {
    const services: Loose = {}
    for (const service of job.services) {
      services[service.id] = pick(service as unknown as Loose, ['image', 'env', 'ports', 'command', 'ready'])
    }
    jobs[job.id] = {
      ...pick(job as unknown as Loose, ['name', 'runsOn', 'needs']),
      ...(Object.keys(services).length ? { services } : {}),
      ...(job.resources && nonEmpty(pick(job.resources as Loose, ['cpus', 'memoryMb', 'diskMb']))
        ? { resources: pick(job.resources as Loose, ['cpus', 'memoryMb', 'diskMb']) }
        : {}),
      ...(job.persist.length ? { persist: job.persist } : {}),
      ...(job.attach ? { attach: true } : {}),
      ...(job.matrix ? { matrix: job.matrix } : {}),
      ...(job.parallelism && job.parallelism > 1 ? { parallelism: job.parallelism } : {}),
      ...(job.if ? { if: job.if } : {}),
      ...(job.oidc ? { oidc: job.oidc } : {}),
      ...(job.placement ? { placement: job.placement } : {}),
      ...(job.uses ? { uses: job.uses, ...(job.with ? { with: job.with } : {}) } : {}),
      steps: job.steps.map((step) => {
        const out = pick(step as unknown as Loose, ['name', 'uses', 'run', 'with', 'env'])
        if (step.always) out.always = true
        if (step.if) out.if = step.if
        if (step.timeoutSeconds !== undefined) out.timeoutSeconds = step.timeoutSeconds
        if (step.retry && step.retry.attempts > 1) {
          out.retry = step.retry.backoffSeconds > 0 ? { attempts: step.retry.attempts, backoffSeconds: step.retry.backoffSeconds } : { attempts: step.retry.attempts }
        }
        if (step.continueOnError) out.continueOnError = true
        return out
      }),
    }
  }

  const doc: Loose = {}
  if (Object.keys(triggers).length) doc.triggers = triggers
  doc.jobs = jobs
  // lineWidth 0: never fold a long shell line — a folded `run` reads as two commands
  return stringify(doc, { lineWidth: 0 })
}

// ---- YAML → definition --------------------------------------------------------------------

const TOP_KEYS = new Set(['triggers', 'on', 'jobs'])
const JOB_KEYS = new Set(['id', 'name', 'runsOn', 'runs-on', 'needs', 'services', 'resources', 'persist', 'attach', 'matrix', 'strategy', 'parallelism', 'if', 'uses', 'with', 'oidc', 'permissions', 'placement', 'steps'])
const STEP_KEYS = new Set([
  'name', 'uses', 'run', 'env', 'with', 'always', 'if',
  'timeoutSeconds', 'timeout-minutes', 'retry', 'continueOnError', 'continue-on-error',
])
const SERVICE_KEYS = new Set(['id', 'image', 'env', 'ports', 'command', 'cmd', 'ready', 'options'])

/**
 * Walk a canonical path (`jobs`, 1, `steps`, 3, `uses`) through the document
 * the user typed. Jobs may be a map or a list, so a numeric segment into a map
 * means "the n-th entry" — `normalizePipelineDef` reads maps in that order.
 * Stops at the deepest node it could find: an underline on the step is still
 * better than one on line 1 when the key is spelt `timeout-minutes`.
 */
function locate(root: Node | null | undefined, path: (string | number)[]): Node | null {
  let node: unknown = root
  let found: Node | null = (root as Node) ?? null
  for (const segment of path) {
    let next: unknown = undefined
    if (isSeq(node) && typeof segment === 'number') {
      next = node.items[segment]
    } else if (isMap(node)) {
      if (typeof segment === 'number') {
        next = node.items[segment]?.value
      } else {
        const pair = node.items.find((p) => isScalar(p.key) && p.key.value === segment)
        next = pair?.value ?? (pair ? pair.key : undefined)
      }
    }
    if (next === undefined || next === null) break
    node = next
    found = next as Node
  }
  return found
}

function position(node: Node | null, counter: LineCounter): { line: number | null; col: number | null } {
  const start = node?.range?.[0]
  if (start === undefined) return { line: null, col: null }
  const pos = counter.linePos(start)
  return { line: pos.line, col: pos.col }
}

/** Keys we would silently drop. Reported, never refused — the definition is still valid. */
function unknownKeys(root: Node | null | undefined, counter: LineCounter): SourceIssue[] {
  const out: SourceIssue[] = []
  const flag = (map: unknown, allowed: Set<string>, where: string) => {
    if (!isMap(map)) return
    for (const pair of map.items) {
      if (!isPair(pair) || !isScalar(pair.key)) continue
      const key = String(pair.key.value)
      if (!allowed.has(key)) {
        out.push({ message: `\`${key}\` is not part of a pipeline ${where} and will be ignored`, path: null, ...position(pair.key as Node, counter) })
      }
    }
  }
  flag(root, TOP_KEYS, 'definition')
  if (!isMap(root)) return out
  const jobs = root.get('jobs', true)
  const jobNodes = isMap(jobs) ? jobs.items.map((p) => p.value) : isSeq(jobs) ? jobs.items : []
  for (const job of jobNodes) {
    flag(job, JOB_KEYS, 'job')
    if (!isMap(job)) continue
    const services = job.get('services', true)
    const serviceNodes = isMap(services) ? services.items.map((p) => p.value) : isSeq(services) ? services.items : []
    for (const service of serviceNodes) flag(service, SERVICE_KEYS, 'service')
    const steps = job.get('steps', true)
    if (!isSeq(steps)) continue
    // G9 — `if:` is understood now; a condition that does not parse is a refusal, not a warning
    for (const step of steps.items) flag(step, STEP_KEYS, 'step')
  }
  return out
}

/**
 * GitHub Actions spellings the normalizer understands, said out loud. Somebody
 * arriving from a workflow file writes `runs-on` and `timeout-minutes`; those
 * work, and this tells them what they turned into so the canvas and the YAML
 * we render back (which use our spelling) are not a surprise. Notes, never
 * warnings — nothing here is ignored.
 */
function ghSpellings(root: Node | null | undefined, counter: LineCounter): SourceIssue[] {
  const out: SourceIssue[] = []
  const note = (node: unknown, message: string) => out.push({ message, path: null, ...position(node as Node, counter) })
  const keyOf = (map: unknown, key: string) =>
    isMap(map) ? map.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === key) : undefined
  if (!isMap(root)) return out

  const on = keyOf(root, 'on')
  if (on) note(on.key, '`on` is GitHub Actions spelling — read as `triggers`')
  const triggers = (on ?? keyOf(root, 'triggers'))?.value
  const pr = keyOf(triggers, 'pull_request')
  if (pr) note(pr.key, '`pull_request` — read as `pullRequest`')
  const dispatch = keyOf(triggers, 'workflow_dispatch')
  if (dispatch) note(dispatch.key, '`workflow_dispatch` — nothing to set here: every pipeline can be started by hand with Run build')
  for (const t of [keyOf(triggers, 'push')?.value, (pr ?? keyOf(triggers, 'pullRequest'))?.value]) {
    const ignore = keyOf(t, 'paths-ignore')
    if (ignore) note(ignore.key, '`paths-ignore` — read as `pathsIgnore`')
  }

  const jobs = root.get('jobs', true)
  const jobNodes = isMap(jobs) ? jobs.items.map((p) => p.value) : isSeq(jobs) ? jobs.items : []
  for (const job of jobNodes) {
    if (!isMap(job)) continue
    const runsOn = keyOf(job, 'runs-on')
    if (runsOn) {
      const labels = isSeq(runsOn.value) ? runsOn.value.items.map((i) => (isScalar(i) ? String(i.value) : '')) : []
      note(
        runsOn.key,
        labels[0] === 'self-hosted'
          ? `\`runs-on: [self-hosted${labels.slice(1).map((l) => `, ${l}`).join('')}]\` — read as \`placement\`: runs on one of your own Fleet Agent hosts${labels[1] ? ` tagged “${labels[1]}”` : ''}`
          : '`runs-on` — read as `runsOn`, the image the job runs in (`ubuntu-latest`, `node-20`, …), not a machine',
      )
    }
    const strategy = keyOf(job, 'strategy')
    if (strategy) note(strategy.key, '`strategy.matrix` — read as `matrix`')
    const permissions = keyOf(job, 'permissions')
    if (permissions && isMap(permissions.value) && keyOf(permissions.value, 'id-token')) {
      note(permissions.key, '`permissions: { id-token: write }` — read as `oidc: true`; other permissions mean nothing here')
    }
    const steps = job.get('steps', true)
    if (!isSeq(steps)) continue
    for (const step of steps.items) {
      if (!isMap(step)) continue
      const timeout = keyOf(step, 'timeout-minutes')
      if (timeout) note(timeout.key, `\`timeout-minutes: ${isScalar(timeout.value) ? timeout.value.value : '…'}\` — read as \`timeoutSeconds\` (minutes × 60)`)
      const coe = keyOf(step, 'continue-on-error')
      if (coe) note(coe.key, '`continue-on-error` — read as `continueOnError`')
      const cond = keyOf(step, 'if')
      if (cond && isScalar(cond.value) && /^\s*(\$\{\{\s*)?always\(\)(\s*\}\})?\s*$/.test(String(cond.value.value))) {
        note(cond.key, '`if: always()` — read as `always: true`')
      }
      const uses = keyOf(step, 'uses')
      if (uses && isScalar(uses.value)) {
        const bare = String(uses.value.value).split('@')[0]!
        const builtin = GH_ACTION_BUILTINS[bare]
        if (builtin) note(uses.value, `\`${uses.value.value}\` — read as our built-in \`${builtin}\`; its \`with:\` options are not GitHub's`)
      }
    }
  }
  return out
}

const refuse = (code: string, message: string, issues: SourceIssue[]) =>
  new AppError(code, message, 400, { issues: issues.slice(0, 10) })

/**
 * Parse what the YAML editor sent. Every refusal carries `issues` with a line
 * and column wherever one exists, so the editor can underline it.
 */
export function readPipelineSource(text: string): ParsedSource {
  if (Buffer.byteLength(text, 'utf8') > PIPELINE_SOURCE_MAX_BYTES) {
    throw refuse('pipeline_source_too_large', `Pipeline YAML is larger than ${PIPELINE_SOURCE_MAX_BYTES / 1024} KB`, [])
  }
  const counter = new LineCounter()
  const doc = parseDocument(text, { lineCounter: counter, uniqueKeys: true })
  if (doc.errors.length > 0) {
    const issues = doc.errors.map((err) => ({
      message: err.message.split('\n')[0] ?? err.message,
      path: null,
      line: err.linePos?.[0]?.line ?? null,
      col: err.linePos?.[0]?.col ?? null,
    }))
    throw refuse('invalid_pipeline_yaml', `Pipeline YAML parse error: ${issues[0]!.message}`, issues)
  }

  let definition: PipelineDef
  try {
    definition = normalizePipelineDef(doc.toJS())
  } catch (err) {
    if (err instanceof z.ZodError) {
      const issues = err.errors.map((issue) => ({
        message: issue.message,
        path: issue.path.join('.') || null,
        ...position(locate(doc.contents as Node, issue.path), counter),
      }))
      const first = issues[0]!
      throw refuse(
        'invalid_pipeline_def',
        `Invalid pipeline definition${first.path ? ` at ${first.path}` : ''}: ${first.message}`,
        issues,
      )
    }
    // validateDag: a duplicate id, an unknown need, a cycle — named in the message, no single line
    if (err instanceof AppError) throw refuse(err.code, err.message, [{ message: err.message, path: null, line: null, col: null }])
    throw err
  }

  return {
    definition,
    warnings: unknownKeys(doc.contents as Node, counter),
    spellings: ghSpellings(doc.contents as Node, counter),
  }
}

/**
 * What the editor shows for a stored visual pipeline: the user's own text while
 * it still describes the stored definition, otherwise a fresh rendering.
 */
export function shownSource(stored: { definition?: unknown; source?: unknown }): {
  source: string
  origin: 'yours' | 'generated'
  /** the user's text existed but the definition changed elsewhere since */
  setAside: boolean
} {
  const own = typeof stored.source === 'string' ? stored.source : null
  if (own !== null) {
    const storedCanon = canonicalDefinition(stored.definition)
    let ownCanon: string | null = null
    try {
      ownCanon = stableStringify(readPipelineSource(own).definition)
    } catch {
      ownCanon = null
    }
    if (storedCanon !== null && ownCanon === storedCanon) return { source: own, origin: 'yours', setAside: false }
  }
  return { source: pipelineToYaml(stored.definition), origin: 'generated', setAside: own !== null }
}
