import { SandboxError } from '../sandbox/index.js'
import { runTask, type TaskContext, type TaskResult } from '../tasks/index.js'
import { TaskTimeoutError, type Executor } from './types.js'

/**
 * WORKFLOW_DAG W1 — the inline executor: run the task in this worker process.
 * Still the default, and still what every glue task should use; W5's node /
 * k8sJob / docker executors implement the same interface beside it.
 */
export const inlineExecutor: Executor = {
  kind: 'inline',
  async run(ctx: TaskContext): Promise<TaskResult> {
    if (ctx.spec.run.kind === 'container') {
      throw new Error(
        `"${ctx.spec.id}" is a container task — this process is not a container runtime. ` +
          'Give it a docker or k8sJob executor.',
      )
    }
    // The sandboxes enforce their own wall clock (and kill the isolate/process);
    // query and action tasks are network calls that only honour the signal, so
    // the timeout is raced here rather than left to the driver.
    if (ctx.spec.run.kind === 'script') return runTask(ctx)

    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        runTask(ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TaskTimeoutError(ctx.timeoutMs)), ctx.timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  },
}

export { SandboxError, TaskTimeoutError }
export type { Executor }
