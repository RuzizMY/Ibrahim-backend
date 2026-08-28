import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * PLAN_2 P2′ — agent action dispatcher. Runs the real `agent/ibrahim-agent.mjs`
 * code, not a copy: the module exports `executeAction` and only calls `main()`
 * when it is the process entrypoint.
 *
 * The point of the suite is the agent-side guard (PLAN_2 P6 acceptance: "refused
 * server-side *and* agent-side"). Process-spawning actions are covered only where
 * they do not depend on systemd/docker being present on the test host.
 */

let dir: string
let executeAction: (action: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>
let pathAllowed: (p: string) => boolean

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ibrahim-agent-'))
  // the allowlist is read at module load, so it must be set before the import
  process.env.IBRAHIM_ALLOWED_PATHS = dir
  process.env.IBRAHIM_ALLOW_SCRIPT = '1'
  const mod = await import('../agent/ibrahim-agent.mjs')
  executeAction = mod.executeAction
  pathAllowed = mod.pathAllowed
})

afterAll(() => {
  delete process.env.IBRAHIM_ALLOWED_PATHS
  delete process.env.IBRAHIM_ALLOW_SCRIPT
})

describe('agent path allowlist', () => {
  it('allows the prefix and its children, and nothing that merely starts with it', () => {
    expect(pathAllowed(dir)).toBe(true)
    expect(pathAllowed(`${dir}/nested/app.conf`)).toBe(true)
    expect(pathAllowed(`${dir}-evil/app.conf`)).toBe(false)
    expect(pathAllowed('/etc/shadow')).toBe(false)
  })

  it('refuses traversal segments and relative paths', () => {
    expect(pathAllowed(`${dir}/../etc/shadow`)).toBe(false)
    expect(pathAllowed('relative/path')).toBe(false)
  })

  it('refuses every file action outside the allowlist, agent-side', async () => {
    for (const action of ['file-list', 'file-read', 'file-write', 'file-delete']) {
      const res = await executeAction(action, { path: '/etc/shadow', contentBase64: '' }, 5000)
      expect(res.status, action).toBe('rejected')
      expect(String(res.stderr)).toContain('agent path allowlist')
    }
  })
})

describe('file actions', () => {
  it('writes, reads back, lists, then deletes', async () => {
    const target = `${dir}/app.conf`
    const write = await executeAction(
      'file-write',
      { path: target, contentBase64: Buffer.from('listen 8080\n').toString('base64'), mode: '640' },
      5000,
    )
    expect(write.status).toBe('ok')
    expect(await readFile(target, 'utf8')).toBe('listen 8080\n')

    const read = await executeAction('file-read', { path: target, maxBytes: 1000 }, 5000)
    expect(read.status).toBe('ok')
    // plain text, not base64 — a `verify` step's stdoutMatches has to work on it
    expect(read.stdout).toBe('listen 8080\n')

    const list = await executeAction('file-list', { path: dir }, 5000)
    expect(list.status).toBe('ok')
    const listing = JSON.parse(String(list.stdout)) as { items: Array<{ name: string; type: string; mode: string }> }
    const entry = listing.items.find((i) => i.name === 'app.conf')
    expect(entry?.type).toBe('file')
    expect(entry?.mode).toBe('640')

    const del = await executeAction('file-delete', { path: target }, 5000)
    expect(del.status).toBe('ok')
    const missing = await executeAction('file-read', { path: target }, 5000)
    expect(missing.status).toBe('failed')
  })

  it('truncates a read at maxBytes and says so', async () => {
    const target = `${dir}/big.log`
    await writeFile(target, 'x'.repeat(5000))
    const res = await executeAction('file-read', { path: target, maxBytes: 100 }, 5000)
    expect(res.status).toBe('ok')
    expect(String(res.stdout)).toHaveLength(100)
    expect(String(res.stderr)).toContain('truncated at 100 of 5000')
  })
})

describe('run-script', () => {
  it('pipes the body to the shell and captures both streams', async () => {
    const res = await executeAction('run-script', { script: 'echo out; echo err >&2; exit 0', shell: 'sh' }, 10_000)
    expect(res.status).toBe('ok')
    expect(res.exitCode).toBe(0)
    expect(String(res.stdout)).toContain('out')
    expect(String(res.stderr)).toContain('err')
  })

  it('reports a non-zero exit as failed', async () => {
    const res = await executeAction('run-script', { script: 'exit 3', shell: 'sh' }, 10_000)
    expect(res.status).toBe('failed')
    expect(res.exitCode).toBe(3)
  })

  it('refuses a cwd outside the allowlist', async () => {
    const res = await executeAction('run-script', { script: 'pwd', shell: 'sh', cwd: '/etc' }, 10_000)
    expect(res.status).toBe('rejected')
  })
})

describe('unimplemented + malformed', () => {
  it('rejects run-powershell on a Linux agent rather than pretending', async () => {
    const res = await executeAction('run-powershell', { script: 'Get-Service' }, 5000)
    expect(res.status).toBe('rejected')
    expect(String(res.stderr)).toContain('Windows')
  })

  it('rejects an unknown action', async () => {
    const res = await executeAction('summon-daemon', {}, 5000)
    expect(res.status).toBe('rejected')
  })

  it('rejects collect with no collectors', async () => {
    const res = await executeAction('collect', { collectors: [] }, 5000)
    expect(res.status).toBe('rejected')
  })

  it('returns a JSON document from collect, with per-collector errors inline', async () => {
    const res = await executeAction('collect', { collectors: ['processes', 'pm2'] }, 15_000)
    // one collector failing must not fail the command — a missing tool is a
    // recorded fact about the host, not an execution error
    expect(res.status).toBe('ok')
    const doc = JSON.parse(String(res.stdout)) as Record<string, { stdout?: string; stderr?: string; error?: string }>
    expect(Object.keys(doc)).toEqual(['processes', 'pm2'])
    for (const record of Object.values(doc)) {
      // every collector reports something actionable: output, a reason, or both
      expect(Boolean(record.stdout || record.stderr || record.error)).toBe(true)
    }
    // the `ps` invocation uses GNU procps flags — the agent is Linux-only (§6.1)
    if (process.platform === 'linux') expect(doc.processes?.stdout ?? '').toContain('PID')
  }, 30_000)
})

// ---- PLAN_2 P6: bulk transfer, agent side ------------------------------------------------

/**
 * The transfer actions are covered against a local http server standing in for
 * object storage, so the resume path is exercised for real: the fake storage drops
 * the connection halfway through the first attempt, and the agent must come back
 * with a `Range` header rather than restarting from zero.
 */
describe('agent bulk transfer', () => {
  // big enough that a partial response actually reaches the client before the
  // socket dies — a few kilobytes are still in undici's buffer when it does
  const body = Buffer.from('x'.repeat(512 * 1024))
  let storage: Server
  let base: string
  let received: Buffer[] = []
  let rangeHeaders: Array<string | undefined> = []
  /** flipped per test: when true the first GET is cut off mid-body */
  let dropOnce = false

  beforeAll(async () => {
    storage = createServer((req, res) => {
      if (req.method === 'PUT') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          received.push(Buffer.concat(chunks))
          res.writeHead(200).end()
        })
        return
      }
      rangeHeaders.push(req.headers.range as string | undefined)
      const from = Number(/bytes=(\d+)-/.exec(String(req.headers.range ?? ''))?.[1] ?? 0)
      const slice = body.subarray(from)
      if (dropOnce) {
        dropOnce = false
        res.writeHead(from > 0 ? 206 : 200, { 'content-length': String(slice.length) })
        res.write(slice.subarray(0, 200 * 1024))
        // let the written bytes land before the socket dies, or the client buffers
        // them all away and the "resume" is indistinguishable from a restart
        setTimeout(() => res.socket?.destroy(), 100)
        return
      }
      res.writeHead(from > 0 ? 206 : 200, { 'content-length': String(slice.length) })
      res.end(slice)
    })
    await new Promise<void>((resolve) => storage.listen(0, '127.0.0.1', resolve))
    const addr = storage.address()
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => storage.close(() => resolve()))
  })

  it('refuses a fetch or a push outside the allowlist, agent-side', async () => {
    for (const action of ['file-fetch', 'file-push']) {
      const res = await executeAction(action, { path: '/etc/shadow', url: `${base}/o` }, 5000)
      expect(res.status, action).toBe('rejected')
      expect(String(res.stderr)).toContain('allowlist')
    }
  })

  it('fetches an object into the allowlisted path and verifies its checksum', async () => {
    const target = `${dir}/artifact.bin`
    const res = await executeAction(
      'file-fetch',
      { path: target, url: `${base}/o`, sha256: createHash('sha256').update(body).digest('hex'), mode: '640' },
      15_000,
    )
    expect(res.status, String(res.stderr)).toBe('ok')
    expect(await readFile(target)).toEqual(body)
  }, 30_000)

  it('resumes with a Range request after a dropped connection', async () => {
    rangeHeaders = []
    dropOnce = true
    const target = `${dir}/resumed.bin`
    const res = await executeAction('file-fetch', { path: target, url: `${base}/o` }, 20_000)
    expect(res.status, String(res.stderr)).toBe('ok')
    expect(await readFile(target)).toEqual(body)
    // first attempt from zero, second asking for the remainder — not a restart
    expect(rangeHeaders[0]).toBeUndefined()
    expect(rangeHeaders[1]).toMatch(/^bytes=\d+-$/)
    expect(String(res.stdout)).toContain('resumed')
  }, 30_000)

  it('fails loudly on a checksum mismatch instead of leaving a corrupt file', async () => {
    const target = `${dir}/corrupt.bin`
    const res = await executeAction('file-fetch', { path: target, url: `${base}/o`, sha256: 'a'.repeat(64) }, 15_000)
    expect(res.status).toBe('failed')
    expect(String(res.stderr)).toContain('checksum mismatch')
    await expect(readFile(target)).rejects.toThrow()
  }, 30_000)

  it('pushes a file to a presigned url without buffering it through the plane', async () => {
    received = []
    const target = `${dir}/push-me.bin`
    await writeFile(target, body)
    const res = await executeAction('file-push', { path: target, url: `${base}/o` }, 15_000)
    expect(res.status, String(res.stderr)).toBe('ok')
    expect(received[0]).toEqual(body)
  }, 30_000)

  it('refuses to push a file that is not there', async () => {
    const res = await executeAction('file-push', { path: `${dir}/missing.bin`, url: `${base}/o` }, 10_000)
    expect(res.status).toBe('failed')
  })

  it('refuses terminal-open without the socket, and never from executeAction', async () => {
    // the pty needs the live agent socket to stream on; the dispatcher must say so
    // rather than silently doing nothing
    const res = await executeAction('terminal-open', { sessionId: '00000000-0000-0000-0000-000000000000' }, 5000)
    expect(res.status).toBe('rejected')
    expect(String(res.stderr)).toContain('socket')
  })
})
