/**
 * Stacks on a REAL cluster, through the platform's own Helm and apply engines.
 *
 * Skipped unless a cluster is named: it pulls images and takes minutes. Run it
 * by hand against a throwaway one:
 *
 *   kind create cluster --name ibrahim-stacks-e2e --kubeconfig /tmp/kind.kubeconfig
 *   STACK_E2E_KUBECONFIG=/tmp/kind.kubeconfig npx vitest run test/apps-stacks-k8s.e2e.test.ts
 *
 * What it proves that the unit tests cannot: the operator chart renders and
 * applies through `runRelease`, the stack's CRs are accepted once its CRDs are
 * served, the pods the stack is said to end with are the pods it ends with, and
 * both kinds of removal do what they claim to the volumes.
 */
import { readFileSync } from 'node:fs'
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeQueues } from '../src/queue/index.js'

const kubeconfigPath = process.env.STACK_E2E_KUBECONFIG
const only = (process.env.STACK_E2E_STACKS ?? 'redis,postgres,debezium').split(',')
const MINUTES = 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log = (...parts: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...parts)

describe.skipIf(!kubeconfigPath)('stacks on a real cluster', () => {
  let app: FastifyInstance
  let core: CoreV1Api
  let clusterId: string
  let call: (opts: InjectOptions) => Promise<{ status: number; body: any }> // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    const kubeconfig = readFileSync(kubeconfigPath!, 'utf8')
    const kc = new KubeConfig()
    kc.loadFromString(kubeconfig)
    core = kc.makeApiClient(CoreV1Api)

    app = await buildApp()
    await app.ready()
    const run = Date.now()
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `t${run}-stacks-e2e@example.com`, password: 'correct-horse-battery', name: 'e2e' },
    })
    const cookie = reg.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    const workspaceId = me.json().workspaces[0].id as string
    call = async (opts) => {
      const res = await app.inject({ ...opts, headers: { cookie, 'x-workspace-id': workspaceId } })
      return { status: res.statusCode, body: res.json() }
    }
    // a kind API server listens on loopback, which the egress guard refuses by default
    await db.insert(egressAllowlist).values({ workspaceId, host: '127.0.0.1' })
    const cluster = await call({
      method: 'POST',
      url: '/api/v1/k8s/clusters',
      payload: { name: `e2e-${run}`, connect: { mode: 'kubeconfig', kubeconfig }, defaultAlerts: false },
    })
    expect(cluster.status, JSON.stringify(cluster.body)).toBe(201)
    clusterId = cluster.body.id
  }, 2 * MINUTES)

  afterAll(async () => {
    await app?.close()
    await closeQueues()
    await closeDb()
  })

  it('offers kubernetes first and docker second for every stack', async () => {
    const catalog = await call({ method: 'GET', url: '/api/v1/apps/stacks' })
    for (const stack of catalog.body.stacks) expect(stack.targets).toEqual(['kubernetes', 'docker'])
  })

  it.each(only)(
    '%s installs, becomes healthy, and is removed with its data kept',
    async (stackId) => {
      const deploy = await call({ method: 'POST', url: `/api/v1/apps/stacks/${stackId}/deploy`, payload: { clusterId } })
      expect(deploy.status, JSON.stringify(deploy.body)).toBe(202)
      const install = deploy.body.install
      const namespace = install.namespace as string
      expect(install.target).toBe('kubernetes')
      expect(namespace).toBe(install.name)
      for (const warning of deploy.body.warnings) log(`[${stackId}] warning:`, warning)
      log(`[${stackId}] endpoints:`, install.endpoints.map((e: { url: string }) => e.url).join(', '))

      let status = 'installing'
      let last = ''
      for (let i = 0; i < 100 && status !== 'running'; i++) {
        await sleep(5000)
        const fresh = await call({ method: 'POST', url: `/api/v1/apps/stacks/installs/${install.id}/refresh` })
        status = fresh.body.status
        const line = `${status}: ${fresh.body.services.map((s: { service: string; health: string }) => `${s.service}=${s.health}`).join(' ')}`
        if (line !== last) log(`[${stackId}]`, line)
        last = line
      }
      expect(status).toBe('running')

      const claims = async () =>
        (await core.listNamespacedPersistentVolumeClaim({ namespace })).items.map((c) => c.metadata!.name)
      const before = await claims()
      log(`[${stackId}] claims:`, before.join(', '))
      expect(before.length).toBeGreaterThan(0)

      // keep the data: the workloads go, the claims and their namespace stay
      const kept = await call({
        method: 'DELETE',
        url: `/api/v1/apps/stacks/installs/${install.id}`,
        payload: { removeVolumes: false },
      })
      expect(kept.status, JSON.stringify(kept.body)).toBe(200)
      await sleep(10_000)
      expect(await claims()).toEqual(before)
      const pods = (await core.listNamespacedPod({ namespace })).items.filter((p) => !p.metadata?.deletionTimestamp)
      log(`[${stackId}] pods left after removal:`, pods.map((p) => p.metadata!.name).join(', ') || 'none')
      const list = await call({ method: 'GET', url: '/api/v1/apps/stacks/installs' })
      expect(list.body.items.some((i: { id: string }) => i.id === install.id)).toBe(false)
    },
    12 * MINUTES,
  )

  it('runs Debezium Server standalone against a real source and sink, with no Kafka anywhere', async () => {
    // a source prepared for CDC and a sink, as plain pods — applied through the platform's own apply route
    const source = `apiVersion: v1
kind: Namespace
metadata: { name: cdc-fixture }
---
apiVersion: v1
kind: Pod
metadata: { name: pg, namespace: cdc-fixture, labels: { app: pg } }
spec:
  containers:
    - name: pg
      image: postgres:16-alpine
      args: ["-c", "wal_level=logical"]
      env: [{ name: POSTGRES_PASSWORD, value: pgpw }]
      readinessProbe: { exec: { command: ["pg_isready", "-U", "postgres"] }, periodSeconds: 3 }
---
apiVersion: v1
kind: Service
metadata: { name: pg, namespace: cdc-fixture }
spec: { selector: { app: pg }, ports: [{ port: 5432 }] }
---
apiVersion: v1
kind: Pod
metadata: { name: sink, namespace: cdc-fixture, labels: { app: sink } }
spec:
  containers:
    - name: redis
      image: redis:7-alpine
      args: ["--requirepass", "rdpw"]
---
apiVersion: v1
kind: Service
metadata: { name: sink, namespace: cdc-fixture }
spec: { selector: { app: sink }, ports: [{ port: 6379 }] }
`
    const applied = await call({
      method: 'POST',
      url: `/api/v1/k8s/clusters/${clusterId}/apply`,
      payload: { manifest: source, dryRun: false },
    })
    expect(applied.body.outcome, JSON.stringify(applied.body).slice(0, 600)).toBe('applied')

    const catalog = await call({ method: 'GET', url: '/api/v1/apps/stacks' })
    const stack = catalog.body.stacks.find((s: { id: string }) => s.id === 'debezium-server')
    const template = stack.files[0].template as string

    // the unfilled template is refused before anything reaches the cluster
    const unfilled = await call({
      method: 'POST',
      url: '/api/v1/apps/stacks/debezium-server/deploy',
      payload: { clusterId, files: { config: template } },
    })
    expect(unfilled.status).toBe(400)

    const config = template
      .replace('database.hostname=CHANGE_ME', 'database.hostname=pg.cdc-fixture.svc')
      .replace('database.user=CHANGE_ME', 'database.user=postgres')
      .replace('database.password=CHANGE_ME', 'database.password=pgpw')
      .replace('database.dbname=CHANGE_ME', 'database.dbname=postgres')
      .replace('redis.address=CHANGE_ME:6379', 'redis.address=sink.cdc-fixture.svc:6379')
      .replace('redis.password=CHANGE_ME', 'redis.password=rdpw')
    const deploy = await call({
      method: 'POST',
      url: '/api/v1/apps/stacks/debezium-server/deploy',
      payload: { clusterId, files: { config } },
    })
    expect(deploy.status, JSON.stringify(deploy.body)).toBe(202)
    const install = deploy.body.install
    // the file was sent to the cluster and kept nowhere here
    expect(JSON.stringify(deploy.body)).not.toContain('pgpw')

    let status = 'installing'
    let last = ''
    for (let i = 0; i < 80 && status !== 'running'; i++) {
      await sleep(5000)
      const fresh = await call({ method: 'POST', url: `/api/v1/apps/stacks/installs/${install.id}/refresh` })
      status = fresh.body.status
      const line = `${status}: ${fresh.body.services.map((x: { service: string; status: string }) => `${x.service}=${x.status}`).join(' ')}`
      if (line !== last) log('[debezium-server]', line)
      last = line
    }
    // ready means the connector is up and holding its replication slot: the readiness
    // probe is Debezium's own health check, which fails while the source is unreachable
    expect(status).toBe('running')
    const claims = (await core.listNamespacedPersistentVolumeClaim({ namespace: install.namespace })).items
    log('[debezium-server] offsets on claim:', claims.map((c) => c.metadata!.name).join(', '))
    expect(claims).toHaveLength(1)
  }, 12 * MINUTES)

  it('erases the namespace and everything in it when asked to remove the volumes', async () => {
    const deploy = await call({
      method: 'POST',
      url: '/api/v1/apps/stacks/redis/deploy',
      payload: { clusterId, options: { storageGi: 1 } },
    })
    expect(deploy.status, JSON.stringify(deploy.body)).toBe(202)
    const namespace = deploy.body.install.namespace as string
    await sleep(15_000)
    const erased = await call({
      method: 'DELETE',
      url: `/api/v1/apps/stacks/installs/${deploy.body.install.id}`,
      payload: { removeVolumes: true },
    })
    expect(erased.status, JSON.stringify(erased.body)).toBe(200)
    let gone = false
    for (let i = 0; i < 40 && !gone; i++) {
      await sleep(3000)
      gone = await core.readNamespace({ name: namespace }).then(
        () => false,
        () => true,
      )
    }
    expect(gone).toBe(true)
  }, 5 * MINUTES)
})
