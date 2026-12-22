import { config } from '../../../config.js'
import {
  DatasetWriter,
  asDataRef,
  envelope,
  readDataset,
  s3Available,
  type DataRef,
} from '../dataref.js'
import { runTransform } from '../sandbox/index.js'
import type { SandboxBridge } from '../sandbox/types.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * Sandboxed code task. Same isolated-vm / `python3 -I` sandboxes as before —
 * the only change since W1 is that `ctx` carries the upstream task outputs, so
 * a task in the middle of a diamond can read both of its parents.
 *
 * W3: the task also gets a `data` bridge.
 *
 *   data.read(ref, opts)   rows of an upstream DataRef, host-bounded
 *   data.chunks(ref, n)    the same, walked in bounded pages
 *   data.write(rows)       append to THIS task's output dataset
 *
 * A task that calls `data.write` produces a DataRef as its output no matter what
 * it returns — that is the path where 50 M rows leave a task without ever being
 * one JS value. A task that returns a value keeps the old contract, and the
 * runner spills it if it is over the inline cap.
 */
export async function runScriptTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'script') throw new Error('runScriptTask called with a non-script task')
  // validateDag rejects this at save time; a stored graph from before the check
  // would otherwise sandbox an empty string and succeed with null
  if (spec.source.type === 'file') {
    throw new Error(
      `task "${ctx.spec.id}" runs the script at ${spec.source.path}, which only exists on a target — ` +
        'give it a node, docker or k8sJob executor',
    )
  }

  const bridge = createTaskBridge(ctx)

  let output: unknown
  try {
    output = await runTransform(
      { language: spec.language, code: spec.code, timeoutMs: ctx.timeoutMs, memoryMb: spec.memoryMb ?? 256 },
      {
        code: spec.code,
        rows: ctx.rows,
        ctx: {
          runId: ctx.runId,
          workflowId: ctx.workflow.id,
          workspaceId: ctx.workspaceId,
          trigger: ctx.trigger,
          attempt: ctx.attempt,
          taskId: ctx.spec.id,
          payload: ctx.payload,
          /** upstream outputs by task id — the DAG's data channel */
          tasks: ctx.inputs,
          /** W3 — upstream outputs that live in object storage, by task id */
          refs: ctx.inputRefs,
        },
        timeoutMs: ctx.timeoutMs,
        memoryMb: spec.memoryMb ?? 256,
        onLog: (stream, line) => ctx.log(stream, line),
        signal: ctx.signal,
        bridge: bridge.handle,
      },
    )
  } catch (err) {
    await bridge.abort()
    throw err
  }

  const written = await bridge.finish()
  if (written) {
    ctx.log('system', `wrote ${written.rows ?? 0} rows to ${written.uri}`)
    // an explicit stream wins over the return value: the task chose the ref path
    return { output: envelope(written), outputRef: written, rowCount: written.rows }
  }
  return { output, rowCount: ctx.rows.length }
}

interface TaskBridge {
  handle: SandboxBridge
  finish(): Promise<DataRef | null>
  abort(): Promise<void>
}

/**
 * Bridge instance scoped to one task attempt. The writer is created lazily —
 * a task that never calls `data.write` must not leave an empty object behind.
 */
export function createTaskBridge(ctx: TaskContext): TaskBridge {
  let writer: DatasetWriter | null = null
  let wrote = false

  const handle: SandboxBridge = {
    async read(ref, opts) {
      const parsed = asDataRef(ref)
      if (!parsed) throw new Error('data.read expects a DataRef (a task output that was written to storage)')
      const res = await readDataset(parsed, {
        offset: opts.offset,
        limit: Math.min(Math.max(1, opts.limit ?? 10_000), 100_000),
        maxBytes: config.WORKFLOW_MAX_MATERIALIZE_BYTES,
      })
      return { rows: res.rows, truncated: res.truncated }
    },
    async write(rows) {
      if (!s3Available()) throw new Error('data.write needs object storage (S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY)')
      writer ??= new DatasetWriter({
        workspaceId: ctx.workspaceId,
        workflowId: ctx.workflow.id,
        runId: ctx.runId,
        taskId: ctx.spec.id,
        attempt: ctx.attempt,
      })
      wrote = true
      await writer.write(rows)
      return { rows: writer.rowCount }
    },
    wrote: () => wrote,
  }

  return {
    handle,
    finish: async () => (writer ? writer.finish() : null),
    abort: async () => {
      if (writer) await writer.abort().catch(() => {})
    },
  }
}
