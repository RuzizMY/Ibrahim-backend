import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq, inArray } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { buildHosts, platformSettings, platformSettingVersions, type BuildHostRow } from '../src/db/schema/platform-settings.js'
import { loadPlatformSettings, parseSettingValue, resetPlatformSettingsForTest } from '../src/lib/platform-settings/index.js'
import { PLATFORM_SETTINGS } from '../src/lib/platform-settings/registry.js'
import { createRedis } from '../src/redis.js'
import {
  currentBuildHost,
  envBuildHost,
  setCurrentBuildHost,
  withBuildHostSlot,
  type RuntimeBuildHost,
} from '../src/modules/pipelines/build-host-context.js'
import { buildHostId } from '../src/modules/pipelines/buildlock.js'
import { placeRun, rankHosts, resetHostHealth, runSlotKey, toRuntimeHost } from '../src/modules/pipelines/build-hosts.js'
import { dockerOptionsFor } from '../src/modules/pipelines/dockerhost.js'
import { resolvePool } from '../src/modules/pipelines/imagebuild/pool.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/PLATFORM_SETTINGS.md P0 (settings overlaid onto config) and P1 (build-host
 * registry + placement). Hosts made through the routes are created DISABLED: the
 * database is shared with every other test file, and an enabled host would place
 * their pipeline runs. Placement itself is tested against an injected registry.
 */

const run = Date.now()
const email = (who: string) => `ps${run}-${who}@example.com`
const PASSWORD = 'correct-horse-battery'
const FAKE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n'

let app: FastifyInstance
interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let editor: Actor
const redis = createRedis('platform-settings-test')
const hostIds: string[] = []
const touchedKeys = ['PIPELINE_JOB_TIMEOUT_MS', 'PIPELINE_LOG_MAX_LINES', 'PIPELINE_WORKER_CONCURRENCY']

async function register(who: string): Promise<Actor> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: email(who), password: PASSWORD, name: who } })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
}
const call = (a: Actor, opts: InjectOptions) =>
  app.inject({ ...opts, headers: { cookie: a.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) } })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  editor = await register('editor')
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${owner.workspaceId}/members`,
    headers: { cookie: owner.cookie },
    payload: { email: email('editor'), role: 'editor' },
  })
  expect(res.statusCode, res.body).toBe(201)
  await db.delete(platformSettings).where(inArray(platformSettings.key, touchedKeys))
})

afterAll(async () => {
  await db.delete(platformSettings).where(inArray(platformSettings.key, touchedKeys))
  await db.delete(platformSettingVersions).where(inArray(platformSettingVersions.key, touchedKeys))
  if (hostIds.length) await db.delete(buildHosts).where(inArray(buildHosts.id, hostIds))
  delete process.env.PIPELINE_LOG_MAX_LINES
  resetPlatformSettingsForTest()
  await redis.quit()
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('P0 — values mean what the env value would', () => {
  it('parses with the config.ts field', () => {
    expect(parseSettingValue('PIPELINE_JOB_TIMEOUT_MS', '1800000')).toEqual({ ok: true, value: 1_800_000 })
    expect(parseSettingValue('PIPELINE_JOB_TIMEOUT_MS', '5').ok).toBe(false) // min 1000
    expect(parseSettingValue('PIPELINE_IMAGE_BUILDER', 'podman').ok).toBe(false)
    // envFlag: "false" is false, not a truthy string
    expect(parseSettingValue('PIPELINE_DOCKER_LAYER_CACHE', 'false')).toEqual({ ok: true, value: false })
  })

  it('every registry key is a real config field', () => {
    for (const def of PLATFORM_SETTINGS) expect(def.key in config, def.key).toBe(true)
  })
})

describe('P0 — routes', () => {
  it('only a workspace owner is a platform admin', async () => {
    const access = await call(editor, { method: 'GET', url: '/api/v1/platform/access' })
    expect(access.json()).toMatchObject({ admin: false })
    expect((await call(editor, { method: 'GET', url: '/api/v1/platform/settings' })).statusCode).toBe(403)
    expect((await call(owner, { method: 'GET', url: '/api/v1/platform/access' })).json()).toMatchObject({ admin: true })
  })

  it('a database value is applied to config live, recorded, and reset', async () => {
    const before = config.PIPELINE_JOB_TIMEOUT_MS
    const put = await call(owner, { method: 'PUT', url: '/api/v1/platform/settings/PIPELINE_JOB_TIMEOUT_MS', payload: { value: '2700000' } })
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().setting).toMatchObject({ value: '2700000', source: 'database' })
    expect(config.PIPELINE_JOB_TIMEOUT_MS).toBe(2_700_000)

    const hist = await call(owner, { method: 'GET', url: '/api/v1/platform/settings/PIPELINE_JOB_TIMEOUT_MS/history' })
    expect(hist.json().history[0]).toMatchObject({ newValue: '2700000', changedBy: { email: email('owner') } })

    const reset = await call(owner, { method: 'DELETE', url: '/api/v1/platform/settings/PIPELINE_JOB_TIMEOUT_MS' })
    expect(reset.json().setting).toMatchObject({ source: 'default' })
    expect(config.PIPELINE_JOB_TIMEOUT_MS).toBe(before)
  })

  it('refuses an invalid value and a key outside the registry', async () => {
    const bad = await call(owner, { method: 'PUT', url: '/api/v1/platform/settings/PIPELINE_JOB_TIMEOUT_MS', payload: { value: 'soon' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('invalid_setting_value')
    const secret = await call(owner, { method: 'PUT', url: '/api/v1/platform/settings/VAULT_MASTER_KEY', payload: { value: 'x' } })
    expect(secret.statusCode).toBe(404)
  })

  it('the environment wins: a pinned key cannot be written, and a stored value for it is ignored', async () => {
    process.env.PIPELINE_LOG_MAX_LINES = '1234'
    const res = await call(owner, { method: 'PUT', url: '/api/v1/platform/settings/PIPELINE_LOG_MAX_LINES', payload: { value: '99' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('setting_pinned_by_env')
    // a row written behind the API's back is still not applied
    const was = config.PIPELINE_LOG_MAX_LINES
    await db.insert(platformSettings).values({ key: 'PIPELINE_LOG_MAX_LINES', value: '99' })
    await loadPlatformSettings()
    expect(config.PIPELINE_LOG_MAX_LINES).toBe(was)
    const list = (await call(owner, { method: 'GET', url: '/api/v1/platform/settings' })).json()
    expect(list.settings.find((s: { key: string }) => s.key === 'PIPELINE_LOG_MAX_LINES')).toMatchObject({ source: 'env', pinned: true })
    await db.delete(platformSettings).where(eq(platformSettings.key, 'PIPELINE_LOG_MAX_LINES'))
    delete process.env.PIPELINE_LOG_MAX_LINES
  })

  it('an invalid row is skipped at load, never applied', async () => {
    const was = config.PIPELINE_WORKER_CONCURRENCY
    await db.insert(platformSettings).values({ key: 'PIPELINE_WORKER_CONCURRENCY', value: '-3' })
    await loadPlatformSettings()
    expect(config.PIPELINE_WORKER_CONCURRENCY).toBe(was)
    await db.delete(platformSettings).where(eq(platformSettings.key, 'PIPELINE_WORKER_CONCURRENCY'))
    await loadPlatformSettings()
  })
})

describe('P1 — build host routes', () => {
  it('an ssh host needs a key; the key is never returned', async () => {
    const noKey = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts',
      payload: { name: `b-${run}`, dockerHost: 'ssh://ibrahim-build@10.0.0.9', enabled: false },
    })
    expect(noKey.statusCode).toBe(400)
    expect(noKey.json().error.code).toBe('ssh_key_required')

    const res = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts',
      payload: {
        name: `b-${run}`,
        dockerHost: 'ssh://ibrahim-build@10.0.0.9',
        sshPrivateKey: FAKE_KEY,
        enabled: false,
        maxRuns: 4,
        buildkitAddr: 'tcp://buildkitd-b:1234',
        buildkitNetwork: 'ibrahim-build',
      },
    })
    expect(res.statusCode, res.body).toBe(201)
    const host = res.json().host
    hostIds.push(host.id)
    expect(host).toMatchObject({ machine: '10.0.0.9', sshKeySet: true, maxRuns: 4, runsInUse: 0 })
    expect(JSON.stringify(host)).not.toContain('OPENSSH')

    const dup = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts',
      payload: { name: `b-${run}`, dockerHost: 'tcp://10.0.0.10:2375', enabled: false },
    })
    expect(dup.statusCode).toBe(409)

    const list = (await call(owner, { method: 'GET', url: '/api/v1/platform/build-hosts' })).json()
    expect(list.hosts.some((h: { id: string }) => h.id === host.id)).toBe(true)
    expect((await call(editor, { method: 'GET', url: '/api/v1/platform/build-hosts' })).statusCode).toBe(403)
  })

  it('refuses a malformed address and a BuildKit address that is not tcp://', async () => {
    const bad = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts',
      payload: { name: `c-${run}`, dockerHost: 'http://10.0.0.9', enabled: false },
    })
    expect(bad.statusCode).toBe(400)
    const bk = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts',
      payload: { name: `c-${run}`, dockerHost: 'tcp://10.0.0.9:2375', buildkitAddr: 'buildkitd:1234', enabled: false },
    })
    expect(bk.statusCode).toBe(400)
  })

  it('Test reports an unreachable host without throwing', async () => {
    const res = await call(owner, {
      method: 'POST',
      url: '/api/v1/platform/build-hosts/test',
      payload: { name: 'probe', dockerHost: 'tcp://127.0.0.1:1' },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().check).toMatchObject({ ok: false })
  })

  it('refuses to delete a host while a run holds a slot there', async () => {
    const id = hostIds[0]!
    await redis.set(runSlotKey(id, 0), 'held', 'PX', 10_000)
    const busy = await call(owner, { method: 'DELETE', url: `/api/v1/platform/build-hosts/${id}` })
    expect(busy.statusCode).toBe(409)
    expect(busy.json().error.code).toBe('build_host_busy')
    await redis.del(runSlotKey(id, 0))
    const ok = await call(owner, { method: 'DELETE', url: `/api/v1/platform/build-hosts/${id}` })
    expect(ok.statusCode).toBe(204)
  })
})

// ---- placement, against an injected registry -------------------------------------------------

function fakeHost(id: string, over: Partial<BuildHostRow> = {}): { row: BuildHostRow; host: RuntimeBuildHost } {
  const now = new Date().toISOString()
  const row: BuildHostRow = {
    id,
    name: `h-${id.slice(-4)}`,
    dockerHost: `tcp://10.9.0.${id.slice(-1)}:2375`,
    enabled: true,
    draining: false,
    maxRuns: 2,
    buildSlots: 1,
    buildkitAddr: 'tcp://buildkitd:1234',
    buildkitNetwork: 'ibrahim-build',
    buildkitConcurrency: 3,
    lastCheck: null,
    createdBy: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  }
  return { row, host: toRuntimeHost(row, { sshKey: null, sshPassphrase: null }) }
}

const uid = (n: number) => `00000000-0000-4000-8000-${String(run).slice(-8)}000${n}`

describe('P1 — placement', () => {
  it('no enabled host → DOCKER_HOST, exactly as before', async () => {
    const a = fakeHost(uid(1), { enabled: false })
    const p = await placeRun({ redis, projectId: 'p1', registry: { hosts: [a.host], rows: [a.row] } })
    expect(p.kind).toBe('placed')
    if (p.kind === 'placed') {
      expect(p.lease.host.source).toBe('env')
      await p.lease.release()
    }
  })

  it('the same project lands on the same host; others spread', () => {
    const hosts = [1, 2, 3].map((n) => fakeHost(uid(n)).host)
    const first = rankHosts(hosts, 'project-a')[0]!.id
    for (let i = 0; i < 5; i++) expect(rankHosts([...hosts].reverse(), 'project-a')[0]!.id).toBe(first)
    const leaders = new Set(Array.from({ length: 30 }, (_, i) => rankHosts(hosts, `p-${i}`)[0]!.id))
    expect(leaders.size).toBeGreaterThan(1)
  })

  it('takes run slots up to maxRuns, then the next host, then reports full', async () => {
    const a = fakeHost(uid(4), { maxRuns: 1 })
    const b = fakeHost(uid(5), { maxRuns: 1 })
    const registry = { hosts: [a.host, b.host], rows: [a.row, b.row] }
    const ping = async () => null
    const first = await placeRun({ redis, projectId: 'px', registry, ping })
    const second = await placeRun({ redis, projectId: 'px', registry, ping })
    const third = await placeRun({ redis, projectId: 'px', registry, ping })
    expect(first.kind).toBe('placed')
    expect(second.kind).toBe('placed')
    if (first.kind === 'placed' && second.kind === 'placed') {
      expect(new Set([first.lease.host.id, second.lease.host.id]).size).toBe(2)
    }
    expect(third.kind).toBe('full')
    if (first.kind === 'placed') await first.lease.release()
    const again = await placeRun({ redis, projectId: 'px', registry, ping })
    expect(again.kind).toBe('placed')
    for (const p of [second, again]) if (p.kind === 'placed') await p.lease.release()
  })

  it('skips a host whose Docker does not answer, and drains', async () => {
    resetHostHealth()
    const a = fakeHost(uid(6))
    const b = fakeHost(uid(7))
    const down = rankHosts([a.host, b.host], 'py')[0]!.id
    const p = await placeRun({
      redis,
      projectId: 'py',
      registry: { hosts: [a.host, b.host], rows: [a.row, b.row] },
      ping: async (h) => (h.id === down ? 'connection refused' : null),
    })
    expect(p.kind).toBe('placed')
    if (p.kind === 'placed') {
      expect(p.lease.host.id).not.toBe(down)
      expect(p.lease.skipped.join()).toMatch(/connection refused/)
      await p.lease.release()
    }
    resetHostHealth()
    const drained = await placeRun({
      redis,
      projectId: 'py',
      registry: { hosts: [a.host], rows: [{ ...a.row, draining: true }] },
      ping: async () => null,
    })
    expect(drained).toMatchObject({ kind: 'full', reason: 'every build host is draining' })
  })

  it('a placed run sees its host everywhere: slot key, BuildKit pool, network', async () => {
    const a = fakeHost(uid(8))
    const envKey = buildHostId()
    await withBuildHostSlot(async () => {
      setCurrentBuildHost(a.host)
      expect(currentBuildHost().name).toBe(a.row.name)
      expect(buildHostId()).not.toBe(envKey)
      const pool = await resolvePool()
      expect(pool.builders).toEqual([{ name: a.row.name, addr: 'tcp://buildkitd:1234', concurrency: 3, workspaces: null }])
    })
    // outside the run, DOCKER_HOST again
    expect(currentBuildHost().source).toBe('env')
    expect(buildHostId()).toBe(envKey)
    expect(envBuildHost().buildSlots).toBe(config.PIPELINE_DOCKER_BUILD_SLOTS)
  })
})

describe('P1 — docker client options', () => {
  it('ssh carries user, port and key; never the env TLS bundle', () => {
    const o = dockerOptionsFor({ dockerHost: 'ssh://ibrahim-build@10.0.1.5:2222', sshKey: FAKE_KEY, sshPassphrase: 'pw' })
    expect(o).toMatchObject({ protocol: 'ssh', host: '10.0.1.5', port: 2222, username: 'ibrahim-build', sshOptions: { privateKey: FAKE_KEY, passphrase: 'pw' } })
    expect(o.ca).toBeUndefined()
    expect(dockerOptionsFor({ dockerHost: 'ssh://u@h', sshKey: null, sshPassphrase: null })).toMatchObject({ port: 22 })
  })

  it('tcp and unix', () => {
    expect(dockerOptionsFor({ dockerHost: 'tcp://10.0.1.5', sshKey: null, sshPassphrase: null })).toMatchObject({ protocol: 'http', port: 2375 })
    expect(dockerOptionsFor({ dockerHost: 'unix:///run/docker.sock', sshKey: null, sshPassphrase: null })).toEqual({ socketPath: '/run/docker.sock' })
  })
})
