import { validateDag } from './compile.js'
import { fromYaml } from './dsl.js'
import { TASK_ID_RE, type TaskSpec, type TriggerInput, type WorkflowDefinition } from './schemas.js'
import { PLACEHOLDER_ID } from './workflow-templates.js'

/**
 * WORKFLOW_DAG W7 — importers.
 *
 * Best-effort translation of an Airflow DAG or a Prefect flow into this engine's
 * graph. Deliberately a TEXT parse, not an execution: importing someone's DAG
 * file must not mean running their Python in our API, and the 80% of a migration
 * that is mechanical (task ids, dependencies, schedule, retries) is all visible
 * in the source.
 *
 * The output is a DRAFT. Every operator that does not map cleanly becomes a
 * clearly-named stub task plus a warning, because an import that silently drops
 * a step is worse than one that says "I could not translate this".
 */

export interface ImportResult {
  definition: WorkflowDefinition
  warnings: string[]
  /** how many source tasks were recognised vs. stubbed */
  stats: { tasks: number; stubs: number; edges: number }
}

const sanitizeId = (raw: string): string => {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z0-9]+/, '')
  const id = (cleaned || 'task').slice(0, 64)
  return TASK_ID_RE.test(id) ? id : `t_${id}`.slice(0, 64)
}

const stubTask = (id: string, name: string, note: string): TaskSpec => ({
  id,
  name,
  needs: [],
  onFailure: 'fail',
  run: {
    kind: 'script',
    language: 'python',
    memoryMb: 256,
    source: { type: 'inline' },
    prepare: { type: 'none' },
    // a stub that does nothing but says what it replaced: the operator is
    // recorded in the code so nobody has to diff against the original file
    code: `# TODO: ${note}\nresult = rows`,
  },
})

// ── Airflow ───────────────────────────────────────────────────────────────────

const OPERATOR_RE = /(?:^|\n)\s*(?:([A-Za-z_][\w]*)\s*=\s*)?([A-Za-z_][\w.]*Operator|EmptyOperator|DummyOperator)\s*\(/g
const TASK_ID_KW_RE = /task_id\s*=\s*["']([^"']+)["']/
const DECORATED_TASK_RE = /@task(?:\([^)]*\))?\s*\ndef\s+([A-Za-z_][\w]*)\s*\(/g

export function importAirflow(source: string, fallbackName?: string): ImportResult {
  const warnings: string[] = []
  const tasks: TaskSpec[] = []
  const seen = new Set<string>()

  const name =
    fallbackName ??
    matchOne(source, /(?:dag_id\s*=\s*|DAG\s*\(\s*)["']([^"']+)["']/) ??
    matchOne(source, /@dag\([^)]*dag_id\s*=\s*["']([^"']+)["']/) ??
    'Imported DAG'

  const description = matchOne(source, /description\s*=\s*["']([^"']*)["']/) ?? ''
  const trigger = airflowTrigger(source, warnings)
  const catchup = /catchup\s*=\s*True/.test(source)
  const retries = Number(matchOne(source, /["']retries["']\s*:\s*(\d+)/) ?? matchOne(source, /\bretries\s*=\s*(\d+)/) ?? 0)

  // classic operators
  for (const match of source.matchAll(OPERATOR_RE)) {
    const varName = match[1]
    const operator = match[2]!
    const call = readCall(source, match.index! + match[0].length - 1)
    const taskId = sanitizeId(TASK_ID_KW_RE.exec(call)?.[1] ?? varName ?? operator)
    if (seen.has(taskId)) continue
    seen.add(taskId)
    tasks.push(airflowTask(taskId, operator, call, warnings))
    // the python variable is what `>>` refers to; remember the mapping
    if (varName && varName !== taskId) aliases.set(varName, taskId)
  }

  // TaskFlow `@task`-decorated functions
  for (const match of source.matchAll(DECORATED_TASK_RE)) {
    const fn = match[1]!
    const taskId = sanitizeId(fn)
    if (seen.has(taskId)) continue
    seen.add(taskId)
    tasks.push({
      ...stubTask(taskId, fn, `TaskFlow @task "${fn}" — paste the function body here`),
    })
    warnings.push(`@task "${fn}" became a stub: the function body is Python we do not execute at import time`)
  }

  if (tasks.length === 0) {
    warnings.push('no operators or @task functions found — check that this is an Airflow DAG file')
    tasks.push(stubTask('imported', 'Imported', 'nothing recognisable was found in the source'))
  }

  const edges = applyAirflowDependencies(source, tasks, warnings)
  const stubs = tasks.filter((t) => t.run.kind === 'script' && t.run.code.startsWith('# TODO:')).length
  aliases.clear()

  const definition: WorkflowDefinition = {
    name,
    description,
    trigger,
    tasks,
    maxParallelTasks: 4,
    maxActiveRuns: 1,
    retries: Math.min(5, retries),
    backoffSeconds: 60,
    concurrency: { policy: 'allow', max: 1 },
    catchup,
    expectedDurationMs: null,
    dryRunDefault: false,
  }
  finalize(definition, warnings)
  return { definition, warnings, stats: { tasks: tasks.length, stubs, edges } }
}

/** python variable name → task id, for `a >> b` resolution */
const aliases = new Map<string, string>()

function airflowTask(taskId: string, operator: string, call: string, warnings: string[]): TaskSpec {
  const base = { id: taskId, name: taskId, needs: [], onFailure: 'fail' as const }
  const short = operator.split('.').pop() ?? operator

  if (short === 'EmptyOperator' || short === 'DummyOperator') {
    return { ...base, run: { kind: 'script', language: 'python', memoryMb: 128, code: 'result = rows', source: { type: 'inline' }, prepare: { type: 'none' } } }
  }
  if (/SQL|Postgres|MySql|Snowflake|BigQuery/i.test(short)) {
    const sql = matchOne(call, /sql\s*=\s*["']{1,3}([\s\S]*?)["']{1,3}\s*[,)]/) ?? 'select 1'
    warnings.push(`${taskId}: ${short} became a sql_transform — pick the data source it should run against`)
    return {
      ...base,
      run: {
        kind: 'sql_transform',
        sourceId: PLACEHOLDER_ID,
        sql: sql.trim().slice(0, 20_000),
        materialize: { type: 'dataset', batchRows: 5000, maxRows: 50_000_000 },
      },
    }
  }
  if (short === 'BashOperator') {
    const command = matchOne(call, /bash_command\s*=\s*["']{1,3}([\s\S]*?)["']{1,3}\s*[,)]/) ?? ''
    warnings.push(
      `${taskId}: BashOperator became a stub — a shell command needs a node or container executor, which is a deliberate choice, not an import default`,
    )
    return stubTask(taskId, taskId, `BashOperator ran: ${command.trim().slice(0, 500)}`)
  }
  if (/Http/i.test(short)) {
    warnings.push(`${taskId}: ${short} became a stub — point it at an HTTP connector to make it a query task`)
    return stubTask(taskId, taskId, `${short}: configure an HTTP data source for ${call.slice(0, 200)}`)
  }
  if (/Python/i.test(short)) {
    const callable = matchOne(call, /python_callable\s*=\s*([A-Za-z_][\w.]*)/)
    return stubTask(taskId, taskId, `PythonOperator called ${callable ?? 'a python function'} — paste its body here`)
  }
  warnings.push(`${taskId}: ${short} has no equivalent here and became a stub`)
  return stubTask(taskId, taskId, `${short} — no direct equivalent`)
}

function airflowTrigger(source: string, warnings: string[]): TriggerInput {
  const raw =
    matchOne(source, /schedule(?:_interval)?\s*=\s*["']([^"']+)["']/) ??
    matchOne(source, /schedule(?:_interval)?\s*=\s*(None)/)
  if (!raw || raw === 'None') {
    warnings.push('the DAG has no schedule — imported as a webhook trigger, change it if that is wrong')
    return { type: 'webhook' }
  }
  const presets: Record<string, string> = {
    '@hourly': '0 * * * *',
    '@daily': '0 0 * * *',
    '@midnight': '0 0 * * *',
    '@weekly': '0 0 * * 0',
    '@monthly': '0 0 1 * *',
    '@yearly': '0 0 1 1 *',
    '@annually': '0 0 1 1 *',
  }
  const cron = presets[raw] ?? raw
  if (!/^[\d*/,\-\s?LW#]+$/.test(cron)) {
    warnings.push(`schedule "${raw}" is not a cron expression we can read — imported as a daily schedule`)
    return { type: 'schedule', cron: '0 0 * * *', timezone: 'UTC' }
  }
  return { type: 'schedule', cron, timezone: 'UTC' }
}

/**
 * `a >> b`, `a >> [b, c]`, `[a, b] >> c` and `chain(a, b, c)`. `<<` is the same
 * relation read backwards, which is worth handling: half of every real DAG file
 * uses it at least once.
 */
function applyAirflowDependencies(source: string, tasks: TaskSpec[], warnings: string[]): number {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const resolve = (token: string): string[] => {
    const cleaned = token.trim().replace(/^\[|\]$/g, '')
    return cleaned
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => aliases.get(part) ?? sanitizeId(part))
      .filter((id) => byId.has(id))
  }

  let edges = 0
  const link = (from: string[], to: string[]) => {
    for (const downstream of to) {
      const task = byId.get(downstream)
      if (!task) continue
      for (const upstream of from) {
        if (upstream === downstream || task.needs.includes(upstream)) continue
        task.needs.push(upstream)
        edges++
      }
    }
  }

  // one statement may chain several: a >> b >> c
  for (const line of source.split('\n')) {
    if (!line.includes('>>') && !line.includes('<<')) continue
    if (line.trim().startsWith('#')) continue
    const reversed = line.includes('<<') && !line.includes('>>')
    const parts = line.split(reversed ? '<<' : '>>').map((p) => p.trim())
    if (parts.length < 2) continue
    const groups = parts.map(resolve)
    for (let i = 0; i < groups.length - 1; i++) {
      const a = groups[i]!
      const b = groups[i + 1]!
      if (reversed) link(b, a)
      else link(a, b)
    }
  }

  for (const match of source.matchAll(/chain\(([^)]*)\)/g)) {
    const groups = match[1]!.split(',').map((p) => resolve(p))
    for (let i = 0; i < groups.length - 1; i++) link(groups[i]!, groups[i + 1]!)
  }

  if (edges === 0 && tasks.length > 1) {
    warnings.push(
      'no dependencies were recognised — every task will run in parallel; wire them on the canvas before enabling',
    )
  }
  return edges
}

// ── Prefect ───────────────────────────────────────────────────────────────────

const PREFECT_TASK_RE = /@task(?:\([^)]*\))?\s*\ndef\s+([A-Za-z_][\w]*)\s*\(/g
const PREFECT_FLOW_RE = /@flow(?:\([^)]*\))?\s*\ndef\s+([A-Za-z_][\w]*)\s*\(/g

/**
 * Prefect flows encode their dependencies in ordinary Python control flow — a
 * task's inputs are the return values of other tasks — so there is no honest
 * static edge extraction. The import therefore produces the tasks in source
 * order as a CHAIN and says so, which is both the common case and the one shape
 * that cannot silently run things in the wrong order.
 */
export function importPrefect(source: string, fallbackName?: string): ImportResult {
  const warnings: string[] = []
  const tasks: TaskSpec[] = []

  const flowName = PREFECT_FLOW_RE.exec(source)?.[1]
  PREFECT_FLOW_RE.lastIndex = 0
  const name =
    fallbackName ?? matchOne(source, /@flow\([^)]*name\s*=\s*["']([^"']+)["']/) ?? flowName ?? 'Imported flow'

  const seen = new Set<string>()
  for (const match of source.matchAll(PREFECT_TASK_RE)) {
    const fn = match[1]!
    const id = sanitizeId(fn)
    if (seen.has(id)) continue
    seen.add(id)
    tasks.push(stubTask(id, fn, `Prefect @task "${fn}" — paste the function body here`))
  }

  if (tasks.length === 0) {
    warnings.push('no @task functions found — check that this is a Prefect flow file')
    tasks.push(stubTask('imported', 'Imported', 'nothing recognisable was found in the source'))
  } else {
    // chain them in source order
    for (let i = 1; i < tasks.length; i++) tasks[i]!.needs = [tasks[i - 1]!.id]
    warnings.push(
      `${tasks.length} task${tasks.length === 1 ? '' : 's'} imported as a chain in source order — Prefect encodes dependencies in Python control flow, so re-wire anything that should run in parallel`,
    )
  }
  warnings.push('task bodies are stubs: Prefect task code is Python we do not execute at import time')

  const interval = matchOne(source, /interval\s*=\s*(?:timedelta\()?\s*(?:seconds\s*=\s*)?(\d+)/)
  const cron = matchOne(source, /cron\s*=\s*["']([^"']+)["']/)
  const trigger: TriggerInput = cron
    ? { type: 'schedule', cron, timezone: 'UTC' }
    : interval
      ? { type: 'interval', everySeconds: Math.min(86_400, Math.max(5, Number(interval))) }
      : { type: 'webhook' }
  if (!cron && !interval) warnings.push('no deployment schedule found — imported as a webhook trigger')

  const definition: WorkflowDefinition = {
    name,
    description: '',
    trigger,
    tasks,
    maxParallelTasks: 4,
    maxActiveRuns: 1,
    retries: 0,
    backoffSeconds: 60,
    concurrency: { policy: 'allow', max: 1 },
    catchup: false,
    expectedDurationMs: null,
    dryRunDefault: false,
  }
  finalize(definition, warnings)
  return {
    definition,
    warnings,
    stats: { tasks: tasks.length, stubs: tasks.length, edges: Math.max(0, tasks.length - 1) },
  }
}

// ── shared ────────────────────────────────────────────────────────────────────

export function importYaml(source: string, fallbackName?: string): ImportResult {
  const { definition, warnings } = fromYaml(source)
  if (fallbackName) definition.name = fallbackName
  return {
    definition,
    warnings,
    stats: {
      tasks: definition.tasks.length,
      stubs: 0,
      edges: definition.tasks.reduce((sum, t) => sum + t.needs.length, 0),
    },
  }
}

/**
 * Last line of defence: an import must never produce a graph the engine would
 * reject at save time. A cycle the source file happened to contain becomes a
 * dropped edge plus a warning — the operator can re-add it once they have
 * decided which direction they meant.
 */
function finalize(definition: WorkflowDefinition, warnings: string[]): void {
  const issues = validateDag(definition.tasks)
  if (issues.length === 0) return
  const cycle = issues.find((i) => i.message.startsWith('cycle detected'))
  if (cycle) {
    for (const task of definition.tasks) task.needs = []
    warnings.push(`${cycle.message} — every dependency was dropped so the import is at least valid; re-wire it`)
    return
  }
  warnings.push(...issues.map((i) => (i.taskId ? `${i.taskId}: ${i.message}` : i.message)))
}

const matchOne = (source: string, re: RegExp): string | null => re.exec(source)?.[1] ?? null

/** Read a balanced `(...)` starting at `open`, so nested calls do not truncate the match. */
function readCall(source: string, open: number): string {
  let depth = 0
  for (let i = open; i < source.length && i < open + 20_000; i++) {
    const ch = source[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  return source.slice(open, open + 2000)
}
