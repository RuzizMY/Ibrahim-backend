import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { PatchStrategy, setHeaderOptions, type V1Pod, type V1Secret, type V1Service, type V1StatefulSet } from '@kubernetes/client-node'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { hostDatabases } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { connectionUrls, databaseName, ENGINE_META, generatePassword } from '../infra/host-databases.js'
import { DATABASE_ENGINE_IDS, DATABASE_ENGINES, DATABASE_NAME_RE, type DatabaseEngine } from '../infra/protocol.js'
import {
  claimName,
  databaseManifests,
  DB_ID_LABEL,
  defaultStorageGb,
  liveStateOf,
  MANAGED_LABEL,
  podName,
  serviceHost,
  workloadName,
  type LiveState,
} from './database-manifests.js'
import { apisFor, type ClusterApis, type ClusterRow } from './client.js'
import { assertOperationAllowed, type WorkspaceRole } from './rbac.js'
import { loadCluster } from './service.js'

/**
 * One-click databases in a Kubernetes cluster — the second place a database can run
 * (the first is a Fleet Agent host, `infra/host-databases.ts`).
 *
 * One database is four objects in one namespace, all named `ibr-db-<name>` and all
 * carrying our labels: a Secret (the generated password), a Service (the address apps
 * use), a StatefulSet of ONE pod, and the disk its claim template makes. Nothing without
 * our labels is ever replaced, scaled or deleted; a name already taken is a refusal.
 *
 * One copy, no replication: a second copy of a database is a different product (an
 * operator per engine). What this gives is a database that keeps its data across a pod
 * restart and a node drain, reachable at one stable name inside the cluster.
 *
 * Whether it is running NOW is read from the cluster, never from the row.
 */

const CREATE_BUDGET_MS = 10 * 60_000
const LIVE_READ_TIMEOUT_MS = 5_000
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease'])

export { defaultStorageGb, serviceHost, workloadName } from './database-manifests.js'

type Row = typeof hostDatabases.$inferSelect
type Req = FastifyRequest

// ---- what the cluster says ---------------------------------------------------------------

const statusOf = (err: unknown): number | undefined => {
  const e = err as { code?: number; statusCode?: number; body?: { code?: number } }
  return e?.body?.code ?? e?.code ?? e?.statusCode
}
const orNull = async <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((err: unknown) => {
    if (statusOf(err) === 404) return null
    throw err
  })
const messageOf = (err: unknown): string => {
  const e = err as { body?: { message?: string } | string; message?: string }
  if (typeof e?.body === 'object' && e.body?.message) return e.body.message
  if (typeof e?.body === 'string') {
    try {
      const parsed = JSON.parse(e.body) as { message?: string }
      if (parsed.message) return parsed.message
    } catch {
      /* not JSON */
    }
  }
  return e?.message ?? 'the cluster refused the request'
}

const isOurs = (obj: { metadata?: { labels?: Record<string, string> } } | null, id: string): boolean =>
  obj?.metadata?.labels?.[MANAGED_LABEL] === 'ibrahim' && obj.metadata.labels[DB_ID_LABEL] === id

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('the cluster did not answer in time')), ms))])

async function readWorkload(apis: ClusterApis, row: Row): Promise<{ sts: V1StatefulSet | null; pod: V1Pod | null }> {
  const namespace = row.namespace!
  const [sts, pod] = await Promise.all([
    orNull(apis.apps.readNamespacedStatefulSet({ name: workloadName(row.name), namespace })),
    orNull(apis.core.readNamespacedPod({ name: podName(row.name), namespace })),
  ])
  return { sts: isOurs(sts, row.id) ? sts : null, pod: isOurs(pod, row.id) ? pod : null }
}

/**
 * A row whose create is pending is moved on by whichever read finds the pod ready — or
 * finds the time budget spent, in which case the pod's own reason becomes the error.
 */
async function settle(row: Row, live: LiveState): Promise<Row> {
  if (row.status !== 'creating') return row
  let patch: { status: string; lastError: string | null } | null = null
  if (live.state === 'running') patch = { status: 'running', lastError: null }
  else if (Date.now() - Date.parse(row.createdAt) > CREATE_BUDGET_MS && Date.now() - Date.parse(row.updatedAt) > CREATE_BUDGET_MS)
    patch = { status: 'failed', lastError: live.detail ?? 'It did not become ready within 10 minutes. Read its logs, then try again or delete it.' }
  if (!patch) return row
  const [updated] = await db
    .update(hostDatabases)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(and(eq(hostDatabases.id, row.id), eq(hostDatabases.status, 'creating')))
    .returning()
  return updated ?? row
}

export function serializeClusterDatabase(row: Row, cluster: Pick<ClusterRow, 'id' | 'name'>, live: LiveState, stale: boolean) {
  const meta = ENGINE_META[row.engine as DatabaseEngine]
  return {
    id: row.id,
    place: { kind: 'cluster' as const, clusterId: cluster.id, clusterName: cluster.name, namespace: row.namespace! },
    nodeId: null,
    name: row.name,
    engine: row.engine,
    engineLabel: meta?.label ?? row.engine,
    version: row.version,
    port: row.port,
    secondaryPort: row.secondaryPort,
    access: row.access,
    memoryMb: row.memoryMb,
    storageGb: row.storageGb,
    username: row.username,
    database: meta?.hasDatabase ? row.database : null,
    container: workloadName(row.name),
    /** the address apps in the cluster use */
    address: serviceHost(row.name, row.namespace!),
    state: live.state,
    detail: live.detail,
    /** the cluster did not answer: `state` is unknown, not stopped */
    stale,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Every database of one cluster with its live state — one bounded read per database. */
export async function describeClusterDatabases(cluster: ClusterRow, rows: Row[]) {
  if (!rows.length) return []
  let apis: ClusterApis | null = null
  try {
    apis = await withTimeout(apisFor(cluster), LIVE_READ_TIMEOUT_MS)
  } catch {
    apis = null
  }
  return Promise.all(
    rows.map(async (row) => {
      if (!apis) return serializeClusterDatabase(row, cluster, { state: row.status === 'failed' ? 'failed' : 'unknown', detail: null }, true)
      try {
        const { sts, pod } = await withTimeout(readWorkload(apis, row), LIVE_READ_TIMEOUT_MS)
        const settled = await settle(row, liveStateOf(row, sts, pod))
        return serializeClusterDatabase(settled, cluster, liveStateOf(settled, sts, pod), false)
      } catch {
        return serializeClusterDatabase(row, cluster, { state: row.status === 'failed' ? 'failed' : 'unknown', detail: null }, true)
      }
    }),
  )
}

// ---- writing -----------------------------------------------------------------------------

/**
 * Refuse a name something else already holds. An object that carries THIS database's id is
 * ours from an earlier attempt and is fine; anything else — another database's, or one
 * nobody here made — is never taken over.
 */
async function assertNameFree(apis: ClusterApis, row: Pick<Row, 'id' | 'name'>, namespace: string): Promise<void> {
  const name = workloadName(row.name)
  const found = await Promise.all([
    orNull(apis.apps.readNamespacedStatefulSet({ name, namespace })).then((o) => ['StatefulSet', o] as const),
    orNull(apis.core.readNamespacedService({ name, namespace })).then((o) => ['Service', o] as const),
    orNull(apis.core.readNamespacedSecret({ name, namespace })).then((o) => ['Secret', o] as const),
    orNull(apis.core.readNamespacedPersistentVolumeClaim({ name: claimName(row.name), namespace })).then((o) => ['disk claim', o] as const),
  ])
  const foreign = found.filter(([, o]) => o && !isOurs(o, row.id)).map(([kind]) => kind)
  if (foreign.length)
    throw errors.conflict(
      'name_in_use',
      `Namespace ${namespace} already has a ${foreign.join(' and a ')} named for "${row.name}" that this database did not create. Pick another name — nothing was changed.`,
    )
}

async function applyManifests(apis: ClusterApis, row: Row, password: string, storageClass?: string): Promise<void> {
  const namespace = row.namespace!
  const m = databaseManifests(row, namespace, password, storageClass)
  const name = workloadName(row.name)
  // each is created if missing; one of ours from an earlier attempt is left as it is,
  // because a StatefulSet's claim template cannot be changed after the fact anyway
  if (!(await orNull(apis.core.readNamespacedSecret({ name, namespace })))) await apis.core.createNamespacedSecret({ namespace, body: m.secret })
  if (!(await orNull(apis.core.readNamespacedService({ name, namespace })))) await apis.core.createNamespacedService({ namespace, body: m.service })
  if (!(await orNull(apis.apps.readNamespacedStatefulSet({ name, namespace }))))
    await apis.apps.createNamespacedStatefulSet({ namespace, body: m.statefulSet })
}

/** Remove what we created, each only while it still carries this database's id. */
async function removeObjects(apis: ClusterApis, row: Row, withData: boolean): Promise<string[]> {
  const namespace = row.namespace!
  const name = workloadName(row.name)
  const done: string[] = []
  const sts = await orNull(apis.apps.readNamespacedStatefulSet({ name, namespace }))
  if (isOurs(sts, row.id)) {
    await apis.apps.deleteNamespacedStatefulSet({ name, namespace })
    done.push('workload removed')
  }
  const svc = await orNull(apis.core.readNamespacedService({ name, namespace }))
  if (isOurs(svc, row.id)) {
    await apis.core.deleteNamespacedService({ name, namespace })
    done.push('address removed')
  }
  const secret = await orNull(apis.core.readNamespacedSecret({ name, namespace }))
  if (isOurs(secret, row.id)) {
    await apis.core.deleteNamespacedSecret({ name, namespace })
    done.push('password removed')
  }
  if (withData) {
    const pvc = await orNull(apis.core.readNamespacedPersistentVolumeClaim({ name: claimName(row.name), namespace }))
    if (isOurs(pvc, row.id)) {
      await apis.core.deleteNamespacedPersistentVolumeClaim({ name: claimName(row.name), namespace })
      done.push('disk and data removed')
    } else if (pvc) done.push('a disk claim with this name exists but is not ours — left in place')
  }
  return done
}

const createSchema = z
  .object({
    name: z.string().regex(DATABASE_NAME_RE, 'lowercase letters, digits and -, starting with a letter, up to 28'),
    engine: z.enum(DATABASE_ENGINE_IDS),
    namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/, 'a Kubernetes namespace name'),
    version: z.string().max(16).optional(),
    memoryMb: z.number().int().min(128).max(1_048_576).optional(),
    storageGb: z.number().int().min(1).max(2000).optional(),
    storageClass: z.string().max(253).optional(),
  })
  .strict()

async function loadClusterDatabase(workspaceId: string, clusterId: string, dbId: string): Promise<Row> {
  if (!z.string().uuid().safeParse(dbId).success) throw errors.notFound('database', dbId)
  const [row] = await db
    .select()
    .from(hostDatabases)
    .where(and(eq(hostDatabases.id, dbId), eq(hostDatabases.clusterId, clusterId), eq(hostDatabases.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('database', dbId)
  return row
}

export function registerClusterDatabaseRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  const audit = (req: Req, action: string, clusterId: string, metadata: Record<string, unknown>) =>
    writeAudit({ workspaceId: req.workspaceId!, actorId: req.auth!.userId, action, resourceType: 'k8s_cluster', resourceId: clusterId, metadata, ip: req.ip })

  /** editor + a binding for `apply` in the namespace; admins and owners need no binding */
  const allow = (req: Req, clusterId: string, namespace: string, verb: 'apply' | 'delete' = 'apply') =>
    assertOperationAllowed(req.workspaceId!, req.auth!.userId, req.memberRole as WorkspaceRole, { clusterId, namespace, verb })

  const describeOne = async (cluster: ClusterRow, row: Row) => (await describeClusterDatabases(cluster, [row]))[0]!

  /** This cluster's databases, and what a create here would need. */
  app.get('/k8s/clusters/:id/databases', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const cluster = await loadCluster(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(hostDatabases)
      .where(and(eq(hostDatabases.clusterId, id), eq(hostDatabases.workspaceId, req.workspaceId!)))
      .orderBy(hostDatabases.name)
    return { items: await describeClusterDatabases(cluster, rows) }
  })

  /**
   * What the picker needs before a create: the namespaces, and whether a disk can be
   * made at all. No default storage class is said HERE, not after a pod sat Pending.
   */
  app.get('/k8s/clusters/:id/databases/options', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const cluster = await loadCluster(req.workspaceId!, id)
    try {
      const apis = await withTimeout(apisFor(cluster), LIVE_READ_TIMEOUT_MS)
      const [namespaces, classes] = await withTimeout(Promise.all([apis.core.listNamespace(), apis.storage.listStorageClass()]), LIVE_READ_TIMEOUT_MS * 2)
      const storageClasses = classes.items.map((c) => ({
        name: c.metadata?.name ?? '',
        isDefault:
          c.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' ||
          c.metadata?.annotations?.['storageclass.beta.kubernetes.io/is-default-class'] === 'true',
      }))
      return {
        reachable: true,
        error: null,
        namespaces: namespaces.items
          .map((n) => n.metadata?.name ?? '')
          .filter((n) => n && !SYSTEM_NAMESPACES.has(n))
          .sort(),
        storageClasses,
        defaultStorageClass: storageClasses.find((c) => c.isDefault)?.name ?? null,
      }
    } catch (err) {
      return { reachable: false, error: messageOf(err), namespaces: [], storageClasses: [], defaultStorageClass: null }
    }
  })

  app.post('/k8s/clusters/:id/databases', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSchema.parse(req.body ?? {})
    const cluster = await loadCluster(req.workspaceId!, id)
    if (SYSTEM_NAMESPACES.has(body.namespace)) throw errors.badRequest('system_namespace', `${body.namespace} belongs to the cluster itself. Pick another namespace.`)
    await allow(req, id, body.namespace)

    const meta = ENGINE_META[body.engine]
    const versions = DATABASE_ENGINES[body.engine] as readonly string[]
    const version = body.version ?? versions[0]!
    if (!versions.includes(version)) throw errors.badRequest('invalid_version', `${meta.label} ${version} is not offered. Pick one of ${versions.join(', ')}.`)
    const memoryMb = body.memoryMb ?? meta.defaultMemoryMb ?? null
    if (memoryMb && meta.minMemoryMb && memoryMb < meta.minMemoryMb)
      throw errors.badRequest('memory_too_low', `${meta.label} needs at least ${meta.minMemoryMb} MB.`)

    const [taken] = await db
      .select({ id: hostDatabases.id })
      .from(hostDatabases)
      .where(and(eq(hostDatabases.clusterId, id), eq(hostDatabases.namespace, body.namespace), eq(hostDatabases.name, body.name)))
      .limit(1)
    if (taken) throw errors.conflict('database_exists', `A database named ${body.name} already exists in namespace ${body.namespace}`)

    const apis = await apisFor(cluster)
    const rowId = newId()
    try {
      if (!(await orNull(apis.core.readNamespace({ name: body.namespace }))))
        throw errors.badRequest('namespace_missing', `Namespace ${body.namespace} does not exist in ${cluster.name}. Create it first, or pick one that exists.`)
      const classes = (await apis.storage.listStorageClass()).items
      if (body.storageClass) {
        if (!classes.some((c) => c.metadata?.name === body.storageClass))
          throw errors.badRequest('storage_class_missing', `${cluster.name} has no storage class named ${body.storageClass}.`)
      } else if (!classes.some((c) => c.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' || c.metadata?.annotations?.['storageclass.beta.kubernetes.io/is-default-class'] === 'true')) {
        throw errors.conflict(
          'no_default_storage_class',
          classes.length
            ? `${cluster.name} has no default storage class, so a disk would never be made. Pick one under More options (${classes.map((c) => c.metadata?.name).join(', ')}).`
            : `${cluster.name} has no storage class at all, so it cannot make a disk for a database. Install one first.`,
        )
      }
      await assertNameFree(apis, { id: rowId, name: body.name }, body.namespace)
    } catch (err) {
      if (err instanceof AppError) throw err
      throw errors.conflict('cluster_check_failed', `The cluster could not be checked: ${messageOf(err)}`)
    }

    const password = generatePassword()
    await vault.put(req.workspaceId!, 'host_database', rowId, 'password', password)
    let row: Row
    try {
      const [inserted] = await db
        .insert(hostDatabases)
        .values({
          id: rowId,
          workspaceId: req.workspaceId!,
          nodeId: null,
          clusterId: id,
          namespace: body.namespace,
          storageGb: body.storageGb ?? defaultStorageGb(body.engine),
          name: body.name,
          engine: body.engine,
          version,
          port: meta.port,
          secondaryPort: meta.secondaryPort ?? null,
          access: 'local',
          memoryMb,
          username: meta.username(body.name),
          database: databaseName(body.name),
          status: 'creating',
          createdBy: req.auth!.userId,
        })
        .returning()
      row = inserted!
      await applyManifests(apis, row, password, body.storageClass)
    } catch (err) {
      // leave nothing half-made: what was created carries this id and nothing else does
      const partial = { id: rowId, name: body.name, namespace: body.namespace } as Row
      await removeObjects(apis, partial, true).catch(() => undefined)
      await db.delete(hostDatabases).where(eq(hostDatabases.id, rowId))
      await vault.removeAll('host_database', rowId)
      if (err instanceof AppError) throw err
      throw errors.conflict('database_create_failed', `The cluster refused to create it: ${messageOf(err)}`)
    }
    await audit(req, 'k8s.database_create', id, { database: body.name, namespace: body.namespace, engine: body.engine, version, storageGb: row.storageGb })
    return reply.status(201).send(await describeOne(cluster, row))
  })

  /** A failed create, tried again: the objects are written again where missing. */
  app.post('/k8s/clusters/:id/databases/:dbId/retry', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const cluster = await loadCluster(req.workspaceId!, id)
    const current = await loadClusterDatabase(req.workspaceId!, id, dbId)
    await allow(req, id, current.namespace!)
    if (current.status !== 'failed') throw errors.conflict('not_failed', 'Only a database whose create failed can be tried again')
    const password = await vault.get('host_database', current.id, 'password')
    if (!password) throw errors.notFound('database credentials', dbId)
    const apis = await apisFor(cluster)
    try {
      await assertNameFree(apis, current, current.namespace!)
      await applyManifests(apis, current, password)
      // the pod may be stuck on what failed last time: a new one reads the fixed state
      await orNull(apis.core.deleteNamespacedPod({ name: podName(current.name), namespace: current.namespace! }))
    } catch (err) {
      if (err instanceof AppError) throw err
      throw errors.conflict('database_create_failed', `The cluster refused: ${messageOf(err)}`)
    }
    const [row] = await db
      .update(hostDatabases)
      .set({ status: 'creating', lastError: null, updatedAt: new Date().toISOString() })
      .where(eq(hostDatabases.id, current.id))
      .returning()
    await audit(req, 'k8s.database_retry', id, { database: current.name, namespace: current.namespace })
    return describeOne(cluster, row!)
  })

  /** The password and the addresses. Audited per reveal. */
  app.get('/k8s/clusters/:id/databases/:dbId/credentials', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const cluster = await loadCluster(req.workspaceId!, id)
    const row = await loadClusterDatabase(req.workspaceId!, id, dbId)
    const password = await vault.get('host_database', row.id, 'password')
    if (!password) throw errors.notFound('database credentials', dbId)
    await audit(req, 'k8s.database_reveal', id, { database: row.name, namespace: row.namespace })
    const meta = ENGINE_META[row.engine as DatabaseEngine]
    const name = workloadName(row.name)
    return {
      username: row.username,
      password,
      database: meta.hasDatabase ? row.database : null,
      connections: [
        {
          from: 'namespace',
          title: `From an app in namespace ${row.namespace}`,
          detail: 'The short name works inside the same namespace.',
          urls: connectionUrls(row, password, name, true),
        },
        {
          from: 'cluster',
          title: `From anywhere else in ${cluster.name}`,
          detail: 'The full name works from every namespace of this cluster.',
          urls: connectionUrls(row, password, serviceHost(row.name, row.namespace!), true),
        },
        {
          from: 'laptop',
          title: 'From your own machine',
          detail: `Not reachable from outside the cluster. Forward the port first: kubectl -n ${row.namespace} port-forward svc/${name} ${meta.port}:${meta.port}`,
          urls: connectionUrls(row, password, '127.0.0.1', true),
        },
      ],
    }
  })

  /** start · stop · restart. Stopping scales to zero and keeps the disk. */
  app.post('/k8s/clusters/:id/databases/:dbId/control', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const body = z.object({ op: z.enum(['start', 'stop', 'restart']) }).parse(req.body ?? {})
    const cluster = await loadCluster(req.workspaceId!, id)
    const current = await loadClusterDatabase(req.workspaceId!, id, dbId)
    await allow(req, id, current.namespace!)
    if (current.status === 'failed') throw errors.conflict('create_failed', 'This database was never created — try the create again, or delete it')
    const apis = await apisFor(cluster)
    const namespace = current.namespace!
    const name = workloadName(current.name)
    try {
      const sts = await orNull(apis.apps.readNamespacedStatefulSet({ name, namespace }))
      if (!isOurs(sts, current.id)) throw errors.conflict('database_missing', `${name} is not in namespace ${namespace} any more. Delete this entry, or create it again.`)
      if (body.op === 'restart') {
        await orNull(apis.core.deleteNamespacedPod({ name: podName(current.name), namespace }))
      } else {
        await apis.apps.patchNamespacedStatefulSet(
          { name, namespace, body: { spec: { replicas: body.op === 'stop' ? 0 : 1 } } },
          setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
        )
      }
    } catch (err) {
      if (err instanceof AppError) throw err
      throw errors.conflict('database_control_failed', `The cluster refused: ${messageOf(err)}`)
    }
    const [row] = await db
      .update(hostDatabases)
      .set({ status: body.op === 'stop' ? 'stopped' : current.status === 'creating' ? 'creating' : 'running', lastError: null, updatedAt: new Date().toISOString() })
      .where(eq(hostDatabases.id, current.id))
      .returning()
    await audit(req, 'k8s.database_control', id, { database: current.name, namespace, op: body.op })
    return describeOne(cluster, row!)
  })

  /** What the database itself printed. */
  app.get('/k8s/clusters/:id/databases/:dbId/logs', { preHandler: guards.write }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const q = z.object({ tail: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query ?? {})
    const cluster = await loadCluster(req.workspaceId!, id)
    const current = await loadClusterDatabase(req.workspaceId!, id, dbId)
    const apis = await apisFor(cluster)
    const { sts, pod } = await readWorkload(apis, current)
    const live = liveStateOf(current, sts, pod)
    if (!pod) return { lines: [], state: live.state, health: null, detail: live.detail ?? 'No pod is running, so there is nothing to read.' }
    const read = (previous: boolean) =>
      apis.core
        .readNamespacedPodLog({ name: podName(current.name), namespace: current.namespace!, container: 'database', tailLines: q.tail, previous })
        .then((t) => (typeof t === 'string' ? t : String(t ?? '')))
        .catch(() => '')
    // a pod that keeps restarting says why in the run that just ended
    let text = await read(false)
    if (!text.trim()) text = await read(true)
    return { lines: text.split('\n').filter((l) => l.length), state: live.state, health: null, detail: live.detail }
  })

  /**
   * Delete the workload AND its disk. The name is typed back. `forget` drops only our
   * record, for a cluster that is gone for good.
   */
  app.post('/k8s/clusters/:id/databases/:dbId/delete', { preHandler: guards.admin }, async (req) => {
    const { id, dbId } = req.params as { id: string; dbId: string }
    const body = z.object({ confirm: z.string(), forget: z.boolean().optional() }).parse(req.body ?? {})
    const cluster = await loadCluster(req.workspaceId!, id)
    const current = await loadClusterDatabase(req.workspaceId!, id, dbId)
    if (body.confirm !== current.name) throw errors.badRequest('confirm_mismatch', `Type the database name (${current.name}) to delete it`)
    let detail: string[] = []
    if (!body.forget) {
      try {
        detail = await removeObjects(await apisFor(cluster), current, true)
      } catch (err) {
        throw errors.conflict('database_delete_failed', `The cluster refused: ${messageOf(err)}. Nothing was forgotten — fix that, or delete with "forget" if the cluster is gone.`)
      }
    }
    await db.delete(hostDatabases).where(eq(hostDatabases.id, current.id))
    await vault.removeAll('host_database', current.id)
    await audit(req, 'k8s.database_delete', id, { database: current.name, namespace: current.namespace, engine: current.engine, forgot: Boolean(body.forget) })
    return { deleted: true, removedOnHost: !body.forget, detail }
  })
}
