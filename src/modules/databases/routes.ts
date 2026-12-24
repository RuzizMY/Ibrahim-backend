import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { servicesDeploy } from '../../db/schema/deployments.js'
import { hostDatabases, infraNodes } from '../../db/schema/infra.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { hasScope } from '../../plugins/auth.js'
import { assertAppWritable, assertEnvironmentConfirmed, ENV_KEY_RE, listVarRows, pendingRestart, putVars } from '../applications/environments.js'
import { loadApplication, loadEnvironment, type AppEnvironmentRow, type ApplicationRow } from '../applications/service.js'
import { loadTarget } from '../deployments/service.js'
import { getNodePolicy } from '../infra/command-service.js'
import { connectionUrls, databaseSupport, ENGINE_META, engineCatalog, serializeHostDatabase, settleCreate } from '../infra/host-databases.js'
import type { DatabaseEngine } from '../infra/protocol.js'
import type { InfraNodeRow } from '../infra/service.js'
import { defaultStorageGb, describeClusterDatabases } from '../k8s/databases.js'
import { DEFAULT_ENV_KEY, planAttach, type AppPlacement } from './attach-plan.js'
import type { ClusterRow } from '../k8s/client.js'
import { objectLevelOf } from '../teams/access.js'
import { assertObjectAccess, canRead, hasModule, loadRequestAccess } from '../teams/gate.js'

/**
 * Databases as their own thing: one list over every place a database runs — a Fleet Agent
 * host (Docker, `infra/host-databases.ts`) or a Kubernetes cluster (`k8s/databases.ts`) —
 * and the one action that crosses modules: handing a database's address to an application.
 *
 * Creating and operating a database stays on its place's own routes
 * (`/infra/nodes/:id/databases…`, `/k8s/clusters/:id/databases…`), so each keeps its own
 * module gate, object restriction and permission rule. This plugin belongs to no module:
 * each half of the list is left out, and said to be, for a reader who may not see it.
 */

type Row = typeof hostDatabases.$inferSelect

async function placementOf(app: ApplicationRow, environment: AppEnvironmentRow): Promise<AppPlacement> {
  let targetId: string | null = environment.targetId ?? null
  if (!targetId && app.serviceId) {
    const [service] = await db
      .select({ targetId: servicesDeploy.targetId })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, app.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
      .limit(1)
    targetId = service?.targetId ?? null
  }
  const runtime = String(((app.config ?? {}) as { runtime?: string }).runtime ?? 'container')
  if (!targetId) return { targetType: null, targetId: null, nodeId: null, clusterIds: [], namespace: null, runtime }
  const target = await loadTarget(app.workspaceId, targetId).catch(() => null)
  if (!target) return { targetType: null, targetId: null, nodeId: null, clusterIds: [], namespace: null, runtime }
  const cfg = (target.config ?? {}) as Record<string, unknown>
  const clusters =
    target.type === 'kubernetes'
      ? await db
          .select({ id: k8sClusters.id })
          .from(k8sClusters)
          .where(and(eq(k8sClusters.workspaceId, app.workspaceId), eq(k8sClusters.deployTargetId, target.id)))
      : []
  return {
    targetType: target.type,
    targetId: target.id,
    nodeId: typeof cfg.nodeId === 'string' ? cfg.nodeId : null,
    clusterIds: clusters.map((c) => c.id),
    // an environment in its own namespace says so; otherwise the target's, else `default`
    namespace: target.type === 'kubernetes' ? (environment.namespace ?? (typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : 'default')) : null,
    runtime,
  }
}

const attachSchema = z
  .object({
    applicationId: z.string().uuid(),
    environmentId: z.string().uuid(),
    key: z.string().regex(ENV_KEY_RE, 'letters, digits and _, not starting with a digit').max(128).optional(),
    /** answer what would happen and write nothing */
    dryRun: z.boolean().optional(),
    /** replace a setting of this name that already exists */
    overwrite: z.boolean().optional(),
    confirmEnvironment: z.string().optional(),
  })
  .strict()

export async function databaseRoutes(app: FastifyInstance): Promise<void> {
  const viewer = [app.requireRole('viewer')]
  const editor = [app.requireRole('editor'), app.requireScope('write:deployments')]

  const seesHosts = (req: FastifyRequest) => canRead(req, 'read:infra', 'fleet')
  const seesClusters = (req: FastifyRequest) => canRead(req, 'read:k8s', 'kubernetes')

  /**
   * Every database in the workspace, the catalog, and the places a new one can go.
   * A half the reader may not see is left out and named in `allowed`.
   */
  app.get('/databases', { preHandler: viewer }, async (req) => {
    const ws = req.workspaceId!
    const access = await loadRequestAccess(req)
    const visible = (type: 'infra_node' | 'k8s_cluster', id: string) => !access || objectLevelOf(access, type, id) !== 'none'
    const allowed = { hosts: seesHosts(req), clusters: seesClusters(req) }

    const [nodes, clusters, rows] = await Promise.all([
      allowed.hosts ? db.select().from(infraNodes).where(eq(infraNodes.workspaceId, ws)).orderBy(infraNodes.name) : Promise.resolve([] as InfraNodeRow[]),
      allowed.clusters ? db.select().from(k8sClusters).where(eq(k8sClusters.workspaceId, ws)).orderBy(k8sClusters.name) : Promise.resolve([] as ClusterRow[]),
      db.select().from(hostDatabases).where(eq(hostDatabases.workspaceId, ws)).orderBy(hostDatabases.name),
    ])
    const nodeList = (nodes as InfraNodeRow[]).filter((n) => visible('infra_node', n.id))
    const clusterList = (clusters as ClusterRow[]).filter((c) => visible('k8s_cluster', c.id))
    const nodeById = new Map(nodeList.map((n) => [n.id, n]))

    const onHosts = await Promise.all(
      rows
        .filter((r) => r.nodeId && nodeById.has(r.nodeId))
        .map(async (r) => {
          const node = nodeById.get(r.nodeId!)!
          const settled = await settleCreate(r)
          return { ...serializeHostDatabase(settled, node), place: { kind: 'node' as const, nodeId: node.id, nodeName: node.name }, storageGb: null, address: null, detail: null }
        }),
    )
    const inClusters = (
      await Promise.all(clusterList.map((c) => describeClusterDatabases(c, rows.filter((r) => r.clusterId === c.id))))
    ).flat()

    // a server is offered only if it could take a database now; the reason it could not is kept
    const hostPlaces = await Promise.all(
      nodeList
        .filter((n) => n.agentTokenHash)
        .map(async (n) => {
          const policy = await getNodePolicy(ws, n.id)
          const support = databaseSupport(n, policy.allowedActions)
          return { nodeId: n.id, name: n.name, supported: support.supported, block: support.block }
        }),
    )
    return {
      allowed,
      engines: engineCatalog().map((e) => ({ ...e, defaultStorageGb: defaultStorageGb(e.id), defaultEnvKey: DEFAULT_ENV_KEY[e.id] })),
      places: {
        hosts: hostPlaces,
        clusters: clusterList.map((c) => ({ clusterId: c.id, name: c.name, status: c.status })),
      },
      items: [...onHosts, ...inClusters].sort((a, b) => a.name.localeCompare(b.name)),
    }
  })

  /**
   * Give an application's environment this database's connection string as a secret
   * setting. `dryRun` answers whether the two can reach each other, at which address and
   * under which name, and writes nothing. The value takes effect on the next deploy.
   */
  app.post('/databases/:dbId/attach', { preHandler: editor }, async (req) => {
    const ws = req.workspaceId!
    const { dbId } = req.params as { dbId: string }
    if (!z.string().uuid().safeParse(dbId).success) throw errors.notFound('database', dbId)
    const body = attachSchema.parse(req.body ?? {})

    const [row] = await db
      .select()
      .from(hostDatabases)
      .where(and(eq(hostDatabases.id, dbId), eq(hostDatabases.workspaceId, ws)))
      .limit(1)
    if (!row) throw errors.notFound('database', dbId)
    // handing out the connection string is a reveal: it needs what Connect needs
    const onHost = Boolean(row.nodeId)
    if (!hasScope(req, onHost ? 'write:infra' : 'write:k8s')) throw errors.forbidden(`Token missing scope ${onHost ? 'write:infra' : 'write:k8s'}`)
    if (!hasModule(req, onHost ? 'fleet' : 'kubernetes', 'view')) throw errors.notFound('database', dbId)
    await assertObjectAccess(req, onHost ? 'infra_node' : 'k8s_cluster', (row.nodeId ?? row.clusterId)!, 'view')
    if (!hasModule(req, 'apps', 'operate')) throw errors.forbidden('You do not have access to change applications.')
    await assertObjectAccess(req, 'application', body.applicationId, 'operate')
    await assertObjectAccess(req, 'environment', body.environmentId, 'operate')

    const application = await loadApplication(ws, body.applicationId)
    const environment = await loadEnvironment(ws, body.applicationId, body.environmentId)

    const [node] = row.nodeId ? await db.select().from(infraNodes).where(inArray(infraNodes.id, [row.nodeId])).limit(1) : []
    const [cluster] = row.clusterId ? await db.select().from(k8sClusters).where(inArray(k8sClusters.id, [row.clusterId])).limit(1) : []
    const plan = planAttach(
      row,
      { nodeName: node?.name, publicAddress: node?.publicAddress, clusterName: cluster?.name },
      await placementOf(application, environment),
    )

    const engine = row.engine as DatabaseEngine
    const key = body.key ?? DEFAULT_ENV_KEY[engine]
    const existing = (await listVarRows(application, environment.slot)).some((v) => v.key === key)
    const meta = ENGINE_META[engine]
    const preview = {
      ...plan,
      port: plan.reachable ? (plan.internal ? meta.port : row.port) : null,
      key,
      exists: existing,
      database: { id: row.id, name: row.name, engine: row.engine, engineLabel: meta.label },
      environment: { id: environment.id, name: environment.name, slot: environment.slot },
    }
    if (body.dryRun) return { attached: false, ...preview }

    if (!plan.reachable) throw errors.conflict('not_reachable', plan.reason ?? 'This environment cannot reach this database.')
    if (row.status === 'creating' || row.status === 'failed')
      throw errors.conflict('database_not_ready', 'This database was not created yet. Wait for it to be running, then attach it.')
    if (existing && !body.overwrite)
      throw errors.conflict('key_exists', `${environment.name} already has a setting named ${key}. Choose another name, or replace it.`)
    assertAppWritable(application)
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)

    const password = await vault.get('host_database', row.id, 'password')
    if (!password) throw errors.notFound('database credentials', dbId)
    const url = connectionUrls(row, password, plan.host!, plan.internal)[0]!.url
    await putVars(application, environment.slot, [{ key, value: url, isSecret: true }])

    const meta2 = { database: row.name, engine: row.engine, key, applicationId: application.id, environmentId: environment.id, environment: environment.slot }
    await writeAudit({ workspaceId: ws, actorId: req.auth!.userId, action: 'database.attach', resourceType: onHost ? 'node' : 'k8s_cluster', resourceId: (row.nodeId ?? row.clusterId)!, metadata: meta2, ip: req.ip })
    // the value never enters the audit trail, the key does
    await writeAudit({ workspaceId: ws, actorId: req.auth!.userId, action: 'application.env_vars_set', resourceType: 'application', resourceId: application.id, metadata: { environmentId: environment.id, environment: environment.slot, keys: [key], from: 'database' }, ip: req.ip })
    const pending = await pendingRestart(application, environment.slot)
    return { attached: true, ...preview, exists: true, ...pending }
  })
}
