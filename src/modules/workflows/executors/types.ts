import type { ExecutorRef } from '../schemas.js'
import type { TaskContext, TaskResult } from '../tasks/index.js'

/**
 * WORKFLOW_DAG W5 — the executor seam.
 *
 * The scheduler decides WHEN a task runs and WHAT it is; an executor decides
 * WHERE. Everything an executor may know arrives on TaskContext, and everything
 * it produces leaves on TaskResult — which is what lets a task move from this
 * process to a k8s node without the scheduler learning a thing.
 */
export interface Executor {
  kind: ExecutorRef['kind']
  run(ctx: TaskContext, ref: ExecutorRef): Promise<TaskResult>
}

export class TaskTimeoutError extends Error {
  constructor(ms: number) {
    super(`task timed out after ${ms}ms`)
    this.name = 'TaskTimeoutError'
  }
}
