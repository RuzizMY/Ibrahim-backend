import { describe, expect, it } from 'vitest'
import { DEFAULT_ENV_KEY, planAttach, type AppPlacement } from '../src/modules/databases/attach-plan.js'
import { connectionUrls } from '../src/modules/infra/database-engines.js'
import { DATABASE_ENGINE_IDS, DATABASE_ENGINES } from '../src/modules/infra/protocol.js'
import { databaseManifests, DB_ID_LABEL, K8S_ENGINES, liveStateOf, podProblem, serviceHost, workloadName } from '../src/modules/k8s/database-manifests.js'

// Pure: no database, no cluster. What is asserted here is exactly what is sent to one.

const base = { id: '11111111-1111-7111-8111-111111111111', name: 'orders', version: '17', username: 'postgres', database: 'orders', memoryMb: null, storageGb: 10, status: 'creating' }

describe('database manifests', () => {
  it('covers every engine the catalog offers, in every version', () => {
    for (const engine of DATABASE_ENGINE_IDS) {
      for (const version of DATABASE_ENGINES[engine]) {
        const m = databaseManifests({ ...base, engine, version }, 'shop', 'pw')
        const c = m.statefulSet.spec!.template.spec!.containers[0]!
        expect(c.image, `${engine} ${version}`).toMatch(/:[\w.-]+$/)
        expect(c.readinessProbe?.exec?.command?.[2]).toBe(K8S_ENGINES[engine].health)
      }
    }
  })

  it('never puts the password in the workload — only a reference to the Secret', () => {
    const m = databaseManifests({ ...base, engine: 'postgres' }, 'shop', 'S3cretValue')
    expect(m.secret.stringData).toEqual({ password: 'S3cretValue' })
    expect(JSON.stringify(m.statefulSet)).not.toContain('S3cretValue')
    expect(JSON.stringify(m.service)).not.toContain('S3cretValue')
    const env = m.statefulSet.spec!.template.spec!.containers[0]!.env!
    expect(env.find((e) => e.name === 'POSTGRES_PASSWORD')?.valueFrom?.secretKeyRef).toEqual({ name: 'ibr-db-orders', key: 'password' })
  })

  it('is one copy with its own disk, selected by the database id', () => {
    const m = databaseManifests({ ...base, engine: 'postgres', storageGb: 25 }, 'shop', 'pw', 'fast')
    const spec = m.statefulSet.spec!
    expect(spec.replicas).toBe(1)
    expect(spec.selector.matchLabels).toEqual({ [DB_ID_LABEL]: base.id })
    expect(m.service.spec!.selector).toEqual({ [DB_ID_LABEL]: base.id })
    const claim = spec.volumeClaimTemplates![0]!
    expect(claim.spec!.resources!.requests!.storage).toBe('25Gi')
    expect(claim.spec!.storageClassName).toBe('fast')
    expect(claim.spec!.accessModes).toEqual(['ReadWriteOnce'])
  })

  it('leaves the storage class to the cluster default unless one is named', () => {
    const claim = databaseManifests({ ...base, engine: 'redis', version: '8.0' }, 'shop', 'pw').statefulSet.spec!.volumeClaimTemplates![0]!
    expect(claim.spec).not.toHaveProperty('storageClassName')
  })

  it('keeps postgres and mysql out of the volume root, where lost+found lives', () => {
    const pg = databaseManifests({ ...base, engine: 'postgres' }, 'shop', 'pw').statefulSet.spec!.template.spec!.containers[0]!
    expect(pg.env!.find((e) => e.name === 'PGDATA')?.value).toBe('/var/lib/postgresql/data/pgdata')
    const my = databaseManifests({ ...base, engine: 'mysql', version: '8.4' }, 'shop', 'pw').statefulSet.spec!.template.spec!.containers[0]!
    expect(my.volumeMounts![0]!.subPath).toBe('mysql')
  })

  it('runs elasticsearch without a privileged container: mmap off, half the memory as heap', () => {
    const m = databaseManifests({ ...base, engine: 'elasticsearch', version: '9', memoryMb: 2048, storageGb: null }, 'shop', 'pw')
    const pod = m.statefulSet.spec!.template.spec!
    const c = pod.containers[0]!
    expect(pod.initContainers).toBeUndefined()
    expect(c.securityContext).toBeUndefined()
    expect(pod.securityContext).toEqual({ fsGroup: 1000 })
    expect(c.env!.find((e) => e.name === 'node.store.allow_mmap')?.value).toBe('false')
    expect(c.env!.find((e) => e.name === 'ES_JAVA_OPTS')?.value).toBe('-Xms1024m -Xmx1024m')
    expect(c.resources).toEqual({ requests: { memory: '2048Mi' }, limits: { memory: '2048Mi' } })
    expect(m.statefulSet.spec!.volumeClaimTemplates![0]!.spec!.resources!.requests!.storage).toBe('20Gi')
  })

  it('publishes both clickhouse ports on the service', () => {
    const m = databaseManifests({ ...base, engine: 'clickhouse', version: '25.8' }, 'shop', 'pw')
    expect(m.service.spec!.ports!.map((p) => p.port)).toEqual([8123, 9000])
    expect(m.service.spec!.type).toBe('ClusterIP')
  })

  it('sets no memory limit nobody asked for', () => {
    const c = databaseManifests({ ...base, engine: 'postgres' }, 'shop', 'pw').statefulSet.spec!.template.spec!.containers[0]!
    expect(c.resources).toBeUndefined()
  })
})

describe('live state', () => {
  const sts = (replicas: number, ready: number) => ({ spec: { replicas }, status: { readyReplicas: ready } }) as never

  it('reads running, stopped and missing from the cluster, not the row', () => {
    expect(liveStateOf({ status: 'running' }, sts(1, 1), null).state).toBe('running')
    expect(liveStateOf({ status: 'running' }, sts(0, 0), null).state).toBe('stopped')
    expect(liveStateOf({ status: 'running' }, null, null).state).toBe('missing')
    expect(liveStateOf({ status: 'stopped' }, sts(1, 1), null).state).toBe('running')
  })

  it('keeps a failed create failed, and a pending one creating with the pod reason', () => {
    expect(liveStateOf({ status: 'failed' }, sts(1, 1), null).state).toBe('failed')
    const pod = { status: { conditions: [{ type: 'PodScheduled', status: 'False', message: 'pod has unbound immediate PersistentVolumeClaims' }] } } as never
    const live = liveStateOf({ status: 'creating' }, sts(1, 0), pod)
    expect(live.state).toBe('creating')
    expect(live.detail).toMatch(/^Waiting for its disk/)
  })

  it('names an image pull and a crash loop in plain words', () => {
    expect(podProblem({ status: { containerStatuses: [{ state: { waiting: { reason: 'ImagePullBackOff', message: 'back-off pulling' } } }] } } as never)).toMatch(/could not download the image/)
    expect(
      podProblem({ status: { containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] } } as never),
    ).toBe('It starts and then stops (OOMKilled, exit 137). Read its logs.')
    expect(podProblem({ status: { containerStatuses: [{ state: { waiting: { reason: 'ContainerCreating' } } }] } } as never)).toBeNull()
    expect(podProblem(null)).toBeNull()
  })
})

describe('attach plan', () => {
  const inCluster = { name: 'orders', port: 5432, access: 'local', nodeId: null, clusterId: 'c1', namespace: 'shop' }
  const onHost = { name: 'orders', port: 5433, access: 'local', nodeId: 'n1', clusterId: null, namespace: null }
  const place = { nodeName: 'web-1', publicAddress: '203.0.113.7', clusterName: 'prod' }
  const app = (p: Partial<AppPlacement>): AppPlacement => ({ targetType: 'kubernetes', targetId: 't1', nodeId: null, clusterIds: [], namespace: 'default', runtime: 'container', ...p })

  it('gives the short name in the same namespace and the full name across namespaces', () => {
    expect(planAttach(inCluster, place, app({ clusterIds: ['c1'], namespace: 'shop' }))).toMatchObject({ reachable: true, host: workloadName('orders'), internal: true, note: null })
    expect(planAttach(inCluster, place, app({ clusterIds: ['c1'], namespace: 'other' })).host).toBe(serviceHost('orders', 'shop'))
  })

  it('refuses another cluster and anything that is not a cluster', () => {
    expect(planAttach(inCluster, place, app({ clusterIds: ['c2'] })).reachable).toBe(false)
    expect(planAttach(inCluster, place, app({ targetType: 'agent', nodeId: 'n1' })).reason).toMatch(/only from inside prod/)
  })

  it('says so when it cannot tell which cluster the app deploys to', () => {
    const plan = planAttach(inCluster, place, app({ clusterIds: [] }))
    expect(plan.reachable).toBe(true)
    expect(plan.note).toMatch(/cannot tell which cluster/)
  })

  it('uses loopback for a bare process on the same server', () => {
    expect(planAttach(onHost, place, app({ targetType: 'agent', nodeId: 'n1', runtime: 'script' }))).toMatchObject({ reachable: true, host: '127.0.0.1', port: 5433, internal: false })
  })

  it('refuses a container on the same server rather than hand it an address that cannot work', () => {
    const plan = planAttach(onHost, place, app({ targetType: 'agent', nodeId: 'n1', runtime: 'container' }))
    expect(plan.reachable).toBe(false)
    expect(plan.reason).toMatch(/Docker network "ibrahim"/)
  })

  it('reaches a database opened to every network at the server address, and says it is unencrypted', () => {
    const open = { ...onHost, access: 'public' }
    expect(planAttach(open, place, app({ targetType: 'vercel' }))).toMatchObject({ reachable: true, host: '203.0.113.7', port: 5433 })
    expect(planAttach(open, place, app({ targetType: 'agent', nodeId: 'n1', runtime: 'container' })).note).toMatch(/without encryption/)
    expect(planAttach(open, { ...place, publicAddress: null }, app({ targetType: 'vercel' })).reachable).toBe(false)
  })

  it('refuses a local database from anywhere else, and an environment with no server', () => {
    expect(planAttach(onHost, place, app({ targetType: 'agent', nodeId: 'n2' })).reason).toMatch(/only from web-1/)
    expect(planAttach(onHost, place, app({ targetType: null })).reason).toMatch(/no server chosen/)
  })

  it('names the variable each engine is usually read from', () => {
    for (const engine of DATABASE_ENGINE_IDS) expect(DEFAULT_ENV_KEY[engine]).toMatch(/^[A-Z_]+$/)
    expect(DEFAULT_ENV_KEY.postgres).toBe('DATABASE_URL')
  })

  it('builds the in-cluster connection string on the engine port', () => {
    const row = { engine: 'postgres', name: 'orders', port: 5999, secondaryPort: null, username: 'postgres', database: 'orders' }
    expect(connectionUrls(row, 'p w', serviceHost('orders', 'shop'), true)![0]!.url).toBe('postgresql://postgres:p%20w@ibr-db-orders.shop.svc.cluster.local:5432/orders')
  })
})
