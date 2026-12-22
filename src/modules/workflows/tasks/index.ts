import type { DataRef } from '../dataref.js'
import type { LogicalInterval } from '../intervals.js'
import type { TaskSpec } from '../schemas.js'
import type { WorkflowRow } from '../service.js'
import { runActionTask } from './action.js'
import { runModelTask } from './model.js'
import { runQueryTask } from './query.js'
import { runScriptTask } from './script.js'
import { runSensorTask } from './sensor.js'
import { runSqlExecTask } from './sql-exec.js'
import { runSqlTransformTask } from './sql-transform.js'
import { runSparkTask } from './spark.js'
import { runSubworkflowTask } from './subworkflow.js'

/**
 * WORKFLOW_DAG W1 — task-kind dispatch.
 *
 * The runner knows about the graph; it knows nothing about what a task *is*.
 * Everything a kind needs arrives on TaskContext, and everything it produces
 * leaves on TaskResult, which is what lets W5 move a kind onto another executor
 * without touching the scheduler.
 */

export interface TaskContext {
  workspaceId: string
  workflow: WorkflowRow
  runId: string
  spec: TaskSpec
  /** 1-based attempt number */
  attempt: number
  /** W4 — this instance's index when the task is mapped; null when it is not */
  mapIndex: number | null
  /** W4 — the item this instance was fanned out over */
  item: unknown
  dryRun: boolean
  /** upstream outputs keyed by task id */
  inputs: Record<string, unknown>
  /** W3 — upstream outputs that live in object storage, keyed by task id */
  inputRefs: Record<string, DataRef>
  /** upstream outputs flattened into a row list — what `script` sees as `rows` */
  rows: unknown[]
  /** the single upstream output when there is exactly one, else the input map */
  input: unknown
  trigger: string
  runStartedAt: string
  /**
   * W6 — the window of data this run is responsible for. Null when the trigger
   * has no schedule to derive one from (webhook/alert/manual): a task that needs
   * an interval must say so rather than silently process "now".
   */
  interval: LogicalInterval | null
  /** webhook/alert payload carried by the run */
  payload: unknown
  timeoutMs: number
  log: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
  signal: AbortSignal
  /**
   * W6 — run `fn` holding this task's pool slot, releasing it afterwards. Only
   * a sensor uses it: every other kind holds its slot for the whole task, but a
   * sensor that held one while sleeping would be a throttle nobody can see.
   */
  withPoolSlot?: <T>(fn: () => Promise<T>) => Promise<T>
}

export interface TaskResult {
  output: unknown
  /**
   * W3 — the task produced its output as a dataset rather than a value. The
   * runner writes it to `output_ref` instead of re-spilling `output`.
   */
  outputRef?: DataRef
  /** rendered payload / delivery detail — surfaced on the step and the task run */
  preview?: Record<string, unknown>
  /** rows produced (query) or consumed (everything else) — the step rollup summary */
  rowCount?: number
  /** dry run stopped short of a side effect: recorded `skipped`, treated as pass-through */
  dryRunSkipped?: boolean
  /**
   * W6 — the task decided it does not apply (a sensor that timed out with
   * `onTimeout: skip`). Unlike `dryRunSkipped` the skip PROPAGATES: the branch
   * below a sensor that never fired has nothing to do either.
   */
  skipped?: boolean
}

export type TaskKind = TaskSpec['run']['kind']

export const TASK_KINDS: TaskKind[] = [
  'script',
  'query',
  'saved-search',
  'sql_transform',
  'sql_exec',
  'container',
  'spark',
  'action',
  'sensor',
  'subworkflow',
  'model',
]

/** W6 — kinds that spend their time WAITING rather than working. */
export const WAITING_TASK_KINDS: TaskKind[] = ['sensor', 'subworkflow']

export const isWaitingKind = (kind: TaskKind): boolean => WAITING_TASK_KINDS.includes(kind)

export function runTask(ctx: TaskContext): Promise<TaskResult> {
  switch (ctx.spec.run.kind) {
    case 'query':
    case 'saved-search':
      return runQueryTask(ctx)
    case 'script':
      return runScriptTask(ctx)
    case 'sql_transform':
      return runSqlTransformTask(ctx)
    case 'sql_exec':
      return runSqlExecTask(ctx)
    case 'container':
      // W5: a container has no in-process implementation — the executor that
      // routed here is the one that runs images, and it never calls runTask
      throw new Error(`container task "${ctx.spec.id}" needs a docker or k8sJob executor`)
    case 'spark':
      return runSparkTask(ctx)
    case 'sensor':
      return runSensorTask(ctx)
    case 'subworkflow':
      return runSubworkflowTask(ctx)
    case 'action':
      return runActionTask(ctx)
    case 'model':
      return runModelTask(ctx)
  }
}
