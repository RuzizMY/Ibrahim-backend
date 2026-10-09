import { errors } from '../../lib/errors.js'
import {
  MAX_TASKS_PER_WORKFLOW,
  tasksSchema,
  type TaskSpec,
  type WorkflowAction,
  type WorkflowSource,
  type WorkflowTransform,
} from './schemas.js'
import type { WorkflowRow } from './service.js'
import { sqlExecIssues } from './sql-exec.js'

/**
 * WORKFLOW_DAG W1 — the compiler.
 *
 * Ground rule "no second engine": there is exactly one execution shape, the
 * task DAG. A row with `tasks = null` is COMPILED here into the three-task line
 * `source → transform → action` at load time. Nothing is migrated, nothing is
 * rewritten in the database, and the legacy API fields keep their meaning.
 *
 * The compiled ids are literally `source`/`transform`/`action`, which is what
 * keeps the run `steps` rollup byte-compatible with every view written before
 * the DAG existed.
 */

export const LEGACY_TASK_IDS = ['source', 'transform', 'action'] as const

export interface DagIssue {
  taskId?: string
  message: string
}

/** Legacy trio → tasks[]. Returns null when the row carries no runnable step. */
export function compileLegacy(
  source: WorkflowSource,
  transform: WorkflowTransform | null,
  action: WorkflowAction | null,
): TaskSpec[] {
  const tasks: TaskSpec[] = []
  let prev: string | null = null

  if (source.type !== 'none') {
    tasks.push({
      id: 'source',
      name: 'Source',
      needs: [],
      run:
        source.type === 'saved_search'
          ? { kind: 'saved-search', savedSearchId: source.savedSearchId }
          : { kind: 'query', sourceId: source.sourceId, query: source.query },
      onFailure: 'fail',
    })
    prev = 'source'
  }

  if (transform) {
    tasks.push({
      id: 'transform',
      name: 'Transform',
      needs: prev ? [prev] : [],
      run: {
        kind: 'script',
        language: transform.language,
        code: transform.code,
        memoryMb: transform.memoryMb ?? 256,
        source: { type: 'inline' },
        prepare: { type: 'none' },
      },
      timeoutMs: transform.timeoutMs ?? 30_000,
      onFailure: 'fail',
    })
    prev = 'transform'
  }

  if (action) {
    tasks.push({
      id: 'action',
      name: 'Action',
      needs: prev ? [prev] : [],
      run: { kind: 'action', action },
      onFailure: 'fail',
    })
  }

  return tasks
}

/**
 * The single entry point every execution path uses. Stored `tasks` win; when
 * absent the legacy trio is compiled. Throws a 400-shaped error if neither
 * yields a runnable graph — an unreachable state for rows written through the
 * API, but the runner must not crash on hand-edited data either.
 */
export function compileWorkflow(row: WorkflowRow): TaskSpec[] {
  const stored = row.tasks as unknown
  if (Array.isArray(stored) && stored.length > 0) {
    const parsed = tasksSchema.safeParse(stored)
    if (!parsed.success) {
      throw errors.badRequest(
        'invalid_tasks',
        `stored tasks are not a valid DAG: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      )
    }
    assertValidDag(parsed.data)
    return parsed.data
  }
  const tasks = compileLegacy(
    row.source as WorkflowSource,
    row.transform as WorkflowTransform | null,
    (row.action as WorkflowAction | null) ?? null,
  )
  if (tasks.length === 0) {
    throw errors.badRequest('empty_workflow', 'workflow has no runnable step: add an action or a task')
  }
  return tasks
}

/**
 * Structural validation. Returns every problem at once — the builder shows them
 * as a list, so failing on the first one would make fixing a graph a guessing
 * game.
 */
export function validateDag(tasks: TaskSpec[], opts: { selfWorkflowId?: string } = {}): DagIssue[] {
  const issues: DagIssue[] = []
  if (tasks.length === 0) return [{ message: 'a workflow needs at least one task' }]
  if (tasks.length > MAX_TASKS_PER_WORKFLOW) {
    issues.push({ message: `too many tasks: ${tasks.length} (max ${MAX_TASKS_PER_WORKFLOW})` })
  }

  const seen = new Set<string>()
  let duplicates = false
  for (const task of tasks) {
    if (seen.has(task.id)) {
      issues.push({ taskId: task.id, message: `duplicate task id "${task.id}"` })
      duplicates = true
    }
    seen.add(task.id)
  }

  for (const task of tasks) {
    const needSeen = new Set<string>()
    for (const need of task.needs) {
      if (need === task.id) issues.push({ taskId: task.id, message: `task "${task.id}" depends on itself` })
      else if (!seen.has(need)) {
        issues.push({ taskId: task.id, message: `task "${task.id}" needs unknown task "${need}"` })
      }
      if (needSeen.has(need)) issues.push({ taskId: task.id, message: `task "${task.id}" lists "${need}" twice` })
      needSeen.add(need)
    }
  }

  // W4: a mapped task fans out over an UPSTREAM's output, so the source has to be
  // a task it actually waits for — mapping over a task that runs in parallel with
  // it would read whatever happened to be there, which is a race, not a feature.
  for (const task of tasks) {
    if (!task.mapOver) continue
    const from = task.mapOver.from ?? (task.needs.length === 1 ? task.needs[0] : undefined)
    if (!from) {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" maps over its upstream but has ${task.needs.length} of them — set mapOver.from`,
      })
      continue
    }
    if (!seen.has(from)) {
      issues.push({ taskId: task.id, message: `task "${task.id}" maps over unknown task "${from}"` })
    } else if (!task.needs.includes(from)) {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" maps over "${from}" but does not depend on it — add it to needs`,
      })
    }
  }

  // W5: `container` has no in-process implementation, so an inline one would only
  // fail at run time. Caught here instead, where the builder can show it.
  for (const task of tasks) {
    if (task.run.kind === 'container' && (task.executor?.kind ?? 'docker') === 'inline') {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" runs a container — give it a docker or k8sJob executor`,
      })
    }
    // A file script has no code to sandbox: it only means anything on a target
    // that has the file. An inline executor would look configured and never run.
    if (task.run.kind === 'script' && task.run.source?.type === 'file') {
      if ((task.executor?.kind ?? 'inline') === 'inline') {
        issues.push({
          taskId: task.id,
          message: `task "${task.id}" runs a script from a path — give it a node, docker or k8sJob executor, since only those have a filesystem to find it on`,
        })
      }
    } else if (task.run.kind === 'script' && task.run.code.trim().length === 0) {
      issues.push({ taskId: task.id, message: `task "${task.id}" has no code` })
    }

    if (task.run.kind === 'sql_exec') {
      for (const issue of sqlExecIssues(task.run.sql)) {
        issues.push({ taskId: task.id, message: `task "${task.id}": ${issue}` })
      }
    }

    if (task.executor?.kind === 'node' && task.run.kind !== 'script') {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" targets a node but is a ${task.run.kind} task — the node executor runs scripts`,
      })
    }

    // Spark is an orchestrated submit, not a workflow task process. The chosen
    // Spark provider decides where the driver/executors run.
    if (task.run.kind === 'spark') {
      if (task.executor && task.executor.kind !== 'inline') {
        issues.push({
          taskId: task.id,
          message: `task "${task.id}" submits Spark through a provider — remove its workflow executor`,
        })
      }
      if (task.run.application === 'sql') {
        if (!task.run.code?.trim() && !task.run.mainFile?.trim()) {
          issues.push({ taskId: task.id, message: `task "${task.id}" needs Spark SQL code or a SQL application file` })
        }
      } else {
        if (!task.run.mainFile?.trim()) {
          issues.push({ taskId: task.id, message: `task "${task.id}" needs a PySpark/JAR file URI` })
        }
        if (task.run.application === 'jar' && !task.run.mainClass?.trim()) {
          issues.push({ taskId: task.id, message: `task "${task.id}" needs a main class for the JAR application` })
        }
      }
      if (task.run.input.type === 'upstream_ref') {
        if (!seen.has(task.run.input.taskId)) {
          issues.push({ taskId: task.id, message: `task "${task.id}" reads unknown upstream ref "${task.run.input.taskId}"` })
        } else if (!task.needs.includes(task.run.input.taskId)) {
          issues.push({
            taskId: task.id,
            message: `task "${task.id}" reads upstream ref "${task.run.input.taskId}" but does not depend on it — add it to needs`,
          })
        }
      }
      if (task.run.output.type === 'dataset_version' && !task.run.output.datasetId && !task.run.output.uri) {
        issues.push({
          taskId: task.id,
          message: `task "${task.id}" writes a dataset version — set a dataset id or an output object URI`,
        })
      }
      if (task.run.output.type === 'batch_prediction' && !task.run.output.uri) {
        issues.push({
          taskId: task.id,
          message: `task "${task.id}" writes batch predictions — set an output URI for prediction artifacts`,
        })
      }
    }

    // A model task holds a vaulted provider credential and reads the workspace's
    // assistant policy. Shipping it to a host would mean shipping the API key
    // with it — the same boundary that keeps sensors and subworkflows inline.
    if (task.run.kind === 'model') {
      if (task.executor && task.executor.kind !== 'inline') {
        issues.push({
          taskId: task.id,
          message: `task "${task.id}" calls a model and always runs inline — remove its executor`,
        })
      }
      if (task.run.prompt.trim().length === 0) {
        issues.push({ taskId: task.id, message: `task "${task.id}" has no prompt` })
      }
    }

    // W6: a sensor and a subworkflow ORCHESTRATE — they poll our own database and
    // our own queue. Shipping one to a remote host would mean shipping platform
    // credentials with it, which is the boundary the node executor exists to keep.
    if ((task.run.kind === 'sensor' || task.run.kind === 'subworkflow') && task.executor && task.executor.kind !== 'inline') {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" is a ${task.run.kind} and always runs inline — remove its executor`,
      })
    }

    // W6: a workflow that calls itself is a loop, not a call. The runner catches
    // longer cycles by ancestry at run time; this catches the obvious one where
    // an operator can still read the message.
    if (task.run.kind === 'subworkflow' && opts.selfWorkflowId && task.run.workflowId === opts.selfWorkflowId) {
      issues.push({
        taskId: task.id,
        message: `task "${task.id}" calls this same workflow — that is a loop, not a subworkflow`,
      })
    }

    // W6: a sensor whose timeout is shorter than one poke can never poke twice,
    // which is a config bug that only shows up as a mysterious single-attempt fail
    if (task.run.kind === 'sensor' && task.run.timeoutSeconds < task.run.pokeSeconds) {
      issues.push({
        taskId: task.id,
        message: `sensor "${task.id}" times out after ${task.run.timeoutSeconds}s but pokes every ${task.run.pokeSeconds}s — it would only ever check once`,
      })
    }
  }

  // Kahn: whatever never reaches in-degree 0 sits on (or downstream of) a cycle.
  // Skipped when ids collide — the graph is keyed by id, so "cycle" would be a
  // misleading second symptom of the duplicate already reported above.
  const settledIds = duplicates ? [] : topoOrder(tasks).flat()
  if (!duplicates && settledIds.length !== tasks.length) {
    const settled = new Set(settledIds)
    const stuck = tasks.filter((t) => !settled.has(t.id)).map((t) => t.id)
    issues.push({ message: `cycle detected — these tasks can never become ready: ${stuck.join(', ')}` })
  }

  return issues
}

export function assertValidDag(tasks: TaskSpec[]): void {
  const issues = validateDag(tasks)
  if (issues.length > 0) {
    throw errors.badRequest(
      'invalid_dag',
      issues.map((i) => (i.taskId ? `${i.taskId}: ${i.message}` : i.message)).join('; '),
    )
  }
}

/**
 * Topological LEVELS, not a flat order: level N is the set of tasks that can run
 * concurrently once level N-1 finished. The builder draws these as columns and
 * the validate endpoint returns them, so "what runs in parallel" is answerable
 * before a single run exists. Truncated when a cycle blocks progress.
 */
export function topoOrder(tasks: TaskSpec[]): string[][] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const remaining = new Map(tasks.map((t) => [t.id, t.needs.filter((n) => byId.has(n) && n !== t.id).length]))
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    for (const need of task.needs) {
      if (!byId.has(need) || need === task.id) continue
      dependents.set(need, [...(dependents.get(need) ?? []), task.id])
    }
  }

  const levels: string[][] = []
  let frontier = tasks.filter((t) => (remaining.get(t.id) ?? 0) === 0).map((t) => t.id)
  const done = new Set<string>()
  while (frontier.length > 0) {
    levels.push(frontier)
    const next: string[] = []
    for (const id of frontier) {
      done.add(id)
      for (const dep of dependents.get(id) ?? []) {
        const left = (remaining.get(dep) ?? 0) - 1
        remaining.set(dep, left)
        if (left === 0 && !done.has(dep)) next.push(dep)
      }
    }
    frontier = [...new Set(next)]
  }
  return levels
}

/** Tasks nothing depends on — their outputs are the run's output. */
export function leafTaskIds(tasks: TaskSpec[]): string[] {
  const needed = new Set(tasks.flatMap((t) => t.needs))
  return tasks.filter((t) => !needed.has(t.id)).map((t) => t.id)
}

/** Every task reachable downstream of `from`, `from` included. */
export function descendantsOf(tasks: TaskSpec[], from: string[]): Set<string> {
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    for (const need of task.needs) dependents.set(need, [...(dependents.get(need) ?? []), task.id])
  }
  const out = new Set<string>()
  const stack = [...from]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (out.has(id)) continue
    out.add(id)
    for (const dep of dependents.get(id) ?? []) stack.push(dep)
  }
  return out
}
