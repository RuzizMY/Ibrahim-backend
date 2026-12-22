import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { backupRuns } from '../src/db/schema/backups.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { evaluateBackupCheck, runsToDelete, settleRun, tickBackups, validCron } from '../src/modules/backups/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md BK, plane side. Postgres + Redis (migration 0108); the customer's bucket
 * is an in-process fake S3 and the agent is simulated over its own endpoints.
 *
 *   - destinations: the key goes to the vault and never comes back; Test reports per step
 *   - a run: multipart opened with the customer's key → part URLs to the agent → more on
 *     request → the tick completes the upload from the command's result
 *   - host-backup / host-restore cannot be sent through the generic command route
 *   - retention deletes only this policy's own runs, never the newest
 *   - a database restore needs a second admin who types the name back; encrypted is refused
 *   - unknown is not ok: a run nobody answered fails at its deadline
 */

// ---- fake S3 ------------------------------------------------------------------------------

const objects = new Map<string, Buffer>()
const uploads = new Map<string, Map<number, Buffer>>()
let s3: Server
let s3Url = ''

function startFakeS3(): Promise<void> {
  s3 = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    const key = decodeURIComponent(url.pathname)
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const q = url.searchParams
      if (req.method === 'POST' && q.has('uploads')) {
        const id = `up-${uploads.size + 1}`
        uploads.set(id, new Map())
        res.setHeader('content-type', 'application/xml')
        return res.end(`<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
      }
      if (req.method === 'PUT' && q.has('partNumber')) {
        const parts = uploads.get(q.get('uploadId')!)
        if (!parts) return void res.writeHead(404).end()
        parts.set(Number(q.get('partNumber')), body)
        res.setHeader('ETag', `"${createHash('md5').update(body).digest('hex')}"`)
        return res.end()
      }
      if (req.method === 'POST' && q.has('uploadId')) {
        const parts = uploads.get(q.get('uploadId')!)!
        const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]))
        objects.set(key, Buffer.concat(nums.map((n) => parts.get(n)!)))
        uploads.delete(q.get('uploadId')!)
        res.setHeader('content-type', 'application/xml')
        return res.end(`<CompleteMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`)
      }
      if (req.method === 'DELETE' && q.has('uploadId')) {
        uploads.delete(q.get('uploadId')!)
        return void res.writeHead(204).end()
      }
      if (req.method === 'PUT') {
        objects.set(key, body)
        res.setHeader('ETag', '"o"')
        return res.end()
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const o = objects.get(key)
        if (!o) return void res.writeHead(404).end()
        res.setHeader('content-length', String(o.length))
        res.setHeader('ETag', '"o"')
        return res.end(req.method === 'GET' ? o : undefined)
      }
      if (req.method === 'DELETE') {
        objects.delete(key)
        return void res.writeHead(204).end()
      }
      res.writeHead(400).end()
    })
  })
  return new Promise((resolve) =>
    s3.listen(0, '127.0.0.1', () => {
      s3Url = `http://127.0.0.1:${(s3.address() as { port: number }).port}`
      resolve()
    }),
  )
}

// ---- harness --------------------------------------------------------------------------------

const run = Date.now()
let app: FastifyInstance
type Who = { cookie: string; userId: string; workspaceId: string }
let owner: Who
let admin2: Who
let editor: Who
let nodeId: string
let agentToken: string
let destId: string
let n = 0

const as =
  (who: { cookie: string; workspaceId: string }) =>
  (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, 'idempotency-key': `bk-${run}-${n++}`, ...(opts.headers ?? {}) },
  })
const asAgent = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { authorization: `Bearer ${agentToken}` } })

async function register(who: string): Promise<Who> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `bk-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id as string, workspaceId: me.workspaces[0].id as string }
}

type Cmd = { id: string; action: string; params: Record<string, unknown> }
async function nextCommand(action: string): Promise<Cmd> {
  for (let i = 0; i < 60; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmds = (poll.json().commands ?? poll.json().items ?? []) as Cmd[]
    const cmd = cmds.find((c) => c.action === action)
    if (cmd) return cmd
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}
const result = (id: string, payload: Record<string, unknown>) =>
  app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/commands/${id}/result`, payload })

/** Do what the agent does: PUT the parts, asking the plane for any URL it lacks. */
async function agentUpload(cmd: Cmd, chunks: Buffer[]) {
  const urls = new Map((cmd.params.parts as Array<{ n: number; url: string }>).map((p) => [p.n, p.url]))
  const parts: Array<{ n: number; etag: string }> = []
  for (let i = 0; i < chunks.length; i++) {
    const num = i + 1
    if (!urls.has(num)) {
      const more = await app.inject(asAgent({ method: 'POST', url: `/api/v1/infra/agent/backups/${cmd.params.runId}/parts`, payload: { from: num, count: 4 } }))
      expect(more.statusCode, more.body).toBe(200)
      for (const p of more.json().parts) urls.set(p.n, p.url)
    }
    const put = await fetch(urls.get(num)!, { method: 'PUT', body: chunks[i] })
    expect(put.status).toBe(200)
    parts.push({ n: num, etag: put.headers.get('etag')! })
  }
  const all = Buffer.concat(chunks)
  return { parts, bytes: all.length, sha256: createHash('sha256').update(all).digest('hex'), all }
}

const CAPS = ['host.inspect', 'web.status', 'host.backup']

beforeAll(async () => {
  await startFakeS3()
  app = await buildApp()
  owner = await register('owner')
  admin2 = await register('admin2')
  editor = await register('editor')
  for (const [who, role] of [
    ['admin2', 'admin'],
    ['editor', 'editor'],
  ] as const) {
    const r = await app.inject(
      as(owner)({ method: 'POST', url: `/api/v1/workspaces/${owner.workspaceId}/members`, payload: { email: `bk-${run}-${who}@example.com`, role } }),
    )
    expect(r.statusCode, r.body).toBeLessThan(300)
  }
  admin2.workspaceId = owner.workspaceId
  editor.workspaceId = owner.workspaceId
  // the fake bucket is on loopback: the SSRF guard needs it allow-listed, as a MinIO would
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  const node = await app.inject(as(owner)({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `bk-${run}` } }))
  nodeId = node.json().id
  const reg = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken: node.json().joinToken, agentVersion: '2.14.0-go' } })
  agentToken = reg.json().agentToken ?? reg.json().token
  const hb = await app.inject({
    ...asAgent({}),
    method: 'POST',
    url: '/api/v1/infra/agent/ingest',
    payload: {
      status: 'online',
      agentVersion: '2.14.0-go',
      metrics: { cpu: 1 },
      host: { cpuCores: 2, memTotalMb: 2048, distro: 'ubuntu', distroVersion: '24.04', packageManager: 'apt', capabilities: CAPS },
    },
  })
  expect(hb.statusCode, hb.body).toBe(200)
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
  s3?.close()
})

describe('pure', () => {
  it('retention keeps the newest, the last N, and anything younger than D days', () => {
    const now = Date.parse('2027-01-10T00:00:00Z')
    const r = (id: string, day: number) => ({ id, startedAt: new Date(Date.parse('2027-01-01T00:00:00Z') + day * 86_400_000).toISOString() })
    const runs = [r('a', 0), r('b', 3), r('c', 6), r('d', 8)]
    expect(runsToDelete(runs, 2, null, now).map((x) => x.id).sort()).toEqual(['a', 'b'])
    expect(runsToDelete(runs, null, 5, now).map((x) => x.id).sort()).toEqual(['a', 'b'])
    expect(runsToDelete(runs, 1, 3, now).map((x) => x.id).sort()).toEqual(['a', 'b', 'c'])
    expect(runsToDelete(runs, null, null, now)).toEqual([])
    // the newest always survives, however old
    expect(runsToDelete([r('a', 0)], 0 as never, 1, now)).toEqual([])
  })
  it('a schedule runs at most hourly', () => {
    expect(validCron('15 3 * * *')).toBe(true)
    expect(validCron('*/5 * * * *')).toBe(false)
    expect(validCron('not a cron')).toBe(false)
  })
})

describe('destinations', () => {
  it('stores the key in the vault, never returns it, and tests write · read · delete', async () => {
    const res = await app.inject(
      as(owner)({
        method: 'POST',
        url: '/api/v1/backup-destinations',
        payload: { name: `minio-${run}`, provider: 'minio', endpoint: s3Url, bucket: 'backups', prefix: 'shop', region: 'us-east-1', forcePathStyle: true, accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'super-secret-value' },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    destId = res.json().id
    expect(res.body).not.toContain('super-secret-value')
    expect(res.json().hasKey).toBe(true)
    const editorTry = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/backup-destinations/${destId}/test` }))
    expect(editorTry.statusCode).toBe(403)
    const test = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/backup-destinations/${destId}/test` }))
    expect(test.statusCode, test.body).toBe(200)
    expect(test.json().steps.map((s: { step: string; ok: boolean }) => `${s.step}:${s.ok}`)).toEqual(['connect:true', 'write:true', 'read:true', 'delete:true'])
    const list = await app.inject(as(owner)({ method: 'GET', url: '/api/v1/backup-destinations' }))
    expect(list.body).not.toContain('super-secret-value')
  })
})

describe('support', () => {
  it('names the node policy when it does not allow the backup actions', async () => {
    const res = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/backups` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().support.block.code).toBe('policy')
    const policy = await app.inject(
      as(owner)({ method: 'PUT', url: `/api/v1/infra/nodes/${nodeId}/policy`, payload: { allowedActions: ['host-backup', 'host-restore', 'run-script'] } }),
    )
    expect(policy.statusCode, policy.body).toBe(200)
    const after = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/backups` }))
    expect(after.json().support.ok).toBe(true)
  })

  it('host-backup and host-restore cannot be sent through the generic command route', async () => {
    const res = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'host-backup', params: { runId: '11111111-2222-3333-4444-555555555555', kind: 'mysql', target: { database: 'shop' }, parts: [] } },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('backup_via_backups')
  })
})

let policyId: string
let firstRunId: string

describe('a run', () => {
  it('opens the upload, hands out part URLs, and completes from the agent’s result', async () => {
    const bad = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/backups/policies`,
        payload: { name: 'shop-db', destinationId: destId, kind: 'mysql', target: { paths: ['/etc'] }, cron: '15 3 * * *' },
      }),
    )
    expect(bad.statusCode).toBe(400)
    const created = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/backups/policies`,
        payload: { name: 'shop-db', destinationId: destId, kind: 'mysql', target: { database: 'shop' }, cron: '15 3 * * *', keepLast: 1 },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    policyId = created.json().id
    expect(created.json().nextRunAt).toBeTruthy()

    const started = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/policies/${policyId}/run` }))
    expect(started.statusCode, started.body).toBe(202)
    expect(started.json().status).toBe('running')
    firstRunId = started.json().id

    const cmd = await nextCommand('host-backup')
    expect(cmd.params.runId).toBe(firstRunId)
    expect(cmd.params.target).toEqual({ database: 'shop' })
    expect((cmd.params.parts as unknown[]).length).toBe(8)
    // the agent never gets a credential, only URLs
    expect(JSON.stringify(cmd.params)).not.toContain('super-secret-value')

    // 10 parts: the agent must ask for 9 and 10
    const chunks = Array.from({ length: 10 }, (_, i) => Buffer.from(`part-${i}-`.repeat(10)))
    const up = await agentUpload(cmd, chunks)
    const res = await result(cmd.id, { status: 'ok', exitCode: 0, stdout: JSON.stringify({ parts: up.parts, bytes: up.bytes, sha256: up.sha256, encrypted: false, format: 'sql.gz' }), durationMs: 1234 })
    expect(res.statusCode, res.body).toBe(200)

    await tickBackups(app.redis)
    const [row] = await db.select().from(backupRuns).where(eq(backupRuns.id, firstRunId))
    expect(row!.status).toBe('succeeded')
    expect(row!.sha256).toBe(up.sha256)
    expect(row!.sizeBytes).toBe(up.bytes)
    expect(objects.get(`/backups/${row!.objectKey}`)?.equals(up.all)).toBe(true)
    expect(row!.objectKey).toContain(`shop/ibrahim-backups/${policyId}/`)
  })

  it('a failed dump aborts the upload and keeps the agent’s words', async () => {
    const started = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/policies/${policyId}/run` }))
    const cmd = await nextCommand('host-backup')
    await result(cmd.id, { status: 'failed', exitCode: 2, stderr: 'mysqldump failed: Access denied for user root' })
    await tickBackups(app.redis)
    const [row] = await db.select().from(backupRuns).where(eq(backupRuns.id, started.json().id))
    expect(row!.status).toBe('failed')
    expect(row!.error).toContain('Access denied')
  })

  it('retention removes the older run’s object after the next success, and only this policy’s', async () => {
    const started = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/policies/${policyId}/run` }))
    const cmd = await nextCommand('host-backup')
    const up = await agentUpload(cmd, [Buffer.from('second')])
    await result(cmd.id, { status: 'ok', exitCode: 0, stdout: JSON.stringify({ parts: up.parts, bytes: up.bytes, sha256: up.sha256 }) })
    await tickBackups(app.redis)
    const [first] = await db.select().from(backupRuns).where(eq(backupRuns.id, firstRunId))
    const [second] = await db.select().from(backupRuns).where(eq(backupRuns.id, started.json().id))
    expect(second!.status).toBe('succeeded')
    expect(first!.status).toBe('deleted')
    expect(objects.has(`/backups/${first!.objectKey}`)).toBe(false)
    expect(objects.has(`/backups/${second!.objectKey}`)).toBe(true)
  })

  it('a run nobody answered fails at its deadline, not before', async () => {
    const started = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/policies/${policyId}/run` }))
    await nextCommand('host-backup')
    const [row] = await db.select().from(backupRuns).where(eq(backupRuns.id, started.json().id))
    expect(await settleRun(row!, Date.now() + 60_000)).toBe(false)
    expect(await settleRun(row!, Date.now() + 7 * 3600_000)).toBe(true)
    const [after] = await db.select().from(backupRuns).where(eq(backupRuns.id, row!.id))
    expect(after!.status).toBe('failed')
    expect(after!.error).toContain('never answered')
  })
})

describe('restores', () => {
  it('a database restore waits for a second admin who types the name back', async () => {
    const runs = await db.select().from(backupRuns).where(eq(backupRuns.policyId, policyId))
    const good = runs.find((r) => r.status === 'succeeded')!
    const wrong = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/runs/${good.id}/restore`, payload: { confirm: 'nope' } }))
    expect(wrong.statusCode).toBe(400)
    const asked = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/runs/${good.id}/restore`, payload: { confirm: 'shop' } }))
    expect(asked.statusCode, asked.body).toBe(200)
    expect(asked.json().status).toBe('pending_approval')
    const rid = asked.json().id

    const self = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/restores/${rid}/approve`, payload: { confirm: 'shop' } }))
    expect(self.json().error.code).toBe('approval_self')
    const noName = await app.inject(as(admin2)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/restores/${rid}/approve`, payload: { confirm: '' } }))
    expect(noName.statusCode).toBe(400)

    const approving = app.inject(as(admin2)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/restores/${rid}/approve`, payload: { confirm: 'shop' } }))
    const cmd = await nextCommand('host-restore')
    expect(cmd.params.op).toBe('restore')
    expect(cmd.params.sha256).toBe(good.sha256)
    expect(String(cmd.params.url)).toContain(good.objectKey.split('/').pop())
    await result(cmd.id, { status: 'ok', exitCode: 0, stdout: JSON.stringify({ op: 'restore', into: ['shop'] }) })
    const done = await approving
    expect(done.statusCode, done.body).toBe(200)
    expect(done.json().status).toBe('restored')
    expect(done.json().approvedBy).toBe(admin2.userId)
  })

  it('an encrypted backup is never restored by Ibrahim', async () => {
    const [enc] = await db
      .insert(backupRuns)
      .values({ workspaceId: owner.workspaceId, policyId, nodeId, destinationId: destId, kind: 'mysql', target: { database: 'shop' }, status: 'succeeded', objectKey: 'x', encrypted: true, sha256: 'a'.repeat(64) })
      .returning()
    const res = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/backups/runs/${enc!.id}/restore`, payload: { confirm: 'shop' } }))
    expect(res.json().error.code).toBe('encrypted_backup')
  })

  it('downloads are admin-only signed GETs', async () => {
    const runs = await db.select().from(backupRuns).where(eq(backupRuns.policyId, policyId))
    const good = runs.find((r) => r.status === 'succeeded' && !r.encrypted)!
    expect((await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/backups/runs/${good.id}/download` }))).statusCode).toBe(403)
    const res = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/backups/runs/${good.id}/download` }))
    expect(res.statusCode, res.body).toBe(200)
    const got = await fetch(res.json().url)
    expect(await got.text()).toBe('second')
  })
})

describe('alert condition', () => {
  it('reads hours since the oldest last success, and refuses to answer with no policy', async () => {
    const hours = await evaluateBackupCheck(owner.workspaceId, { check: 'hours-since-success', nodeId, windowMs: 0 }, Date.now() + 10 * 3600_000)
    expect(hours).toBeGreaterThanOrEqual(9.9)
    const failed = await evaluateBackupCheck(owner.workspaceId, { check: 'failed-runs', nodeId, windowMs: 3600_000 })
    expect(failed).toBeGreaterThanOrEqual(2)
    await expect(evaluateBackupCheck(owner.workspaceId, { check: 'hours-since-success', nodeId: '00000000-0000-0000-0000-000000000000', windowMs: 0 })).rejects.toThrow()
  })
})
