import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { validateDag } from './compile.js'
import { definitionSchema, type StoredTrigger, type TaskSpec, type WorkflowDefinition } from './schemas.js'
import type { WorkflowRow } from './service.js'

/**
 * WORKFLOW_DAG W7 — the code tier.
 *
 * One workflow, two editors. The canvas and this YAML are the SAME object: the
 * DSL is a rendering of `tasks[]` plus the handful of workflow-level settings the
 * graph cannot express, and it round-trips losslessly. That is the whole point —
 * a data engineer reviews a diff in a PR, a beginner drags a box, and neither is
 * working on a copy that drifts from the other.
 *
 * **YAML, not TypeScript.** The plan said "TypeScript or YAML". A TS DSL means
 * EXECUTING the definition to find out what the graph is, which is a code-
 * execution path in the API for every save and every git sync — the thing the
 * whole platform routes through a sandbox everywhere else. YAML is declarative,
 * diffs cleanly, and the structure it produces is already validated by the same
 * zod schema the JSON API uses. A TS authoring library that EMITS this YAML is a
 * package, not an engine change, and can land later without touching this file.
 */

/** Keys are emitted in this order so a diff of two versions reads top-down. */
const KEY_ORDER = [
  'name',
  'description',
  'trigger',
  'catchup',
  'maxParallelTasks',
  'maxActiveRuns',
  'maxActiveRunsPolicy',
  'retries',
  'backoffSeconds',
  'expectedDurationMs',
  'dryRunDefault',
  'tasks',
]

/** The definition a workflow row carries, as the DSL sees it. */
export function definitionOf(row: WorkflowRow, tasks: TaskSpec[]): WorkflowDefinition {
  const trigger = row.trigger as StoredTrigger
  return {
    name: row.name,
    description: row.description,
    // the webhook token is a SECRET the stored trigger carries; it must never be
    // rendered into a definition that is shown, diffed or committed to a repo
    trigger: trigger.type === 'webhook' ? { type: 'webhook' } : trigger,
    tasks,
    maxParallelTasks: row.maxParallelTasks,
    maxActiveRuns: row.maxActiveRuns,
    retries: row.retries,
    backoffSeconds: row.backoffSeconds,
    concurrency: (row.concurrency as WorkflowDefinition['concurrency']) ?? { policy: 'allow', max: 1 },
    catchup: row.catchup,
    expectedDurationMs: row.expectedDurationMs,
    dryRunDefault: row.dryRunDefault,
  }
}

/**
 * Drop everything that equals its default. A 200-line YAML where 160 lines are
 * `onFailure: fail` is not a code tier, it is noise with a syntax highlighter.
 */
function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === undefined || raw === null) continue
    if (Array.isArray(raw) && raw.length === 0) continue
    if (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) continue
    out[key] = prune(raw)
  }
  return out
}

const DEFAULTS: Record<string, unknown> = {
  description: '',
  catchup: false,
  maxParallelTasks: 4,
  maxActiveRuns: 1,
  retries: 0,
  backoffSeconds: 60,
  dryRunDefault: false,
  expectedDurationMs: null,
}

const TASK_DEFAULTS: Record<string, unknown> = { onFailure: 'fail' }

export function toYaml(definition: WorkflowDefinition): string {
  const body: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(definition)) {
    if (key === 'tasks') continue
    if (key === 'concurrency') {
      const policy = (value as { policy?: string } | null)?.policy ?? 'allow'
      if (policy !== 'allow') body.concurrencyPolicy = policy
      continue
    }
    if (DEFAULTS[key] !== undefined && JSON.stringify(DEFAULTS[key]) === JSON.stringify(value)) continue
    if (value === null || value === undefined) continue
    body[key] = value
  }
  body.tasks = definition.tasks.map((task) => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(task)) {
      if (TASK_DEFAULTS[key] !== undefined && TASK_DEFAULTS[key] === value) continue
      out[key] = key === 'run' ? pruneRunDefaults(value) : value
    }
    return prune(out)
  })

  const ordered: Record<string, unknown> = {}
  for (const key of KEY_ORDER) if (key in body) ordered[key] = body[key]
  for (const key of Object.keys(body)) if (!(key in ordered)) ordered[key] = body[key]

  return stringifyYaml(prune(ordered), {
    lineWidth: 0,
    // script bodies are the reason this format exists at all; folding them would
    // change the code, and quoting them would make the diff unreadable
    blockQuote: 'literal',
    indent: 2,
  })
}

/**
 * A script task carries `source`/`prepare` even when both are the defaults, and
 * zod fills them back in on parse. Emitting them would put four lines of noise
 * on every script task in every file and in every version diff.
 */
function pruneRunDefaults(run: unknown): unknown {
  if (!run || typeof run !== 'object') return run
  const out = { ...(run as Record<string, unknown>) }
  if (out.kind !== 'script') return out
  const source = out.source as { type?: string } | undefined
  const prepare = out.prepare as { type?: string } | undefined
  if (!source || source.type === 'inline') delete out.source
  if (!prepare || prepare.type === 'none') delete out.prepare
  return out
}

export interface ParsedSource {
  definition: WorkflowDefinition
  warnings: string[]
}

/**
 * YAML → definition. Every failure mode here is a USER error with a location, so
 * they come back as 400s carrying the path, not as a stack trace: the editor
 * shows them inline.
 */
export function fromYaml(source: string): ParsedSource {
  let raw: unknown
  try {
    raw = parseYaml(source)
  } catch (err) {
    throw errors.badRequest('invalid_yaml', `could not parse YAML: ${(err as Error).message}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw errors.badRequest('invalid_yaml', 'the document must be a mapping with at least `name`, `trigger` and `tasks`')
  }

  const warnings: string[] = []
  const body = { ...(raw as Record<string, unknown>) }

  // `concurrencyPolicy` is the flattened spelling `toYaml` emits — accept the
  // structured form too, so a definition copied out of the JSON API still parses
  if (typeof body.concurrencyPolicy === 'string') {
    body.concurrency = { policy: body.concurrencyPolicy, max: 1 }
    delete body.concurrencyPolicy
  }

  const parsed = definitionSchema.safeParse(body)
  if (!parsed.success) {
    throw errors.badRequest('invalid_definition', formatIssues(parsed.error))
  }

  const issues = validateDag(parsed.data.tasks)
  if (issues.length > 0) {
    throw errors.badRequest(
      'invalid_dag',
      issues.map((i) => (i.taskId ? `${i.taskId}: ${i.message}` : i.message)).join('; '),
    )
  }

  const known = new Set([...Object.keys(definitionSchema.shape), 'concurrencyPolicy'])
  for (const key of Object.keys(raw as object)) {
    if (!known.has(key)) warnings.push(`unknown key "${key}" ignored`)
  }

  return { definition: parsed.data, warnings }
}

const formatIssues = (error: z.ZodError): string =>
  error.issues
    .slice(0, 8)
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : 'document'}: ${i.message}`)
    .join('; ')

/** The YAML of a stored workflow — what `GET /workflows/:id/source` returns. */
export const sourceOf = (row: WorkflowRow, tasks: TaskSpec[]): string => toYaml(definitionOf(row, tasks))

/**
 * A unified diff between two versions' YAML. Rendered here rather than in the
 * browser because the versions API is where both sides already are, and a diff
 * of two 400-line documents is smaller than the documents.
 */
export function unifiedDiff(before: string, after: string, context = 3): string {
  const a = before.split('\n')
  const b = after.split('\n')
  const lcs = longestCommonSubsequence(a, b)

  type Edit = { kind: ' ' | '-' | '+'; line: string }
  const edits: Edit[] = []
  let i = 0
  let j = 0
  for (const [ai, bj] of lcs) {
    while (i < ai) edits.push({ kind: '-', line: a[i++]! })
    while (j < bj) edits.push({ kind: '+', line: b[j++]! })
    edits.push({ kind: ' ', line: a[i]! })
    i++
    j++
  }
  while (i < a.length) edits.push({ kind: '-', line: a[i++]! })
  while (j < b.length) edits.push({ kind: '+', line: b[j++]! })

  // collapse runs of unchanged lines longer than 2×context
  const out: string[] = []
  let run = 0
  for (let k = 0; k < edits.length; k++) {
    const edit = edits[k]!
    if (edit.kind === ' ') {
      run++
      const nextChange = edits.findIndex((e, idx) => idx > k && e.kind !== ' ')
      const nearChange = nextChange !== -1 && nextChange - k <= context
      if (run > context && !nearChange) {
        if (out[out.length - 1] !== '…') out.push('…')
        continue
      }
    } else {
      run = 0
    }
    out.push(`${edit.kind}${edit.line}`)
  }
  return out.join('\n')
}

/** Indices of the common lines, classic O(n·m) LCS — definitions are hundreds of lines, not millions. */
function longestCommonSubsequence(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length
  const m = b.length
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const out: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j])
      i++
      j++
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i++
    } else {
      j++
    }
  }
  return out
}
