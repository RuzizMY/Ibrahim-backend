import ivm from 'isolated-vm'
import { SandboxError, type SandboxRequest } from './types.js'

/**
 * Node transform sandbox (§22.6): isolated-vm — separate v8 isolate with a
 * hard memory limit, wall-clock timeout and NOTHING injected beyond `rows`,
 * `ctx` and a console shim. No require, no fs, no network primitives exist
 * inside the isolate. User code is the body of an async function and its
 * return value must be JSON-serializable.
 */
export async function runNodeTransform(req: SandboxRequest): Promise<unknown> {
  if (req.signal?.aborted) throw new SandboxError('run canceled', undefined, 'canceled')
  const isolate = new ivm.Isolate({ memoryLimit: req.memoryMb })
  let finished = false
  let timedOut = false
  let canceled = false

  const kill = (why: 'timeout' | 'cancel') => {
    if (finished) return
    if (why === 'timeout') timedOut = true
    else canceled = true
    isolate.dispose()
  }
  const timer = setTimeout(() => kill('timeout'), req.timeoutMs)
  const onAbort = () => kill('cancel')
  req.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const context = await isolate.createContext()
    const jail = context.global
    await jail.set(
      '__log',
      new ivm.Callback((stream: string, line: string) => {
        req.onLog(stream === 'stderr' ? 'stderr' : 'stdout', String(line).slice(0, 8192))
      }),
    )
    await context.eval(`
      const __fmt = (a) => a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
      globalThis.console = {
        log: (...a) => __log('stdout', __fmt(a)),
        info: (...a) => __log('stdout', __fmt(a)),
        warn: (...a) => __log('stderr', __fmt(a)),
        error: (...a) => __log('stderr', __fmt(a)),
      }
    `)

    // W3 — the data bridge. Host calls are References resolved with
    // applySyncPromise: the isolate blocks on them, so user code stays plain
    // synchronous JS and no scheduler surface is exposed inside the isolate.
    if (req.bridge) {
      const bridge = req.bridge
      await jail.set(
        '__data_read',
        new ivm.Reference(async (refJson: string, offset: number, limit: number) => {
          const res = await bridge.read(JSON.parse(refJson), { offset, limit })
          return JSON.stringify(res)
        }),
      )
      await jail.set(
        '__data_write',
        new ivm.Reference(async (rowsJson: string) => {
          const res = await bridge.write(JSON.parse(rowsJson) as unknown[])
          return JSON.stringify(res)
        }),
      )
      await context.eval(`
        const __call = (ref, args) => JSON.parse(ref.applySyncPromise(undefined, args))
        globalThis.data = {
          /** rows of a DataRef (or a task output that is one) — { rows, truncated } */
          read: (ref, opts) => __call(__data_read, [
            JSON.stringify(ref ?? null),
            (opts && opts.offset) || 0,
            (opts && opts.limit) || 10000,
          ]),
          /** walk a dataset in bounded chunks: for (const chunk of data.chunks(ref)) */
          chunks: function* (ref, size) {
            const step = size || 10000
            for (let offset = 0; ; offset += step) {
              const page = __call(__data_read, [JSON.stringify(ref ?? null), offset, step])
              if (!page.rows.length) return
              yield page.rows
              if (page.rows.length < step) return
            }
          },
          /** append rows to THIS task's output dataset — the 50M-row path */
          write: (rows) => __call(__data_write, [JSON.stringify(rows || [])]),
        }
      `)
    }
    const fn = await context.eval(`async (rows, ctx) => {\n${req.code}\n}`, { reference: true })
    const result = await fn.apply(
      undefined,
      [new ivm.ExternalCopy(req.rows).copyInto(), new ivm.ExternalCopy(req.ctx).copyInto()],
      { result: { copy: true, promise: true }, timeout: req.timeoutMs },
    )
    finished = true
    // enforce the JSON-serializable output contract (§8.3)
    return result === undefined ? null : JSON.parse(JSON.stringify(result))
  } catch (err) {
    if (canceled) throw new SandboxError('run canceled', undefined, 'canceled')
    if (timedOut) throw new SandboxError(`transform timed out after ${req.timeoutMs}ms`, undefined, 'timeout')
    const e = err as Error
    if (/isolate.*disposed/i.test(e.message ?? '')) {
      throw new SandboxError(`transform timed out after ${req.timeoutMs}ms`, undefined, 'timeout')
    }
    throw new SandboxError(e.message || 'transform failed', e.stack)
  } finally {
    finished = true
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onAbort)
    if (!isolate.isDisposed) isolate.dispose()
  }
}
