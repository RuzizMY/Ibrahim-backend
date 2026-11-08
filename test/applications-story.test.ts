import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { deployments } from '../src/db/schema/deployments.js'
import { k8sOperations } from '../src/db/schema/k8s.js'
import { pentestFindings, pentestTargets } from '../src/db/schema/pentest.js'
import { closeQueues } from '../src/queue/index.js'
import { errorRateAround } from '../src/modules/applications/story.js'

/**
 * docs/APPS.md acceptance. Postgres + Redis required.
 *
 * The claims under test:
 *   - relationships are derived from rows other modules own (the deploy target,
 *     a security target made from the environment) and carry stable ids, a
 *     source and evidence — never a name match
 *   - a rejected derivation is hidden, restorable, and a manual one is added
 *   - the overview says what is live, what to roll back to, and why the page
 *     needs attention, each with a typed evidence link
 *   - the story puts deploys and security findings on one axis, newest first
 */

const run = Date.now()

let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
let serviceId: string
let targetId: string
let productionId: string
let securityTargetId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

beforeAll(async () => {
  app = await buildApp()
  await app.ready()

  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-story@example.com`, password: 'correct-horse-battery', name: 'story' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `story-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)
  targetId = target.json().id

  const service = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: { name: `story-svc-${run}`, targetId, strategy: 'rolling', deployConfig: { deployScript: 'echo deploy' } },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)
  serviceId = service.json().id

  const created = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/applications',
      payload: { name: `Story App ${run}`, serviceId, environments: ['staging', 'production'] },
    }),
  )
  expect(created.statusCode, created.body).toBe(201)
  appId = created.json().id
  const envs = created.json().environments as { id: string; slot: string }[]
  productionId = envs.find((e) => e.slot === 'production')!.id

  const patched = await app.inject(
    asOwner({ method: 'PATCH', url: `/api/v1/applications/${appId}/environments/${productionId}`, payload: { targetId } }),
  )
  expect(patched.statusCode, patched.body).toBe(200)

  const base = { workspaceId, serviceId, environment: 'production' as const, strategy: 'rolling' as const, triggeredBy: { kind: 'test' } }
  await db.insert(deployments).values([
    { ...base, version: 'v1.0.0', status: 'healthy', createdAt: minutesAgo(120), finishedAt: minutesAgo(118) },
    { ...base, version: 'v1.1.0', status: 'healthy', createdAt: minutesAgo(30), finishedAt: minutesAgo(28) },
    { ...base, version: 'v1.2.0', status: 'failed', error: 'health check timed out', createdAt: minutesAgo(5), finishedAt: minutesAgo(4) },
  ])

  const [st] = await db
    .insert(pentestTargets)
    .values({
      workspaceId,
      name: `story-sec-${run}`,
      sourceKind: 'application_environment',
      sourceRef: productionId,
      baseUrl: 'https://story.example.com',
      environment: 'production',
      scope: {},
      authProfile: { kind: 'none', hasSecret: false },
      rateLimits: { requestsPerSecond: 1, concurrency: 1 },
    })
    .returning()
  securityTargetId = st!.id
  await db.insert(pentestFindings).values({
    workspaceId,
    targetId: securityTargetId,
    title: 'Reflected XSS in search',
    category: 'xss',
    severity: 'high',
    confidence: 'firm',
    fingerprint: `story-${run}`,
    firstSeenAt: minutesAgo(10),
  })
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('relations', () => {
  it('derives the deploy target and the security target with stable ids and evidence', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/relations?environmentId=${productionId}` }))
    expect(res.statusCode, res.body).toBe(200)
    const rels = res.json().relations as Array<{ key: string; kind: string; entity: { type: string; id: string }; source: string; evidence: string }>
    const runsOn = rels.find((r) => r.kind === 'runs_on' && r.entity.type === 'deploy_target')
    expect(runsOn?.entity.id).toBe(targetId)
    expect(runsOn?.source).toBe('deployment')
    expect(runsOn?.evidence.length).toBeGreaterThan(0)
    expect(rels.find((r) => r.kind === 'scans')?.entity.id).toBe(securityTargetId)
  })

  it('hides a rejected derivation, restores it, and adds a manual one', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/relations` }))
    const key = (list.json().relations as Array<{ key: string; kind: string }>).find((r) => r.kind === 'scans')!.key

    const rejected = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/relations/reject`, payload: { key } }))
    expect(rejected.statusCode, rejected.body).toBe(204)
    const after = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/relations` }))
    expect(after.json().relations.some((r: { key: string }) => r.key === key)).toBe(false)
    expect(after.json().rejected.some((r: { key: string }) => r.key === key)).toBe(true)

    const restored = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/applications/${appId}/relations/${encodeURIComponent(key)}` }))
    expect(restored.statusCode, restored.body).toBe(204)

    const added = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/relations`,
        payload: { kind: 'depends_on', entityType: 'external_service', entityId: 'orders-db', entityName: 'Orders DB', environmentId: productionId },
      }),
    )
    expect(added.statusCode, added.body).toBe(201)
    expect(added.json().manual).toBe(true)
    expect(added.json().source).toBe('manual')

    const foreign = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/relations`,
        payload: { kind: 'depends_on', entityType: 'external_service', entityId: 'x', environmentId: '00000000-0000-4000-8000-000000000000' },
      }),
    )
    expect(foreign.statusCode).toBe(400)
  })
})

describe('overview', () => {
  it('names what is live, what to roll back to, and what needs attention', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/overview?environmentId=${productionId}` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.live.version).toBe('v1.1.0')
    expect(body.rollback.version).toBe('v1.0.0')
    expect(body.verdict).toBe('attention')
    const ids = (body.attention as Array<{ id: string; link: { to: string } | null }>).map((a) => a.id)
    expect(ids).toContain('latest-failed')
    expect(ids).toContain('findings')
    expect(body.attention.find((a: { id: string }) => a.id === 'findings').link.to).toBe('security_finding')
    expect(body.headline).toMatch(/v1\.1\.0 was deployed/)
    expect(body.confidence.find((c: { id: string }) => c.id === 'rollback').state).toBe('pass')
    expect(body.map.nodes.some((n: { kind: string }) => n.kind === 'app')).toBe(true)
  })
})

describe('story', () => {
  it('puts deploys and security findings on one axis, newest first', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/story?range=24h` }))
    expect(res.statusCode, res.body).toBe(200)
    const entries = res.json().entries as Array<{ kind: string; at: string; title: string }>
    expect(entries.filter((e) => e.kind === 'deploy').map((e) => e.title)).toEqual([
      expect.stringMatching(/v1\.2\.0 failed/),
      expect.stringMatching(/v1\.1\.0 deployed/),
      expect.stringMatching(/v1\.0\.0 deployed/),
    ])
    expect(entries.some((e) => e.kind === 'security')).toBe(true)
    const times = entries.map((e) => e.at)
    expect([...times].sort().reverse()).toEqual(times)
    expect(res.json().gaps.length).toBeGreaterThan(0)
  })
})

describe('story — runtime and edge changes', () => {
  const clusterId = '00000000-0000-4000-8000-0000000000c1'
  const zoneId = `zone-${run}`

  beforeAll(async () => {
    // manual relationships stand in for a kubernetes target and a Cloudflare-bound domain
    for (const payload of [
      {
        kind: 'runs_on',
        entityType: 'k8s_workload',
        entityId: 'deployments/shop/story-api',
        entityName: 'story-api',
        ref: { clusterId, namespace: 'shop' },
        environmentId: productionId,
      },
      { kind: 'routes_through', entityType: 'cloudflare_zone', entityId: zoneId, ref: { zoneId, hostname: 'story.example.com' } },
      { kind: 'routes_through', entityType: 'hostname', entityId: 'story-host', entityName: 'story.example.com', ref: { domain: 'story.example.com' } },
    ]) {
      const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/relations`, payload }))
      expect(res.statusCode, res.body).toBe(201)
    }
    await db.insert(k8sOperations).values([
      { workspaceId, clusterId, verb: 'scale', kind: 'deployments', namespace: 'shop', name: 'story-api', result: { replicas: 4 }, createdAt: minutesAgo(15) },
      // another workload in the same namespace is somebody else's
      { workspaceId, clusterId, verb: 'restart', kind: 'deployments', namespace: 'shop', name: 'billing', createdAt: minutesAgo(14) },
      // a pod the Deployment owns is this app's
      { workspaceId, clusterId, verb: 'delete', kind: 'pods', namespace: 'shop', name: 'story-api-7d9f-abcde', createdAt: minutesAgo(13) },
    ])
    await db.insert(auditLogs).values([
      { workspaceId, action: 'cloudflare.cache.purge', resourceType: 'cloudflare_zone', resourceId: zoneId, metadata: { zoneId, scope: 'everything', count: 0 }, createdAt: minutesAgo(12) },
      { workspaceId, action: 'cloudflare.dns.create', resourceType: 'cloudflare_dns_record', resourceId: 'r1', metadata: { zoneId, name: 'story.example.com', type: 'CNAME' }, createdAt: minutesAgo(11) },
      // a DNS change for another hostname in a shared zone is not this app's
      { workspaceId, action: 'cloudflare.dns.create', resourceType: 'cloudflare_dns_record', resourceId: 'r2', metadata: { zoneId, name: 'other.example.com', type: 'A' }, createdAt: minutesAgo(10) },
    ])
  })

  it('shows k8s actions on its workload and Cloudflare changes for its hostnames only', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/story?range=24h` }))
    expect(res.statusCode, res.body).toBe(200)
    const entries = res.json().entries as Array<{ kind: string; title: string }>
    const ops = entries.filter((e) => e.kind === 'k8s_operation').map((e) => e.title)
    expect(ops).toEqual(expect.arrayContaining([expect.stringMatching(/story-api scaled to 4/), expect.stringMatching(/story-api-7d9f-abcde deleted/)]))
    expect(ops.some((t) => t.includes('billing'))).toBe(false)
    const edge = entries.filter((e) => e.kind === 'edge_change').map((e) => e.title)
    expect(edge).toEqual(expect.arrayContaining(['Cache purged', 'DNS record added for story.example.com']))
    expect(edge.some((t) => t.includes('other.example.com'))).toBe(false)
  })

  it('says live Kubernetes warnings are an hour deep, and names a cluster it could not read', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/story?range=24h` }))
    const gaps = res.json().gaps as string[]
    expect(gaps.some((g) => /last hour only/.test(g))).toBe(true)
    expect(gaps.some((g) => /shop\/story-api could not be read/.test(g))).toBe(true)
  })
})

describe('errorRateAround', () => {
  const at = Date.parse('2026-11-08T10:00:00Z')
  const now = at + 30 * 60_000
  const point = (offsetMin: number, value: number) => ({ time: new Date(at + offsetMin * 60_000).toISOString(), value })

  it('compares equal windows either side of the deploy', () => {
    const series = {
      requests: [point(-20, 1000), point(-10, 1000), point(10, 1000), point(20, 1000)],
      errors: [point(-20, 1), point(-10, 1), point(10, 40), point(20, 42)],
    }
    const r = errorRateAround({ series } as never, at, now)!
    expect(r.before).toBeCloseTo(0.1)
    expect(r.after).toBeCloseTo(4.1)
  })

  it('says nothing when either window had no traffic', () => {
    const series = { requests: [point(10, 1000)], errors: [point(10, 5)] }
    expect(errorRateAround({ series } as never, at, now)).toBeNull()
  })
})
