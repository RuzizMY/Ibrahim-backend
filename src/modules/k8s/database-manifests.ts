import type { V1Pod, V1Secret, V1Service, V1StatefulSet } from '@kubernetes/client-node'
import { ENGINE_META } from '../infra/database-engines.js'
import type { DatabaseEngine } from '../infra/protocol.js'

/**
 * The Kubernetes shape of a one-click database, and how its state is read. Pure: what
 * `k8s/databases.ts` writes to a cluster is exactly what these functions return.
 */

interface Row {
  id: string
  name: string
  engine: string
  version: string
  username: string
  database: string
  memoryMb: number | null
  storageGb: number | null
  status: string
}

const DEFAULT_STORAGE_GB = 10

export const MANAGED_LABEL = 'app.kubernetes.io/managed-by'
export const DB_LABEL = 'ibrahim.io/database'
export const DB_ID_LABEL = 'ibrahim.io/database-id'

export const workloadName = (name: string): string => `ibr-db-${name}`
export const claimName = (name: string): string => `data-${workloadName(name)}-0`
export const podName = (name: string): string => `${workloadName(name)}-0`
export const serviceHost = (name: string, namespace: string): string => `${workloadName(name)}.${namespace}.svc.cluster.local`


// ---- the catalog, as Kubernetes runs it ----------------------------------------------------

type EnvEntry = [name: string, value: string | { secret: true }]
const SECRET = { secret: true } as const

interface K8sEngine {
  /** the same images the agent runs (agent-go/database.go) — keep the two in step */
  image: (version: string) => string
  dataPath: string
  /** a fresh block volume has `lost+found` in it; these engines refuse a non-empty data dir */
  subPath?: string
  env: (row: Pick<Row, 'name' | 'username' | 'database' | 'memoryMb'>) => EnvEntry[]
  args?: string[]
  health: string
  /** the image runs as this uid and does not chown its data dir itself */
  fsGroup?: number
  storageGb?: number
}

export const K8S_ENGINES: Record<DatabaseEngine, K8sEngine> = {
  postgres: {
    image: (v) => `postgres:${v}`,
    dataPath: '/var/lib/postgresql/data',
    env: (r) => [
      ['POSTGRES_USER', r.username],
      ['POSTGRES_PASSWORD', SECRET],
      ['POSTGRES_DB', r.database],
      // initdb refuses a directory that has lost+found in it
      ['PGDATA', '/var/lib/postgresql/data/pgdata'],
    ],
    health: 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
  },
  mysql: {
    image: (v) => `mysql:${v}`,
    dataPath: '/var/lib/mysql',
    subPath: 'mysql',
    env: (r) => [
      ['MYSQL_ROOT_PASSWORD', SECRET],
      ['MYSQL_USER', r.username],
      ['MYSQL_PASSWORD', SECRET],
      ['MYSQL_DATABASE', r.database],
    ],
    health: 'mysqladmin ping -h 127.0.0.1 -uroot -p"$MYSQL_ROOT_PASSWORD" --silent',
  },
  mariadb: {
    image: (v) => `mariadb:${v}`,
    dataPath: '/var/lib/mysql',
    subPath: 'mysql',
    env: (r) => [
      ['MARIADB_ROOT_PASSWORD', SECRET],
      ['MARIADB_USER', r.username],
      ['MARIADB_PASSWORD', SECRET],
      ['MARIADB_DATABASE', r.database],
    ],
    health: 'healthcheck.sh --connect --innodb_initialized',
  },
  mongodb: {
    image: (v) => `mongo:${v}`,
    dataPath: '/data/db',
    env: (r) => [
      ['MONGO_INITDB_ROOT_USERNAME', r.username],
      ['MONGO_INITDB_ROOT_PASSWORD', SECRET],
    ],
    health: `mongosh --quiet --eval "db.adminCommand('ping').ok" | grep -q 1`,
  },
  redis: {
    image: (v) => `redis:${v}-alpine`,
    dataPath: '/data',
    env: () => [['REDIS_PASSWORD', SECRET]],
    // read from the environment, so the password is not in the process list
    args: ['sh', '-c', 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes'],
    health: 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG',
  },
  elasticsearch: {
    image: (v) => `docker.elastic.co/elasticsearch/elasticsearch:${v === '9' ? '9.2.3' : '8.19.9'}`,
    dataPath: '/usr/share/elasticsearch/data',
    fsGroup: 1000,
    storageGb: 20,
    env: (r) => {
      const heap = Math.floor((r.memoryMb ?? 2048) / 2)
      return [
        ['discovery.type', 'single-node'],
        ['cluster.name', r.name],
        ['ELASTIC_PASSWORD', SECRET],
        ['xpack.security.enabled', 'true'],
        ['xpack.security.http.ssl.enabled', 'false'],
        ['xpack.security.transport.ssl.enabled', 'false'],
        // on a host the agent raises vm.max_map_count; in a cluster that would need a
        // privileged container on somebody else's node, so memory-mapped files are off
        ['node.store.allow_mmap', 'false'],
        ['ES_JAVA_OPTS', `-Xms${heap}m -Xmx${heap}m`],
      ]
    },
    health: 'curl -fsS -u "elastic:$ELASTIC_PASSWORD" "http://127.0.0.1:9200/_cluster/health?wait_for_status=yellow&timeout=1s" >/dev/null',
  },
  clickhouse: {
    image: (v) => `clickhouse/clickhouse-server:${v}`,
    dataPath: '/var/lib/clickhouse',
    env: (r) => [
      ['CLICKHOUSE_USER', r.username],
      ['CLICKHOUSE_PASSWORD', SECRET],
      ['CLICKHOUSE_DB', r.database],
      ['CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT', '1'],
    ],
    health: 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" -q "SELECT 1"',
  },
}

export const defaultStorageGb = (engine: DatabaseEngine): number => K8S_ENGINES[engine].storageGb ?? DEFAULT_STORAGE_GB

const labelsOf = (row: Pick<Row, 'id' | 'name' | 'engine'>): Record<string, string> => ({
  [MANAGED_LABEL]: 'ibrahim',
  [DB_LABEL]: row.name,
  [DB_ID_LABEL]: row.id,
  'ibrahim.io/database-engine': row.engine,
})

/** The three objects we write. The disk is the StatefulSet's claim template. Pure. */
export function databaseManifests(
  row: Pick<Row, 'id' | 'name' | 'engine' | 'version' | 'username' | 'database' | 'memoryMb' | 'storageGb'>,
  namespace: string,
  password: string,
  storageClass?: string,
): { secret: V1Secret; service: V1Service; statefulSet: V1StatefulSet } {
  const engine = row.engine as DatabaseEngine
  const spec = K8S_ENGINES[engine]
  const meta = ENGINE_META[engine]
  const name = workloadName(row.name)
  const labels = labelsOf(row)
  const selector = { [DB_ID_LABEL]: row.id }
  const ports = [
    { name: 'db', port: meta.port },
    ...(meta.secondaryPort ? [{ name: 'native', port: meta.secondaryPort }] : []),
  ]
  const memory = row.memoryMb ? `${row.memoryMb}Mi` : null
  return {
    secret: {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name, namespace, labels },
      type: 'Opaque',
      stringData: { password },
    },
    service: {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name, namespace, labels },
      spec: {
        type: 'ClusterIP',
        selector,
        ports: ports.map((p) => ({ name: p.name, port: p.port, targetPort: p.port, protocol: 'TCP' })),
      },
    },
    statefulSet: {
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: { name, namespace, labels },
      spec: {
        serviceName: name,
        replicas: 1,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels },
          spec: {
            terminationGracePeriodSeconds: 60,
            ...(spec.fsGroup ? { securityContext: { fsGroup: spec.fsGroup } } : {}),
            containers: [
              {
                name: 'database',
                image: spec.image(row.version),
                ...(spec.args ? { args: spec.args } : {}),
                env: spec.env(row).map(([key, value]) =>
                  typeof value === 'string' ? { name: key, value } : { name: key, valueFrom: { secretKeyRef: { name, key: 'password' } } },
                ),
                ports: ports.map((p) => ({ name: p.name, containerPort: p.port })),
                volumeMounts: [{ name: 'data', mountPath: spec.dataPath, ...(spec.subPath ? { subPath: spec.subPath } : {}) }],
                readinessProbe: {
                  exec: { command: ['sh', '-c', spec.health] },
                  initialDelaySeconds: 5,
                  periodSeconds: 5,
                  timeoutSeconds: 5,
                  failureThreshold: 12,
                },
                ...(memory ? { resources: { requests: { memory }, limits: { memory } } } : {}),
              },
            ],
          },
        },
        volumeClaimTemplates: [
          {
            metadata: { name: 'data', labels },
            spec: {
              accessModes: ['ReadWriteOnce'],
              ...(storageClass ? { storageClassName: storageClass } : {}),
              resources: { requests: { storage: `${row.storageGb ?? defaultStorageGb(engine)}Gi` } },
            },
          },
        ],
      },
    },
  }
}

export interface LiveState {
  /** creating · running · starting · unhealthy · stopped · failed · missing · unknown */
  state: string
  /** one sentence saying why it is not running yet, when the cluster said so */
  detail: string | null
}

/** A pod's own words for why it is not ready. Pure. */
export function podProblem(pod: V1Pod | null | undefined): string | null {
  if (!pod) return null
  const unschedulable = pod.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False')
  if (unschedulable) {
    const msg = unschedulable.message ?? ''
    if (/persistentvolumeclaim|unbound/i.test(msg)) return `Waiting for its disk: ${msg}`
    return `No server in the cluster can run it yet: ${msg || unschedulable.reason || 'unschedulable'}`
  }
  const c = pod.status?.containerStatuses?.[0]
  const waiting = c?.state?.waiting
  if (waiting?.reason === 'ImagePullBackOff' || waiting?.reason === 'ErrImagePull')
    return `The cluster could not download the image: ${waiting.message ?? waiting.reason}`
  if (waiting?.reason === 'CrashLoopBackOff') {
    const last = c?.lastState?.terminated
    return `It starts and then stops${last?.reason ? ` (${last.reason}${last.exitCode != null ? `, exit ${last.exitCode}` : ''})` : ''}. Read its logs.`
  }
  if (waiting?.reason && waiting.reason !== 'ContainerCreating' && waiting.reason !== 'PodInitializing')
    return `${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}`
  return null
}

/** Fold the StatefulSet and its one pod into a state. Pure. */
export function liveStateOf(row: Pick<Row, 'status'>, sts: V1StatefulSet | null, pod: V1Pod | null): LiveState {
  if (row.status === 'failed') return { state: 'failed', detail: null }
  if (!sts) return { state: row.status === 'creating' ? 'creating' : 'missing', detail: null }
  const problem = podProblem(pod)
  if (row.status === 'creating') return { state: 'creating', detail: problem }
  if ((sts.spec?.replicas ?? 1) === 0) return { state: 'stopped', detail: null }
  if ((sts.status?.readyReplicas ?? 0) >= 1) return { state: 'running', detail: null }
  return { state: problem ? 'unhealthy' : 'starting', detail: problem }
}

