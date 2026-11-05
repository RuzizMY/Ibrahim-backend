import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { cloudAccounts } from '../src/db/schema/cloud-accounts.js'
import { vault } from '../src/lib/vault.js'
import { newId } from '../src/lib/ids.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 14.2 acceptance tests. Postgres + Redis required. The DigitalOcean
 * provider driver is pointed at an in-process mock (DO_API_BASE) — no external
 * network. Signature-heavy providers (aws/gcp/azure) are covered at the
 * validation + error-mapping layer only (live calls need real credentials).
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let editor: Actor
let viewer: Actor
let writeToken: string

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions): InjectOptions => asActor(owner, opts)

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

async function addMember(who: string, role: string): Promise<Actor> {
  const actor = await register(who)
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-${who}@example.com`, role },
    }),
  )
  expect(add.statusCode).toBe(201)
  return { ...actor, workspaceId: owner.workspaceId }
}

// --- DigitalOcean mock ----------------------------------------------------

let doServer: Server
/** flip to make the mock reject the token or fail a resource call */
const doState = { authOk: true, dropletsStatus: 200 }

function startDoMock(): Promise<void> {
  const port = Number(new URL(config.DO_API_BASE).port)
  doServer = createServer((req, res) => {
    const auth = req.headers.authorization ?? ''
    if (!doState.authOk || !auth.startsWith('Bearer ')) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'unauthorized', message: 'bad token' }))
      return
    }
    const url = req.url ?? ''
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.startsWith('/v2/account')) return send(200, { account: { email: 'ops@example.com', status: 'active' } })
    if (url.startsWith('/v2/droplets')) {
      if (doState.dropletsStatus !== 200) return send(doState.dropletsStatus, { message: 'boom' })
      // `per_page=200` contains the substring `page=2`, so read the param itself
      if (new URL(url, 'http://do.test').searchParams.get('page') === '2') {
        return send(200, {
          droplets: [{ id: 102, name: 'worker-1', status: 'off', region: { slug: 'nyc3' }, size_slug: 's-2vcpu-2gb' }],
          links: {},
        })
      }
      return send(200, {
        droplets: [{
          id: 101,
          name: 'web-1',
          status: 'active',
          region: { slug: 'nyc3' },
          size_slug: 's-1vcpu-1gb',
          vcpus: 1,
          memory: 1024,
          disk: 25,
          vpc_uuid: 'vpc-1',
          volume_ids: ['vol-1'],
          tags: ['web'],
          networks: { v4: [{ ip_address: '10.0.0.2', type: 'private' }, { ip_address: '203.0.113.10', type: 'public' }] },
        }],
        links: { pages: { next: `${config.DO_API_BASE}/v2/droplets?per_page=200&page=2` } },
      })
    }
    if (url.startsWith('/v2/vpc_peerings')) {
      return send(200, { vpc_peerings: [{ id: 'peer-1', name: 'primary-peer', status: 'ACTIVE', vpc_ids: ['vpc-1', 'vpc-2'] }] })
    }
    if (url.startsWith('/v2/vpcs')) {
      return send(200, { vpcs: [{ id: 'vpc-1', name: 'production', region: 'nyc3', ip_range: '10.0.0.0/20', default: true }] })
    }
    if (url.startsWith('/v2/firewalls')) {
      return send(200, { firewalls: [{ id: 'fw-1', name: 'web-firewall', status: 'succeeded', droplet_ids: [101] }] })
    }
    if (url.startsWith('/v2/volumes')) {
      return send(200, { volumes: [{ id: 'vol-1', name: 'web-data', region: { slug: 'nyc3' }, size_gigabytes: 50, droplet_ids: [101] }] })
    }
    if (url.startsWith('/v2/databases')) {
      return send(200, {
        databases: [{
          id: 'db-1',
          name: 'orders',
          status: 'online',
          region: 'nyc3',
          engine: 'pg',
          private_network_uuid: 'vpc-1',
          connection: { host: 'orders.example.test', port: 25060, password: 'must-not-leak' },
        }],
      })
    }
    if (url.startsWith('/v2/load_balancers')) {
      return send(200, {
        load_balancers: [{ id: 'lb-1', name: 'public-lb', status: 'active', region: { slug: 'nyc3' }, vpc_uuid: 'vpc-1', droplet_ids: [101] }],
      })
    }
    if (url.startsWith('/v2/kubernetes/clusters')) {
      return send(200, {
        kubernetes_clusters: [{ id: 'k8s-1', name: 'platform', region: 'nyc3', status: { state: 'running' }, vpc_uuid: 'vpc-1', node_pools: [] }],
      })
    }
    if (url.startsWith('/v2/apps')) {
      return send(200, {
        apps: [{ id: 'app-1', spec: { name: 'api', region: 'nyc', envs: [{ key: 'PASSWORD', value: 'must-not-leak' }] }, active_deployment: { phase: 'ACTIVE' } }],
      })
    }
    if (url.startsWith('/v2/cdn/endpoints')) {
      return send(200, { endpoints: [{ id: 'cdn-1', origin: 'assets.nyc3.digitaloceanspaces.com', endpoint: 'assets.nyc3.cdn.digitaloceanspaces.com' }] })
    }
    if (url.startsWith('/v2/reserved_ips')) {
      return send(200, { reserved_ips: [{ ip: '203.0.113.10', region: { slug: 'nyc3' }, droplet: { id: 101, name: 'web-1' } }] })
    }
    if (url.startsWith('/v2/domains')) {
      return send(200, { domains: [{ name: 'example.test', ttl: 1800, zone_file: 'must-not-leak' }] })
    }
    if (url.startsWith('/v2/snapshots')) {
      return send(200, { snapshots: [{ id: 'snap-1', name: 'web-snapshot', regions: ['nyc3'], resource_id: '101', resource_type: 'droplet' }] })
    }
    if (url.startsWith('/v2/functions/namespaces')) {
      return send(200, { namespaces: [{ namespace: 'fn-1', label: 'workers', region: 'nyc3', key: 'must-not-leak' }] })
    }
    if (url.startsWith('/v2/registries')) {
      return send(200, { registries: [{ name: 'images', region: 'nyc3', storage_usage_bytes: 1024 }] })
    }
    if (url.startsWith('/v2/customers/my/balance')) return send(200, { month_to_date_usage: '12.34' })
    return send(404, { message: 'not found' })
  })
  return new Promise((resolve) => doServer.listen(port, '127.0.0.1', () => resolve()))
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('caowner')
  editor = await addMember('caeditor', 'editor')
  viewer = await addMember('caviewer', 'viewer')
  const tok = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/api-tokens', payload: { name: 'ca-tok', scopes: ['write:infra', 'read:*'] } }),
  )
  expect(tok.statusCode).toBe(201)
  writeToken = tok.json().token
  await startDoMock()
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
  await new Promise<void>((resolve) => doServer.close(() => resolve()))
})

/** Create a digitalocean account via the API; returns the serialized body. */
async function createDo(name: string, token = 'do-secret-token'): Promise<Record<string, any>> {
  const res = await app.inject(
    asActor(editor, {
      method: 'POST',
      url: '/api/v1/cloud-accounts',
      payload: { name, provider: 'digitalocean', secrets: { token } },
    }),
  )
  expect(res.statusCode).toBe(201)
  return res.json()
}

describe('cloud-accounts CRUD + masking', () => {
  it('creates a digitalocean account, pings on create, masks secrets', async () => {
    doState.authOk = true
    const acct = await createDo('do-prod')
    expect(acct.provider).toBe('digitalocean')
    expect(acct.status).toBe('connected')
    expect(acct.secrets).toEqual({ token: { set: true } })
    // plaintext never serialized
    expect(JSON.stringify(acct)).not.toContain('do-secret-token')
  })

  it('stores status=error when the provider rejects the credentials', async () => {
    doState.authOk = false
    const acct = await createDo('do-bad', 'wrong')
    expect(acct.status).toBe('error')
    expect(acct.statusMessage).toBeTruthy()
    doState.authOk = true
  })

  it('lists, filters by provider, gets, patches, deletes', async () => {
    const created = await createDo('do-crud')
    const list = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/cloud-accounts?provider=digitalocean' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.some((a: any) => a.id === created.id)).toBe(true)

    const got = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${created.id}` }))
    expect(got.statusCode).toBe(200)
    expect(got.json().name).toBe('do-crud')

    const patched = await app.inject(
      asActor(editor, { method: 'PATCH', url: `/api/v1/cloud-accounts/${created.id}`, payload: { name: 'do-renamed' } }),
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().name).toBe('do-renamed')

    const del = await app.inject(asActor(editor, { method: 'DELETE', url: `/api/v1/cloud-accounts/${created.id}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${created.id}` }))
    expect(gone.statusCode).toBe(404)
    // vault purged on delete
    expect(await vault.getAll('cloud', created.id)).toEqual({})
  })

  it('patch clearing a secret with null resets status to unknown', async () => {
    const acct = await createDo('do-patch-secret')
    const res = await app.inject(
      asActor(editor, {
        method: 'PATCH',
        url: `/api/v1/cloud-accounts/${acct.id}`,
        payload: { secrets: { token: null } },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('unknown')
    expect(res.json().secrets).toEqual({})
  })
})

describe('validation', () => {
  it('rejects unknown secret keys', async () => {
    const res = await app.inject(
      asActor(editor, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'x', provider: 'digitalocean', secrets: { nope: 'v' } },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_secret_keys')
  })

  it('rejects invalid provider config', async () => {
    const res = await app.inject(
      asActor(editor, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'x', provider: 'cloudflare', config: {}, secrets: { apiToken: 't' } },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_config')
  })

  it('rejects non-JSON gcp serviceAccountJson', async () => {
    const res = await app.inject(
      asActor(editor, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'x', provider: 'gcp', config: { projectId: 'p' }, secrets: { serviceAccountJson: 'not json' } },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_secret')
  })

  it('rejects changing the provider', async () => {
    const acct = await createDo('do-immutable')
    const res = await app.inject(
      asActor(editor, {
        method: 'PATCH',
        url: `/api/v1/cloud-accounts/${acct.id}`,
        payload: { provider: 'aws' },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('provider_immutable')
  })
})

describe('reveal (credential-class)', () => {
  it('admin+session returns plaintext and audits', async () => {
    const acct = await createDo('do-reveal')
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/cloud-accounts/${acct.id}/reveal` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().secrets).toEqual({ token: 'do-secret-token' })
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'cloud_account.reveal'), eq(auditLogs.resourceId, acct.id)))
      .limit(1)
    expect(audit).toBeTruthy()
  })

  it('rejects a bearer API token (session-only)', async () => {
    const acct = await createDo('do-reveal-tok')
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/cloud-accounts/${acct.id}/reveal`,
      headers: { authorization: `Bearer ${writeToken}`, 'x-workspace-id': owner.workspaceId },
    })
    expect(res.statusCode).toBe(403)
  })

  it('rejects a non-admin member', async () => {
    const acct = await createDo('do-reveal-viewer')
    const res = await app.inject(asActor(viewer, { method: 'POST', url: `/api/v1/cloud-accounts/${acct.id}/reveal` }))
    expect(res.statusCode).toBe(403)
  })
})

describe('test / resources / cost', () => {
  it('POST /:id/test re-pings and persists health', async () => {
    doState.authOk = true
    const acct = await createDo('do-test')
    const res = await app.inject(asActor(editor, { method: 'POST', url: `/api/v1/cloud-accounts/${acct.id}/test` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
    const fresh = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}` }))
    expect(fresh.json().status).toBe('connected')
    expect(fresh.json().lastCheckedAt).toBeTruthy()
  })

  it('GET /:id/resources enumerates and filters by type', async () => {
    doState.authOk = true
    doState.dropletsStatus = 200
    const acct = await createDo('do-res')
    const res = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/resources` }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items
    expect(items.some((r: any) => r.type === 'compute' && r.name === 'web-1')).toBe(true)
    expect(items.some((r: any) => r.type === 'compute' && r.name === 'worker-1')).toBe(true) // pagination
    expect(items.some((r: any) => r.metadata.service === 'vpc' && r.id === 'vpc-1')).toBe(true)
    expect(items.some((r: any) => r.metadata.service === 'volume' && r.metadata.dropletIds.includes('101'))).toBe(true)
    expect(items.some((r: any) => r.metadata.service === 'kubernetes' && r.metadata.vpcId === 'vpc-1')).toBe(true)
    expect(items.some((r: any) => r.metadata.service === 'functions' && r.name === 'workers')).toBe(true)
    expect(JSON.stringify(items)).not.toContain('must-not-leak')

    const filtered = await app.inject(
      asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/resources?type=database` }),
    )
    expect(filtered.json().items.every((r: any) => r.type === 'database')).toBe(true)
    expect(filtered.json().items[0].metadata.publicEndpoint).toEqual({ host: 'orders.example.test', port: 25060 })
  })

  it('GET /:id/resources maps a provider failure to 502', async () => {
    doState.authOk = true
    doState.dropletsStatus = 500
    const acct = await createDo('do-res-fail')
    const res = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/resources` }))
    expect(res.statusCode).toBe(502)
    expect(res.json().error.code).toBe('provider_unreachable')
    doState.dropletsStatus = 200
  })

  it('GET /:id/cost returns a billing breakdown', async () => {
    doState.authOk = true
    const acct = await createDo('do-cost')
    const res = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/cost` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.provider).toBe('digitalocean')
    expect(body.total).toBeCloseTo(12.34)
    expect(body.period.from).toBeTruthy()
  })

  it('GET /:id/observed-cpu refuses a provider with no platform CPU metric', async () => {
    const acct = await createDo('do-observed-cpu')
    const res = await app.inject(
      asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/observed-cpu?resourceId=101` }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('cpu_metrics_unsupported')
  })

  it('GET /:id/metrics rejects a non-aws provider with 400', async () => {
    const acct = await createDo('do-metrics')
    const res = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}/metrics` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('metrics_unsupported')
  })

  it('GET /:id/cost returns 403 billing_scope_missing for a provider without a cost API', async () => {
    // insert a cloudflare row directly so create-time ping never touches the network
    const id = newId()
    await db.insert(cloudAccounts).values({
      id,
      workspaceId: owner.workspaceId,
      name: 'cf-nocost',
      provider: 'cloudflare',
      config: { accountId: 'acc123' },
      createdBy: owner.userId,
    })
    await vault.put(owner.workspaceId, 'cloud', id, 'apiToken', 'cf-token')
    const res = await app.inject(asActor(viewer, { method: 'GET', url: `/api/v1/cloud-accounts/${id}/cost` }))
    expect(res.statusCode).toBe(403)
  })
})

describe('scoping', () => {
  it('hides accounts from other workspaces (404)', async () => {
    const acct = await createDo('do-scope')
    const stranger = await register('castranger')
    const res = await app.inject(
      asActor(stranger, { method: 'GET', url: `/api/v1/cloud-accounts/${acct.id}` }),
    )
    expect(res.statusCode).toBe(404)
  })
})
