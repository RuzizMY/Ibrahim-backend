/** §8.3/§22.6 transform sandbox contract shared by the node + python runners. */

/**
 * WORKFLOW_DAG W3 — the host-side data bridge.
 *
 * This is the ONLY thing the sandbox may reach outside its own memory, and it
 * moves rows of a DataRef the run already owns: no filesystem, no network, no
 * arbitrary key. `read` streams a dataset back in chunks; `write` appends to the
 * task's own output dataset. Between them the 256 KB copy limit stops being the
 * ceiling on what a task can move.
 */
export interface SandboxBridge {
  /** Rows from a DataRef (or a `{__dataref}` envelope), bounded by the host. */
  read(ref: unknown, opts: { offset?: number; limit?: number }): Promise<{ rows: unknown[]; truncated: boolean }>
  /** Append rows to this task's output dataset. Returns the running row count. */
  write(rows: unknown[]): Promise<{ rows: number }>
  /** True once `write` has been called — the runner uses it to pick the output. */
  wrote(): boolean
}

export interface SandboxRequest {
  code: string
  /** source result — exposed to user code as `rows` */
  rows: unknown[]
  /** run metadata (+ webhook payload) — exposed as `ctx` */
  ctx: Record<string, unknown>
  timeoutMs: number
  memoryMb: number
  /** stdout/stderr lines captured to the run log */
  onLog: (stream: 'stdout' | 'stderr', line: string) => void
  /** cooperative cancel — sandbox is killed when this fires */
  signal?: AbortSignal
  /** W3 — absent means the task runs with no data bridge (`data` is undefined) */
  bridge?: SandboxBridge
}

export class SandboxError extends Error {
  constructor(
    message: string,
    public readonly stack2?: string,
    public readonly kind: 'timeout' | 'canceled' | 'error' = 'error',
  ) {
    super(message)
    this.name = 'SandboxError'
  }
}
