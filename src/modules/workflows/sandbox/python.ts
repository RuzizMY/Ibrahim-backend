import { spawn } from 'node:child_process'
import { SandboxError, type SandboxRequest } from './types.js'

/**
 * Python transform sandbox (§22.6): `python3 -I` (isolated mode — no user
 * site-packages, no PYTHON* env) with rlimits set by the bootstrap (CPU
 * seconds, RLIMIT_AS from memoryMb where the platform honors it) and a
 * wall-clock SIGKILL from this side. The socket module is neutered in-process;
 * full network-namespace isolation is a container-runtime concern (phase 5
 * hardening, see plan 06 §4).
 *
 * Protocol (W3): request JSON line on stdin, then a line-oriented channel.
 * The child may emit `\x01RPC {json}` lines to call the host data bridge and
 * blocks on one response line per call; it finishes with `\x01RESULT {json}`.
 * User prints are captured via redirect_stdout and returned in that envelope,
 * so nothing a task prints can be mistaken for a protocol line.
 */

const RPC = 'RPC '
const RESULT = 'RESULT '

const BOOTSTRAP = `
import sys, json, io, contextlib, traceback
req = json.loads(sys.stdin.readline())
try:
    import resource
    cpu = max(1, int(req["timeoutMs"] / 1000) + 1)
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
    try:
        mem = req["memoryMb"] * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    except (ValueError, OSError):
        pass  # RLIMIT_AS unsupported on some platforms (macOS)
except ImportError:
    pass
import socket
def _blocked(*a, **k):
    raise RuntimeError("network access is disabled in the transform sandbox")
socket.socket = _blocked
socket.create_connection = _blocked
socket.getaddrinfo = _blocked

_real_stdout = sys.__stdout__

def _rpc(payload):
    _real_stdout.write("\\u0001RPC " + json.dumps(payload) + "\\n")
    _real_stdout.flush()
    line = sys.stdin.readline()
    if not line:
        raise RuntimeError("data bridge closed")
    res = json.loads(line)
    if res.get("error"):
        raise RuntimeError(res["error"])
    return res.get("result")

class _Data:
    """WORKFLOW_DAG W3 data bridge — rows in and out of a DataRef, nothing else."""
    def read(self, ref, offset=0, limit=10000):
        return _rpc({"op": "read", "ref": ref, "offset": offset, "limit": limit})
    def chunks(self, ref, size=10000):
        offset = 0
        while True:
            page = self.read(ref, offset, size)
            rows = page["rows"]
            if not rows:
                return
            yield rows
            if len(rows) < size:
                return
            offset += size
    def write(self, rows):
        return _rpc({"op": "write", "rows": list(rows)})

data = _Data() if req.get("bridge") else None

body = "\\n".join("    " + line for line in req["code"].splitlines()) or "    pass"
src = "def __transform__(rows, ctx, data):\\n" + body + "\\n"
buf = io.StringIO()
out = {"ok": True, "result": None, "stdout": "", "error": None}
try:
    with contextlib.redirect_stdout(buf):
        scope = {}
        exec(compile(src, "<transform>", "exec"), scope)
        result = scope["__transform__"](req["rows"], req["ctx"], data)
    json.dumps(result)  # enforce JSON-serializable output (§8.3)
    out["result"] = result
except BaseException as e:
    out["ok"] = False
    out["error"] = {"message": str(e) or type(e).__name__, "stack": traceback.format_exc(limit=10)}
out["stdout"] = buf.getvalue()
_real_stdout.write("\\u0001RESULT " + json.dumps(out) + "\\n")
_real_stdout.flush()
`

interface PyResult {
  ok: boolean
  result: unknown
  stdout: string
  error: { message: string; stack: string } | null
}

export async function runPythonTransform(req: SandboxRequest): Promise<unknown> {
  if (req.signal?.aborted) throw new SandboxError('run canceled', undefined, 'canceled')
  const child = spawn('python3', ['-I', '-c', BOOTSTRAP], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {}, // no ambient env — no proxies, no credentials
  })

  let timedOut = false
  let canceled = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, req.timeoutMs)
  const onAbort = () => {
    canceled = true
    child.kill('SIGKILL')
  }
  req.signal?.addEventListener('abort', onAbort, { once: true })

  let result: PyResult | null = null
  // a plain string, not an Error: it is only ever set inside the stdout handler,
  // where control-flow narrowing would otherwise type it `never` at the throw
  let protocolError: string | null = null
  let carry = ''
  // one RPC at a time: the child blocks on readline, so responses cannot interleave
  let rpcChain: Promise<void> = Promise.resolve()

  const respond = (payload: Record<string, unknown>): void => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  const handleRpc = (raw: string): void => {
    let call: { op?: string; ref?: unknown; offset?: number; limit?: number; rows?: unknown[] }
    try {
      call = JSON.parse(raw) as typeof call
    } catch {
      respond({ error: 'malformed rpc' })
      return
    }
    rpcChain = rpcChain.then(async () => {
      try {
        if (!req.bridge) throw new Error('no data bridge on this task')
        if (call.op === 'read') {
          respond({ result: await req.bridge.read(call.ref, { offset: call.offset, limit: call.limit }) })
        } else if (call.op === 'write') {
          respond({ result: await req.bridge.write(call.rows ?? []) })
        } else {
          respond({ error: `unknown data op "${String(call.op)}"` })
        }
      } catch (err) {
        respond({ error: (err as Error).message })
      }
    })
  }

  child.stdout.on('data', (chunk: Buffer) => {
    const text = carry + chunk.toString('utf8')
    const lines = text.split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) {
      if (line.startsWith(RPC)) {
        handleRpc(line.slice(RPC.length))
      } else if (line.startsWith(RESULT)) {
        try {
          result = JSON.parse(line.slice(RESULT.length)) as PyResult
        } catch {
          protocolError = 'python sandbox produced malformed output'
        }
      } else if (line.trim().length > 0) {
        // anything else on stdout is a stray print from an import side effect
        req.onLog('stdout', line.slice(0, 8192))
      }
    }
  })

  let stderrTail = ''
  child.stderr.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim().length === 0) continue
      req.onLog('stderr', line.slice(0, 8192))
      stderrTail = line
    }
  })

  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal }))
  })

  try {
    child.stdin.write(
      `${JSON.stringify({
        code: req.code,
        rows: req.rows,
        ctx: req.ctx,
        timeoutMs: req.timeoutMs,
        memoryMb: req.memoryMb,
        bridge: Boolean(req.bridge),
      })}\n`,
    )
    const { code, signal } = await exit
    await rpcChain
    if (canceled) throw new SandboxError('run canceled', undefined, 'canceled')
    if (timedOut) throw new SandboxError(`transform timed out after ${req.timeoutMs}ms`, undefined, 'timeout')
    if (signal === 'SIGXCPU' || signal === 'SIGKILL') {
      throw new SandboxError('transform killed: CPU/memory limit exceeded', undefined, 'timeout')
    }
    if (protocolError) throw new SandboxError(String(protocolError))
    if (!result) {
      throw new SandboxError(`python sandbox exited with code ${code}: ${stderrTail || 'no output'}`)
    }
    const parsed: PyResult = result
    for (const line of parsed.stdout.split('\n')) {
      if (line.trim().length > 0) req.onLog('stdout', line.slice(0, 8192))
    }
    if (!parsed.ok) throw new SandboxError(parsed.error?.message ?? 'transform failed', parsed.error?.stack)
    return parsed.result ?? null
  } finally {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onAbort)
    if (child.stdin.writable) child.stdin.end()
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
  }
}
