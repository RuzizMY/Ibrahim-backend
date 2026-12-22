import { eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { alertRules } from '../src/db/schema/alerts.js'
import { k8sResourceCache } from '../src/db/schema/k8s.js'
import { conditionSchema, K8S_DEFAULT_POD_STATUSES, type K8sAlertQuery } from '../src/modules/alerts/schemas.js'
import { K8S_ALERT_PACK } from '../src/modules/k8s/alert-pack.js'
import { evaluateK8sCheck } from '../src/modules/k8s/alerts.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_5 K3 — the `pod-status` check and the default rule pack.
 *
 * What can lie here: an OOMKilled container that restarted and now reads
 * Running, an eviction that has no container status to carry its reason, a
 * second cluster quietly putting back a rule the operator deleted, and a pack
 * installed twice leaving two of everything.
 */

const run = Date.now()

// never contacted with a usable answer — the probe after create is allowed to fail
const KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
  - name: c
    cluster: { server: 'https://127.0.0.1:1' }
contexts:
  - name: c
    context: { cluster: c, user: u }
current-context: c
users:
  - name: u
    user: { token: t }
`

let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }
let clusterId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

const packRules = () =>
  db
    .select()
    .from(alertRules)
    .where(eq(alertRules.workspaceId, owner.workspaceId))
    .then((rows) => rows.filter((r) => (r.labels as Record<string, string>).pack === K8S_ALERT_PACK))

async function createCluster(name: string, extra: Record<string, unknown> = {}) {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/k8s/clusters',
      payload: { name, connect: { mode: 'kubeconfig', kubeconfig: KUBECONFIG }, ...extra },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const query = (extra: Record<string, unknown> = {}): K8sAlertQuery =>
  conditionSchema.parse({
    query: { kind: 'k8s', check: 'pod-status', ...extra },
    operator: '>',
    threshold: 0,
    evaluateEvery: '1m',
  }).query as K8sAlertQuery

const pod = (name: string, status: string, detail: Record<string, unknown> = {}, namespace = 'default') => ({
  workspaceId: owner.workspaceId,
  clusterId,
  kind: 'pods',
  namespace,
  name,
  status,
  summary: { detail },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-k8spack@example.com`, password: 'correct-horse-battery', name: 'k8spack' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('default alert pack', () => {
  it('arrives with the first cluster, with no channels and nothing scoped to that cluster', async () => {
    const cluster = await createCluster(`pack-a-${run}`)
    clusterId = cluster.id
    expect(cluster.alertRulesCreated).toBe(7)

    const rules = await packRules()
    expect(rules.map((r) => (r.labels as Record<string, string>).check).sort()).toEqual(
      ['cluster-unreachable', 'crashloop', 'node-not-ready', 'pod-status', 'pods-pending', 'pvc-unbound', 'replicas-unavailable'],
    )
    for (const rule of rules) {
      const condition = rule.condition as { query: Record<string, unknown>; operator: string; threshold: number }
      expect(condition.query.clusterId).toBeUndefined()
      expect([condition.operator, condition.threshold]).toEqual(['>', 0])
      expect(rule.channels).toEqual([])
      expect(rule.enabled).toBe(true)
    }
    const podStatus = rules.find((r) => (r.labels as Record<string, string>).check === 'pod-status')!
    expect((podStatus.condition as { query: { statuses: string[] } }).query.statuses).toEqual([...K8S_DEFAULT_POD_STATUSES])
  }, 60_000)

  it('is not brought again by a second cluster, even after a rule was deleted', async () => {
    const [gone] = await packRules()
    await db.delete(alertRules).where(eq(alertRules.id, gone!.id))

    const second = await createCluster(`pack-b-${run}`)
    expect(second.alertRulesCreated).toBe(0)
    expect(await packRules()).toHaveLength(6)
  }, 60_000)

  it('puts back only what is missing when installed by hand', async () => {
    const first = await app.inject(asOwner({ method: 'POST', url: '/api/v1/k8s/alert-pack' }))
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json().created).toHaveLength(1)
    expect(first.json().skipped).toHaveLength(6)

    const again = await app.inject(asOwner({ method: 'POST', url: '/api/v1/k8s/alert-pack' }))
    expect(again.json().created).toHaveLength(0)
    expect(await packRules()).toHaveLength(7)
  })
})

describe('pod-status check', () => {
  beforeAll(async () => {
    await db.insert(k8sResourceCache).values([
      pod('healthy', 'Running', { containers: [{ name: 'app', lastTerminationReason: null }] }),
      pod('no-image', 'ImagePullBackOff'),
      // restarted after the kernel killed it: the status no longer says so
      pod('oom-then-up', 'Running', { containers: [{ name: 'app', lastTerminationReason: 'OOMKilled' }] }),
      pod('oom-looping', 'CrashLoopBackOff', { containers: [{ name: 'app', lastTerminationReason: 'OOMKilled' }] }, 'jobs'),
      // an eviction is the pod's reason; there is no container status to read
      pod('evicted', 'Failed', { reason: 'Evicted' }),
      pod('exited', 'Error', { containers: [{ name: 'app', lastTerminationReason: 'Error' }] }),
      pod('odd-shape', 'Running', { containers: 'not-a-list' }),
    ])
  })

  it('counts a status shown now, an eviction, and a container that last died of one', async () => {
    expect(await evaluateK8sCheck(owner.workspaceId, query())).toBe(4)
  })

  it('leaves Error out unless the rule asks for it', async () => {
    expect(await evaluateK8sCheck(owner.workspaceId, query({ statuses: ['Error'] }))).toBe(1)
  })

  it('narrows by namespace and by cluster like every other cached check', async () => {
    expect(await evaluateK8sCheck(owner.workspaceId, query({ namespace: 'jobs' }))).toBe(1)
    expect(await evaluateK8sCheck(owner.workspaceId, query({ clusterId }))).toBe(4)
  })

  it('refuses an empty status list rather than counting nothing forever', () => {
    const parsed = conditionSchema.safeParse({
      query: { kind: 'k8s', check: 'pod-status', statuses: [] },
      operator: '>',
      threshold: 0,
      evaluateEvery: '1m',
    })
    expect(parsed.success).toBe(false)
  })
})
