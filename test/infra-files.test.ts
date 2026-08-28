import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { infraCommands } from '../src/db/schema/infra.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_2 P6 acceptance. Postgres + Redis + MinIO required.
 *
 * Criteria under test:
 *   - a path outside the node's allowlist is refused server-side, with no command row
 *   - the agent's own refusal (the second, host-side check) surfaces as a 403
 *   - a multi-part upload whose part never landed cannot be completed, and finishes
 *     after the part is re-signed and re-sent — the resume mechanism behind
 *     "1 GB resumes after a network drop"
 *   - completing an upload hands the host a presigned URL through a signed
 *     `file-fetch` command; the bytes never traverse the plane
 *   - the agent terminal is refused unless the node's policy names `terminal-open`,
 *     and `auto` falls back to the SSH bridge rather than failing
 */

const run = Date.now()

let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})
const asAgent = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${agentToken}`, ...(opts.headers ?? {}) },
})

interface AgentCommand {
  id: string
  action: string
  params: Record<string, unknown>
}

/** Fake agent: drains the queue and answers whatever `respond` returns. */
function startAgent(respond: (cmd: AgentCommand) => Record<string, unknown> | null) {
  let stopped = false
  const seen = new Set<string>()
  const loop = (async () => {
    while (!stopped) {
      const res = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
      for (const cmd of (res.json().commands ?? []) as AgentCommand[]) {
        if (seen.has(cmd.id)) continue
        seen.add(cmd.id)
        const result = respond(cmd)
        if (!result) continue
        await app.inject(
          asAgent({ method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result }),
        )
      }
      await new Promise((r) => setTimeout(r, 30))
    }
  })()
  return async () => {
    stopped = true
    await loop
  }
}

const listing = JSON.stringify({
  path: '/srv/app',
  truncated: false,
  items: [{ name: 'config.json', type: 'file', size: 42, modifiedAt: null, mode: '644' }],
})

const commandCount = async (): Promise<number> =>
  (await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length

beforeAll(async () => {
  app = await buildApp()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `files${run}@example.com`, password: 'correct-horse-battery', name: 'filesowner' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  const node = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `files-node-${run}` } }),
  )
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const enrolled = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.1.0' },
  })
  expect(enrolled.statusCode, enrolled.body).toBe(201)
  agentToken = enrolled.json().agentToken
  await app.inject(asAgent({ method: 'POST', url: '/api/v1/infra/agent/ingest', payload: { status: 'online', metrics: { cpu: 1 } } }))

  const policy = await app.inject(
    asOwner({
      method: 'PUT',
      url: `/api/v1/infra/nodes/${nodeId}/policy`,
      payload: {
        allowedActions: ['file-list', 'file-read', 'file-write', 'file-delete', 'file-fetch', 'file-push'],
        allowedPaths: ['/srv/app'],
        requiresApproval: [],
      },
    }),
  )
  expect(policy.statusCode, policy.body).toBe(200)
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

// ---- browse ------------------------------------------------------------------------------

describe('file browser', () => {
  it('lists a directory inside the allowlist', async () => {
    const stop = startAgent(() => ({ status: 'ok', exitCode: 0, stdout: listing, durationMs: 4 }))
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files?path=/srv/app` }),
    )
    await stop()
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items[0].name).toBe('config.json')
  }, 30_000)

  it('refuses a path outside the allowlist server-side, with no command row', async () => {
    const before = await commandCount()
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files?path=/etc/shadow` }),
    )
    expect(res.statusCode, res.body).toBe(403)
    // the point of the server-side check: nothing is persisted and nothing is queued
    expect(await commandCount()).toBe(before)
  })

  it('refuses a prefix-lookalike path', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files?path=/srv/app-evil/secrets` }),
    )
    expect(res.statusCode, res.body).toBe(403)
  })

  it('refuses a traversal segment before it becomes a command', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files?path=/srv/app/../../etc` }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('surfaces the agent-side refusal as a 403, not a 500', async () => {
    // the host's own allowlist said no even though the plane's said yes — that is an
    // authorisation answer the operator has to be able to read
    const stop = startAgent(() => ({
      status: 'rejected',
      stderr: 'path "/srv/app/x" is not in the agent path allowlist',
    }))
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files?path=/srv/app/x` }),
    )
    await stop()
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().error.message).toContain('agent path allowlist')
  }, 30_000)

  it('reports a truncated read instead of failing it', async () => {
    const stop = startAgent(() => ({
      status: 'ok',
      exitCode: 0,
      stdout: 'first megabyte',
      stderr: 'truncated at 1000000 of 9000000 bytes',
    }))
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/files/content?path=/srv/app/big.log` }),
    )
    await stop()
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().truncated).toContain('truncated at')
  }, 30_000)

  it('caps an inline write rather than streaming an artefact through the plane', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/files`,
        payload: {
          path: '/srv/app/huge.bin',
          contentBase64: Buffer.alloc(config.INFRA_FILE_INLINE_MAX_BYTES + 1024).toString('base64'),
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('file_too_large')
  })

  it('writes and deletes a small file through signed commands', async () => {
    const stop = startAgent((cmd) => ({ status: 'ok', exitCode: 0, stdout: cmd.action, durationMs: 2 }))
    const write = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/files`,
        payload: { path: '/srv/app/config.json', contentBase64: Buffer.from('{}').toString('base64'), mode: '640' },
      }),
    )
    const remove = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/infra/nodes/${nodeId}/files?path=/srv/app/config.json` }),
    )
    await stop()
    expect(write.statusCode, write.body).toBe(201)
    expect(remove.statusCode, remove.body).toBe(200)
  }, 30_000)
})

// ---- chunked transfer -----------------------------------------------------------------------

describe('chunked transfer', () => {
  it('resumes a multi-part upload and hands the host a presigned url', async () => {
    const partSize = config.INFRA_TRANSFER_PART_SIZE_BYTES
    const tail = Buffer.from('tail-bytes')
    const sizeBytes = partSize + tail.length

    const started = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/transfers`,
        payload: { direction: 'upload', path: '/srv/app/release.tar', sizeBytes },
      }),
    )
    expect(started.statusCode, started.body).toBe(201)
    const { transfer, parts } = started.json() as {
      transfer: { id: string; partCount: number }
      parts: Array<{ partNumber: number; url: string }>
    }
    expect(transfer.partCount).toBe(2)
    expect(parts).toHaveLength(2)

    const putPart = async (url: string, body: Buffer): Promise<string> => {
      const res = await fetch(url, { method: 'PUT', body })
      expect(res.status, `part put failed: ${res.status}`).toBe(200)
      return (res.headers.get('etag') ?? '').replace(/"/g, '')
    }

    // part 1 lands; part 2 is the one the "network drop" ate
    const etag1 = await putPart(parts[0]!.url, Buffer.alloc(partSize, 1))
    const recorded = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/transfers/${transfer.id}/parts`,
        payload: { partNumber: 1, etag: etag1 },
      }),
    )
    expect(recorded.statusCode, recorded.body).toBe(200)
    expect(recorded.json().completedParts).toEqual([1])

    const premature = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/transfers/${transfer.id}/complete`, payload: {} }),
    )
    expect(premature.statusCode, premature.body).toBe(400)
    expect(premature.json().error.code).toBe('parts_missing')

    // resume: re-sign only what is missing, finish it, and complete
    const resigned = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/transfers/${transfer.id}/parts/resign`,
        payload: { partNumbers: [2] },
      }),
    )
    expect(resigned.statusCode, resigned.body).toBe(200)
    const etag2 = await putPart(resigned.json().parts[0].url, tail)
    await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/transfers/${transfer.id}/parts`,
        payload: { partNumber: 2, etag: etag2 },
      }),
    )

    let fetched: AgentCommand | null = null
    const stop = startAgent((cmd) => {
      if (cmd.action === 'file-fetch') fetched = cmd
      return { status: 'ok', exitCode: 0, stdout: `fetched ${sizeBytes} bytes`, durationMs: 8 }
    })
    const completed = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/transfers/${transfer.id}/complete`, payload: {} }),
    )
    expect(completed.statusCode, completed.body).toBe(200)

    // wait for the fake agent to answer, then the read settles the transfer row
    await new Promise((r) => setTimeout(r, 300))
    const status = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/transfers/${transfer.id}` }))
    await stop()

    expect(status.json().status).toBe('completed')
    expect(fetched).not.toBeNull()
    const params = fetched!.params as { path: string; url: string }
    expect(params.path).toBe('/srv/app/release.tar')
    // the host pulls from storage directly — the plane hands over a URL, not bytes
    expect(params.url).toContain(config.S3_BUCKET)
  }, 60_000)

  it('refuses a transfer to a path outside the allowlist', async () => {
    const before = await commandCount()
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/transfers`,
        payload: { direction: 'download', path: '/etc/shadow' },
      }),
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(await commandCount()).toBe(before)
  }, 30_000)
})

// ---- terminal ---------------------------------------------------------------------------------

describe('agent terminal', () => {
  it('refuses the agent pty until the node policy names terminal-open', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/terminal`, payload: { mode: 'agent' } }),
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().error.message).toContain('terminal-open')
  })

  it('opens an agent session once the policy allows it', async () => {
    const policy = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/infra/nodes/${nodeId}/policy`,
        payload: { allowedActions: ['file-list', 'terminal-open'], allowedPaths: ['/srv/app'], requiresApproval: [] },
      }),
    )
    expect(policy.statusCode, policy.body).toBe(200)

    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/terminal`, payload: { mode: 'agent', record: true } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().mode).toBe('agent')
    expect(res.json().wsUrl).toContain('/ws/node-terminal')
  })

  it('falls back to the ssh bridge when no agent socket is up', async () => {
    // `auto` with no live socket picks ssh; this node has no ssh config, and the
    // error naming ssh is the proof it fell back rather than trying the agent
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/terminal`, payload: { mode: 'auto' } }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('node_no_ssh')
  })
})
