import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { listScope } from '../teams/list-scope.js'
import { teams } from '../../db/schema/teams.js'
import { and, count, eq } from 'drizzle-orm'
import { v7 as newId } from 'uuid'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { getMemberRole } from '../../plugins/auth.js'
import { K8S_ALERT_CHECKS } from '../alerts/schemas.js'
import { installK8sAlertPack } from './alert-pack.js'
import { openStream } from '../realtime/routes.js'
import { editableManifest, runApply } from './apply.js'
import { registerClusterDatabaseRoutes } from './databases.js'
import { execWsUrl, storeExecSession } from './exec.js'
import {
  createRepo,
  deleteRepo,
  downloadChart,
  getRelease,
  listReleases,
  listRepos,
  loadRepo,
  parseValues,
  repoIndex,
  runRelease,
  searchCharts,
  showChart,
} from './helm.js'
import { compareClusters, fleetSummary, runBulk, searchResources, UNHEALTHY_STATUSES } from './fleet.js'
import { listOperations, rolloutStatus, runOperation, serializeOperation } from './ops.js'
import {
  assertOperationAllowed,
  createBinding,
  deleteBinding,
  listBindings,
  loadBinding,
  serializeBinding,
  updateBinding,
  type WorkspaceRole,
} from './rbac.js'
import {
  getResource,
  listCustomResources,
  listResources,
  namespaceOverview,
  nodeMetrics,
  objectEvents,
  ownerChain,
  podLogs,
  podMetrics,
} from './reader.js'
import {
  adoptableQuerySchema,
  applyManifestSchema,
  createHelmRepoSchema,
  helmChartDetailQuerySchema,
  helmChartQuerySchema,
  helmReleaseGetQuerySchema,
  helmReleaseListQuerySchema,
  helmReleaseSchema,
  editableQuerySchema,
  APPLY_MODES,
  bindingListQuerySchema,
  bulkActionSchema,
  clusterListQuerySchema,
  createBindingSchema,
  createClusterSchema,
  customResourceQuerySchema,
  eventQuerySchema,
  execSessionSchema,
  fleetCompareQuerySchema,
  fleetSearchQuerySchema,
  healthQuerySchema,
  K8S_CACHED_KINDS,
  K8S_DISTRIBUTIONS,
  K8S_BINDING_VERBS,
  K8S_KINDS,
  K8S_PROVIDERS,
  K8S_VERBS,
  logQuerySchema,
  metricsQuerySchema,
  operationListQuerySchema,
  OPERATION_SCHEMAS,
  patchBindingSchema,
  patchClusterSchema,
  resourceListQuerySchema,
  rolloutStatusQuerySchema,
  trafficQuerySchema,
  trafficTimelineQuerySchema,
  VERB_KINDS,
  type K8sVerb,
  type OperationInput,
} from './schemas.js'
import {
  createCluster,
  deleteCluster,
  healthHistory,
  latestHealthFor,
  listAdoptableCloudClusters,
  listAdoptableTargets,
  listClusters,
  loadCluster,
  probeClusterHealth,
  serializeCluster,
  serializeHealth,
  testCluster,
  updateCluster,
} from './service.js'
import { ADDONS, DEFAULT_CLUSTER_ISSUER, TRAEFIK_INGRESS_CLASS } from './addons.js'
import {
  addonCatalog,
  blueprintInputSchema,
  blueprintPlanSchema,
  blueprintStatus,
  blueprintStatusQuerySchema,
  clusterBaseline,
  createBlueprint,
  deleteBlueprint,
  listBlueprints,
  loadBlueprint,
  planItem,
  serializeBlueprint,
  updateBlueprint,
} from './blueprints.js'
import { registerK8sInsightRoutes } from './insights-routes.js'
import { clusterNodePools } from './nodepools.js'
import { clusterSetup } from './setup.js'
import { planFix, saveRouting, setupFixSchema, setupRoutingSchema } from './setup-fix.js'
import { clusterTraffic, trafficTimeline } from './traffic.js'
import { cachedResources, clusterChannel, syncClusterCache } from './watch.js'

/**
 * PLAN_5 K0/K1 API, mounted at `/k8s`. Nothing under `/infra`, `/deployments` or
 * `/alerts` changes — the four `/infra/k8s/:targetId/*` routes keep working and
 * keep calling the same functions.
 *
 * Roles: reads are Viewer+. Registering or editing a cluster is Admin+ because it
 * wires a credential with cluster-wide reach; testing and refreshing are Editor+
 * because they only re-run what the scheduler already does.
 */

export async function k8sRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:k8s')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:k8s')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:k8s')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    clusterId: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'k8s_cluster',
      resourceId: clusterId,
      metadata,
      ip: req.ip,
    })

  // A cluster stream is subscribable by any member of the cluster's workspace. The
  // channel names a cluster id, so ownership is resolved from the row, never from
  // the channel string.
  app.realtime.registerAuthorizer('k8s', async (channel, ctx) => {
    const clusterId = channel.startsWith('k8s:cluster:') ? channel.slice('k8s:cluster:'.length) : ''
    if (!clusterId) return false
    const [row] = await db
      .select({ workspaceId: k8sClusters.workspaceId })
      .from(k8sClusters)
      .where(eq(k8sClusters.id, clusterId))
      .limit(1)
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

  const clusterOf = (req: FastifyRequest) => {
    const { id } = req.params as { id: string }
    return loadCluster(req.workspaceId!, id)
  }

  registerClusterDatabaseRoutes(app, { read, write, admin })

  // ---- capability discovery ------------------------------------------------------------

  app.get('/k8s/meta', { preHandler: read }, async () => ({
    providers: K8S_PROVIDERS,
    distributions: K8S_DISTRIBUTIONS,
    kinds: K8S_KINDS,
    cachedKinds: K8S_CACHED_KINDS,
    verbs: K8S_VERBS,
    verbKinds: VERB_KINDS,
    /** what a role binding can grant — the verbs plus the manifest route's `apply` */
    bindingVerbs: K8S_BINDING_VERBS,
    applyModes: APPLY_MODES,
    // K3: the alert-rule picker is data-driven off this, so a new check appears
    // in the UI without a frontend release
    alertChecks: K8S_ALERT_CHECKS,
    unhealthyStatuses: UNHEALTHY_STATUSES,
  }))

  // ---- fleet (K3) ----------------------------------------------------------------------

  /**
   * Whole-fleet rollup. Served entirely from `k8s_cluster_health` and
   * `k8s_resource_cache`: no API server is called, so this route costs the same
   * with 3 clusters as with 300 and still answers while clusters are down.
   */
  app.get('/k8s/fleet', { preHandler: read }, async (req) => fleetSummary(req.workspaceId!))

  /** Cross-cluster object search over the cache. Every hit carries its `seenAt`. */
  app.get('/k8s/search', { preHandler: read }, async (req) => {
    const query = fleetSearchQuerySchema.parse(req.query)
    return searchResources(req.workspaceId!, query)
  })

  app.get('/k8s/compare', { preHandler: read }, async (req) => {
    const { clusterId } = fleetCompareQuerySchema.parse(req.query)
    return compareClusters(req.workspaceId!, clusterId)
  })

  /**
   * The bulk primitive: one action, N clusters, one outcome row each. Editor+ is
   * the outer gate and the K2 binding check still runs per cluster for `op`, so
   * this is not a way around RBAC — it is the same gate applied N times.
   */
  app.post('/k8s/fleet/bulk', { preHandler: write, config: { requireIdempotency: true } }, async (req) => {
    const body = bulkActionSchema.parse(req.body)
    const result = await runBulk(
      req.workspaceId!,
      { userId: req.auth!.userId, role: (req.memberRole ?? 'viewer') as WorkspaceRole, ip: req.ip },
      body,
    )
    if (!result.dryRun) {
      await audit(req, `k8s.bulk_${result.action}`, result.clusters[0]?.id ?? 'fleet', {
        action: result.action,
        clusters: result.clusters.map((c) => c.id),
        succeeded: result.succeeded,
        failed: result.failed,
      })
    }
    return result
  })

  // ---- cluster registry (K0) -----------------------------------------------------------

  app.get('/k8s/clusters', { preHandler: read }, async (req) => {
    const query = clusterListQuerySchema.parse(req.query)
    const rows = await listClusters(req.workspaceId!, query, await listScope(req, 'k8s_cluster', k8sClusters.id))
    return { items: rows.map(({ cluster, health }) => serializeCluster(cluster, health)) }
  })

  /**
   * What can be imported, and what already has been. Deploy targets are free to
   * enumerate; cloud clusters cost a provider API call, so they are only listed
   * when an account is named.
   */
  app.get('/k8s/adoptable', { preHandler: read }, async (req) => {
    const query = adoptableQuerySchema.parse(req.query)
    const targets = await listAdoptableTargets(req.workspaceId!)
    const cloud = query.cloudAccountId
      ? await listAdoptableCloudClusters(req.workspaceId!, query.cloudAccountId, query.region)
      : []
    return { targets, cloud }
  })

  app.post('/k8s/clusters', { preHandler: admin }, async (req, reply) => {
    const body = createClusterSchema.parse(req.body)
    const row = await createCluster(req.workspaceId!, req.auth!.userId, body)
    // probe immediately: a cluster whose credentials are wrong should say so on the
    // page that created it, not two minutes later on the fleet dashboard
    const health = await probeClusterHealth(row).catch(() => null)
    await audit(req, 'k8s.cluster_create', row.id, { name: row.name, mode: body.connect.mode })
    // The FIRST cluster brings the default alert rules; they are workspace-wide,
    // so a later cluster is already covered and must not put back a rule the
    // operator deleted. Never fatal — the cluster is registered either way.
    let alertRulesCreated = 0
    if (body.defaultAlerts) {
      const [{ total } = { total: 0 }] = await db
        .select({ total: count() })
        .from(k8sClusters)
        .where(eq(k8sClusters.workspaceId, req.workspaceId!))
      if (Number(total) === 1) {
        const pack = await installK8sAlertPack({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }).catch(
          () => null,
        )
        alertRulesCreated = pack?.created.length ?? 0
      }
    }
    const fresh = await loadCluster(req.workspaceId!, row.id)
    return reply.status(201).send({ ...serializeCluster(fresh, health), alertRulesCreated })
  })

  /**
   * Install the default Kubernetes alert rules by hand — for a workspace whose
   * clusters predate the pack, or one that deleted a rule and wants it back.
   * Adds only what is missing, so calling it twice is harmless.
   */
  app.post('/k8s/alert-pack', { preHandler: admin }, async (req) => {
    const pack = await installK8sAlertPack({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip })
    return {
      created: pack.created.map((r) => ({ id: r.id, name: r.name, severity: r.severity, labels: r.labels })),
      skipped: pack.skipped,
    }
  })

  app.get('/k8s/clusters/:id', { preHandler: read }, async (req) => {
    const cluster = await clusterOf(req)
    const health = await latestHealthFor([cluster.id])
    return serializeCluster(cluster, health.get(cluster.id) ?? null)
  })

  app.patch('/k8s/clusters/:id', { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchClusterSchema.parse(req.body ?? {})
    const row = await updateCluster(req.workspaceId!, id, body)
    await audit(req, 'k8s.cluster_update', id, {
      fields: Object.keys(body).filter((k) => k !== 'kubeconfig'),
      kubeconfigRotated: body.kubeconfig !== undefined,
    })
    const health = await latestHealthFor([id])
    return serializeCluster(row, health.get(id) ?? null)
  })

  app.delete('/k8s/clusters/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await loadCluster(req.workspaceId!, id)
    await deleteCluster(req.workspaceId!, id)
    await audit(req, 'k8s.cluster_delete', id, { name: existing.name, deployTargetId: existing.deployTargetId })
    return reply.status(204).send()
  })

  app.post('/k8s/clusters/:id/test', { preHandler: write }, async (req) => {
    const cluster = await clusterOf(req)
    const result = await testCluster(cluster)
    await audit(req, 'k8s.cluster_test', cluster.id, { ok: result.ok })
    return result
  })

  app.get('/k8s/clusters/:id/health', { preHandler: read }, async (req) => {
    const cluster = await clusterOf(req)
    const query = healthQuerySchema.parse(req.query)
    const rows = await healthHistory(cluster.id, query.limit)
    return { items: rows.map(serializeHealth) }
  })

  /** Probe now. Bypasses the schedule, not the credentials — a broken cluster still fails. */
  app.post('/k8s/clusters/:id/health', { preHandler: write }, async (req) => {
    const cluster = await clusterOf(req)
    return serializeHealth(await probeClusterHealth(cluster))
  })

  /** Refresh the resource cache for one cluster now — the manual half of the K1 poll loop. */
  app.post('/k8s/clusters/:id/sync', { preHandler: write }, async (req) => {
    const cluster = await clusterOf(req)
    return syncClusterCache(cluster)
  })

  // ---- read model (K1) ------------------------------------------------------------------

  app.get('/k8s/clusters/:id/overview', { preHandler: read }, async (req) => {
    const cluster = await clusterOf(req)
    return { items: await namespaceOverview(cluster) }
  })

  app.get('/k8s/clusters/:id/resources/:kind', { preHandler: read }, async (req) => {
    const { kind } = req.params as { kind: string }
    const query = resourceListQuerySchema.parse(req.query)
    return listResources(await clusterOf(req), kind, query)
  })

  /** Cluster-scoped read: nodes, persistentvolumes, storageclasses, crds, namespaces. */
  app.get('/k8s/clusters/:id/resources/:kind/:name', { preHandler: read }, async (req) => {
    const { kind, name } = req.params as { kind: string; name: string }
    return getResource(await clusterOf(req), kind, name, '')
  })

  app.get('/k8s/clusters/:id/resources/:kind/:namespace/:name', { preHandler: read }, async (req) => {
    const { kind, namespace, name } = req.params as { kind: string; namespace: string; name: string }
    return getResource(await clusterOf(req), kind, name, namespace)
  })

  /** Pod → ReplicaSet → Deployment. What turns a crashlooping pod into a broken release. */
  app.get('/k8s/clusters/:id/owners/:kind/:namespace/:name', { preHandler: read }, async (req) => {
    const { kind, namespace, name } = req.params as { kind: string; namespace: string; name: string }
    return { items: await ownerChain(await clusterOf(req), kind, name, namespace) }
  })

  app.get('/k8s/clusters/:id/logs', { preHandler: read }, async (req) => {
    const query = logQuerySchema.parse(req.query)
    const cluster = await clusterOf(req)
    return podLogs(cluster, query)
  })

  app.get('/k8s/clusters/:id/events', { preHandler: read }, async (req) => {
    const query = eventQuerySchema.parse(req.query)
    const cluster = await clusterOf(req)
    return { items: await objectEvents(cluster, query) }
  })

  app.get('/k8s/clusters/:id/metrics/nodes', { preHandler: read }, async (req) => {
    return nodeMetrics(await clusterOf(req))
  })

  app.get('/k8s/clusters/:id/metrics/pods', { preHandler: read }, async (req) => {
    const { namespace } = metricsQuerySchema.parse(req.query)
    return podMetrics(await clusterOf(req), namespace)
  })

  app.get('/k8s/clusters/:id/custom', { preHandler: read }, async (req) => {
    const query = customResourceQuerySchema.parse(req.query)
    return listCustomResources(await clusterOf(req), query)
  })

  /**
   * The traffic path (KUBERNETES.md §7 · §8 · §20): Ingress → Service →
   * EndpointSlice → Pod → Node joined into one answer, with the break named.
   * Read-only, live from the API server. The only Secret content read is the
   * public half of a TLS certificate an Ingress names — expiry and DNS names.
   */
  app.get('/k8s/clusters/:id/traffic', { preHandler: read }, async (req) => {
    const { namespace } = trafficQuerySchema.parse(req.query)
    return clusterTraffic(await clusterOf(req), namespace ?? null)
  })

  /** Events · operations · deployments · alerts around one Service's path, newest first. */
  app.get('/k8s/clusters/:id/traffic/timeline', { preHandler: read }, async (req) => {
    const query = trafficTimelineQuerySchema.parse(req.query)
    return trafficTimeline(await clusterOf(req), query)
  })

  /** Last known shape from `k8s_resource_cache` — what renders while a cluster is unreachable. */
  app.get('/k8s/clusters/:id/cached/:kind', { preHandler: read }, async (req) => {
    const { kind } = req.params as { kind: string }
    const { namespace } = resourceListQuerySchema.parse(req.query)
    const cluster = await clusterOf(req)
    return { items: await cachedResources(cluster.id, kind, namespace) }
  })

  // ---- operations (K2) --------------------------------------------------------------------

  /**
   * Every mutating verb, one route. Editor+ is the outer gate; the binding check
   * below is the inner one, and both must pass. The verb in the path selects the
   * body parser, so a `scale` body can never be mistaken for a `drain` body.
   */
  app.post('/k8s/clusters/:id/ops/:verb', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { verb } = req.params as { verb: string }
    if (!K8S_VERBS.includes(verb as K8sVerb)) {
      throw errors.badRequest('unknown_verb', `unsupported verb "${verb}" — expected one of ${K8S_VERBS.join(', ')}`)
    }
    const schema = OPERATION_SCHEMAS[verb as K8sVerb]
    const input = schema.parse({ ...(req.body as object), verb }) as OperationInput
    const cluster = await clusterOf(req)

    const binding = await assertOperationAllowed(
      req.workspaceId!,
      req.auth!.userId,
      (req.memberRole ?? 'viewer') as WorkspaceRole,
      { clusterId: cluster.id, namespace: input.namespace, verb: input.verb },
    )
    const { operation, result } = await runOperation(
      cluster,
      { type: 'user', id: req.auth!.userId, ip: req.ip },
      input,
      { bindingId: binding?.id ?? null },
    )
    return reply.status(201).send({ operation: serializeOperation(operation), result })
  })

  /**
   * Manifest apply · YAML edit · delete -f (KUBERNETES.md §4–§6). Editor+ is the
   * outer gate; a real write then needs a K2 binding for `apply` (or `delete`)
   * in every namespace the manifest touches, and an admin for kinds that change
   * cluster permissions. A dry run needs neither — it touches nothing — and is
   * not recorded; a real one is, whether it applied, failed or was refused.
   */
  app.post('/k8s/clusters/:id/apply', { preHandler: write, config: { requireIdempotency: true } }, async (req) => {
    const body = applyManifestSchema.parse(req.body)
    const cluster = await clusterOf(req)
    return runApply(cluster, { type: 'user', id: req.auth!.userId, ip: req.ip }, body, {
      userId: req.auth!.userId,
      role: (req.memberRole ?? 'viewer') as WorkspaceRole,
    })
  })

  /** The object as editable YAML — `kubectl edit`'s buffer. Secret values arrive masked. */
  app.get('/k8s/clusters/:id/editable', { preHandler: read }, async (req) => {
    const q = editableQuerySchema.parse(req.query)
    return editableManifest(await clusterOf(req), q.kind, q.namespace, q.name)
  })

  // ---- Helm (KUBERNETES.md §9) ----------------------------------------------------------

  const serializeRepo = (r: Awaited<ReturnType<typeof loadRepo>>) => ({
    id: r.id,
    name: r.name,
    url: r.url,
    lastSyncedAt: r.lastSyncedAt,
    lastError: r.lastError,
    createdAt: r.createdAt,
  })

  app.get('/k8s/helm/repositories', { preHandler: read }, async (req) => ({
    items: (await listRepos(req.workspaceId!)).map(serializeRepo),
  }))

  // adding a repository makes the SERVER fetch a URL, so it is Admin+ like the egress list
  app.post('/k8s/helm/repositories', { preHandler: admin }, async (req, reply) => {
    const body = createHelmRepoSchema.parse(req.body)
    const row = await createRepo(req.workspaceId!, req.auth!.userId, body)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.helm_repo_add',
      resourceType: 'helm_repository',
      resourceId: row.id,
      metadata: { name: row.name, url: row.url },
      ip: req.ip,
    })
    return reply.status(201).send(serializeRepo(row))
  })

  app.delete('/k8s/helm/repositories/:repoId', { preHandler: admin }, async (req, reply) => {
    const { repoId } = req.params as { repoId: string }
    await deleteRepo(req.workspaceId!, repoId)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.helm_repo_remove',
      resourceType: 'helm_repository',
      resourceId: repoId,
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  app.get('/k8s/helm/repositories/:repoId/charts', { preHandler: read }, async (req) => {
    const { repoId } = req.params as { repoId: string }
    const q = helmChartQuerySchema.parse(req.query)
    const repo = await loadRepo(req.workspaceId!, repoId)
    return { items: searchCharts(await repoIndex(req.workspaceId!, repo), q.q) }
  })

  /** A chart's versions, default values and README — what the install dialog is seeded from. */
  app.get('/k8s/helm/repositories/:repoId/charts/:chart', { preHandler: read }, async (req) => {
    const { repoId, chart } = req.params as { repoId: string; chart: string }
    const q = helmChartDetailQuerySchema.parse(req.query)
    const repo = await loadRepo(req.workspaceId!, repoId)
    const index = await repoIndex(req.workspaceId!, repo)
    const versions = index.get(chart)
    if (!versions) throw errors.notFound(`chart "${chart}"`)
    const { tgz, source } = await downloadChart(req.workspaceId!, repo, chart, q.version ?? null)
    const shown = await showChart(tgz)
    return {
      chart,
      version: source.version,
      appVersion: source.appVersion,
      description: source.description,
      icon: source.icon,
      versions: versions.map((v) => ({ version: v.version, appVersion: v.appVersion, created: v.created, deprecated: v.deprecated })),
      values: shown.values,
      readme: shown.readme,
    }
  })

  app.get('/k8s/clusters/:id/helm/releases', { preHandler: read }, async (req) => {
    const q = helmReleaseListQuerySchema.parse(req.query)
    return { items: await listReleases(await clusterOf(req), q.namespace ?? null) }
  })

  app.get('/k8s/clusters/:id/helm/releases/:namespace/:name', { preHandler: read }, async (req) => {
    const { namespace, name } = req.params as { namespace: string; name: string }
    const q = helmReleaseGetQuerySchema.parse(req.query)
    // values routinely hold credentials: a viewer sees the release, not what it was configured with
    const canSeeValues = ['owner', 'admin', 'editor'].includes(req.memberRole ?? 'viewer')
    return getRelease(await clusterOf(req), namespace, name, canSeeValues, q.revision)
  })

  /**
   * install · upgrade · rollback · uninstall — one route, one body, because all
   * four are the §4 apply engine with a release record around it. Preview is the
   * default (`dryRun: true`) and needs only Editor; a real write needs the same K2
   * `apply`/`delete` binding in every namespace the chart touches, and an admin
   * for kinds that change who can do what.
   */
  app.post('/k8s/clusters/:id/helm/releases', { preHandler: write, config: { requireIdempotency: true } }, async (req) => {
    const body = helmReleaseSchema.parse(req.body)
    if (body.op === 'install' || body.op === 'upgrade') parseValues(body.values)
    return runRelease(
      await clusterOf(req),
      { type: 'user', id: req.auth!.userId, ip: req.ip },
      { userId: req.auth!.userId, role: (req.memberRole ?? 'viewer') as WorkspaceRole },
      body,
      req.workspaceId!,
    )
  })

  // ---- cluster setup (KUBERNETES.md §28) ------------------------------------------------

  /**
   * The readiness checklist. Every line is a read the SERVER ran; one that could
   * not be read is `unknown`, never `ok`. Editor+: it names what this kubeconfig
   * may do, which is not a viewer's business.
   */
  app.get('/k8s/clusters/:id/setup', { preHandler: write }, async (req) => ({
    ...(await clusterSetup(await clusterOf(req))),
    addons: {
      traefik: { chart: ADDONS.traefik.chart, version: ADDONS.traefik.version, ingressClass: TRAEFIK_INGRESS_CLASS },
      certManager: { chart: ADDONS['cert-manager'].chart, version: ADDONS['cert-manager'].version, clusterIssuer: DEFAULT_CLUSTER_ISSUER },
    },
  }))

  /**
   * A named fix. It answers with a PLAN — a manifest for the §4 dialog or a
   * prefilled §9 install — and the screen runs that through the shipped preview.
   * Nothing is written from here except the pull secret (what a first deploy
   * already does) and an uploaded certificate, whose key must not travel back
   * through the browser's manifest editor; that one is dry-run by default.
   */
  app.post('/k8s/clusters/:id/setup/fix', { preHandler: write }, async (req) => {
    const body = setupFixSchema.parse(req.body)
    const cluster = await clusterOf(req)
    const plan = await planFix(
      cluster,
      {
        workspaceId: req.workspaceId!,
        userId: req.auth!.userId,
        role: (req.memberRole ?? 'viewer') as WorkspaceRole,
        actor: { type: 'user', id: req.auth!.userId, ip: req.ip },
      },
      body,
    )
    if (plan.kind === 'done' || (plan.kind === 'applied' && !('dryRun' in body && body.dryRun))) {
      // never the body: a certificate fix carries a private key
      await audit(req, `k8s.setup_fix_${body.fix}`, cluster.id, {
        fix: body.fix,
        ...(plan.kind === 'applied' ? { outcome: plan.result.outcome, names: plan.certificate.names } : {}),
      })
    }
    return plan
  })

  /** Per-target ingress class + HTTPS mode, merged onto the adopted target's config. */
  app.post('/k8s/clusters/:id/setup/routing', { preHandler: write }, async (req) => {
    const body = setupRoutingSchema.parse(req.body ?? {})
    const cluster = await clusterOf(req)
    const saved = await saveRouting(cluster, body)
    await audit(req, 'k8s.setup_routing', cluster.id, {
      targetId: saved.targetId,
      ingressClass: saved.routing.ingressClass,
      tlsMode: saved.routing.tlsMode,
      entryAddress: saved.routing.entryAddress,
    })
    return saved
  })

  // ---- add-on catalog + cluster blueprints (KUBERNETES.md §11) ----------------------------

  const seesValues = (req: FastifyRequest): boolean => ['owner', 'admin', 'editor'].includes(req.memberRole ?? 'viewer')

  const auditBlueprint = (req: FastifyRequest, action: string, id: string, metadata?: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'k8s_blueprint',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /** The curated entries a blueprint item can start from. Code, not rows. */
  app.get('/k8s/addons', { preHandler: read }, async () => ({ items: addonCatalog() }))

  app.get('/k8s/blueprints', { preHandler: read }, async (req) => ({
    items: (await listBlueprints(req.workspaceId!)).map((bp) => serializeBlueprint(bp, seesValues(req))),
  }))

  /**
   * Admin+: a blueprint is what every assigned cluster is measured against, and
   * its plans install controllers with cluster-wide reach. Saving one installs
   * NOTHING — each install is still a reviewed §9 operation.
   */
  app.post('/k8s/blueprints', { preHandler: admin }, async (req, reply) => {
    const body = blueprintInputSchema.parse(req.body)
    const bp = await createBlueprint(req.workspaceId!, req.auth!.userId, body)
    // names and pins only — values are where credentials live
    await auditBlueprint(req, 'k8s.blueprint_create', bp.row.id, {
      name: bp.row.name,
      items: bp.items.map((i) => `${i.chart}@${i.version}`),
      clusters: bp.clusters.length,
    })
    return reply.status(201).send(serializeBlueprint(bp, true))
  })

  app.get('/k8s/blueprints/:blueprintId', { preHandler: read }, async (req) => {
    const { blueprintId } = req.params as { blueprintId: string }
    return serializeBlueprint(await loadBlueprint(req.workspaceId!, blueprintId), seesValues(req))
  })

  app.put('/k8s/blueprints/:blueprintId', { preHandler: admin }, async (req) => {
    const { blueprintId } = req.params as { blueprintId: string }
    const body = blueprintInputSchema.parse(req.body)
    const bp = await updateBlueprint(req.workspaceId!, blueprintId, body)
    await auditBlueprint(req, 'k8s.blueprint_update', bp.row.id, {
      name: bp.row.name,
      items: bp.items.map((i) => `${i.chart}@${i.version}`),
      clusters: bp.clusters.length,
    })
    return serializeBlueprint(bp, true)
  })

  /** Deletes the declaration. Releases it installed stay on their clusters. */
  app.delete('/k8s/blueprints/:blueprintId', { preHandler: admin }, async (req, reply) => {
    const { blueprintId } = req.params as { blueprintId: string }
    await deleteBlueprint(req.workspaceId!, blueprintId)
    await auditBlueprint(req, 'k8s.blueprint_delete', blueprintId)
    return reply.status(204).send()
  })

  /**
   * Each assigned cluster measured against the blueprint — live, from the
   * cluster's own Helm records. Viewer+: it carries versions, states and the
   * PATHS of differing values, never a value.
   */
  app.get('/k8s/blueprints/:blueprintId/status', { preHandler: read }, async (req) => {
    const { blueprintId } = req.params as { blueprintId: string }
    const q = blueprintStatusQuerySchema.parse(req.query)
    return blueprintStatus(req.workspaceId!, blueprintId, q.clusterId)
  })

  /**
   * A prefilled §9 install or upgrade for one item on one cluster. It writes
   * nothing to the cluster; the Helm dialog previews and applies it. Editor+,
   * because the plan carries values.
   */
  app.post('/k8s/blueprints/:blueprintId/plan', { preHandler: write }, async (req) => {
    const { blueprintId } = req.params as { blueprintId: string }
    const body = blueprintPlanSchema.parse(req.body)
    return planItem(req.workspaceId!, { userId: req.auth!.userId, role: req.memberRole ?? 'viewer' }, blueprintId, body)
  })

  /** The blueprints this cluster is assigned to, judged against one read of it. */
  app.get('/k8s/clusters/:id/baseline', { preHandler: read }, async (req) => ({
    items: await clusterBaseline(await clusterOf(req)),
    checkedAt: new Date().toISOString(),
  }))

  /**
   * KUBERNETES.md §13 + §12's preflight: nodes grouped into the pools their own
   * labels name, requests against allocatable, and whether the cluster could
   * take a rolling upgrade right now. Read-only, live, nothing stored — and no
   * cloud account is asked anything.
   */
  registerK8sInsightRoutes(app, { read, write, admin }, clusterOf)

  app.get('/k8s/clusters/:id/node-pools', { preHandler: read }, async (req) => clusterNodePools(await clusterOf(req)))

  /** `kubectl rollout status` — read-only, so viewer, and deliberately not logged. */
  app.get('/k8s/clusters/:id/rollout', { preHandler: read }, async (req) => {
    const query = rolloutStatusQuerySchema.parse(req.query)
    return rolloutStatus(await clusterOf(req), query)
  })

  app.get('/k8s/operations', { preHandler: read }, async (req) => {
    const query = operationListQuerySchema.parse(req.query)
    const rows = await listOperations(req.workspaceId!, query)
    return { items: rows.map(serializeOperation) }
  })

  // ---- k8s role bindings (K2) ---------------------------------------------------------------

  /**
   * Bindings narrow who may run which verb where. Managing them is Admin+ for the
   * obvious reason: a grant you can write yourself is not a permission system.
   */
  app.get('/k8s/rbac/bindings', { preHandler: read }, async (req) => {
    const query = bindingListQuerySchema.parse(req.query)
    const rows = await listBindings(req.workspaceId!, query)
    return { items: rows.map(serializeBinding) }
  })

  app.post('/k8s/rbac/bindings', { preHandler: admin }, async (req, reply) => {
    const body = createBindingSchema.parse(req.body)
    if (body.clusterId) await loadCluster(req.workspaceId!, body.clusterId)
    // docs/TEAMS.md TM3 — a team binding must name a team of THIS workspace
    if (body.subjectType === 'team') {
      const [team] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, body.subjectId), eq(teams.workspaceId, req.workspaceId!)))
        .limit(1)
      if (!team) throw errors.notFound('team')
    }
    const row = await createBinding(req.workspaceId!, req.auth!.userId, body)
    await audit(req, 'k8s.binding_create', body.clusterId ?? 'all', {
      bindingId: row.id,
      subjectId: body.subjectId,
      verbs: body.verbs,
      namespacePattern: body.namespacePattern,
    })
    return reply.status(201).send(serializeBinding(row))
  })

  app.patch('/k8s/rbac/bindings/:bindingId', { preHandler: admin }, async (req) => {
    const { bindingId } = req.params as { bindingId: string }
    const body = patchBindingSchema.parse(req.body ?? {})
    if (body.clusterId) await loadCluster(req.workspaceId!, body.clusterId)
    const row = await updateBinding(req.workspaceId!, bindingId, body)
    await audit(req, 'k8s.binding_update', row.clusterId ?? 'all', { bindingId, fields: Object.keys(body) })
    return serializeBinding(row)
  })

  app.delete('/k8s/rbac/bindings/:bindingId', { preHandler: admin }, async (req, reply) => {
    const { bindingId } = req.params as { bindingId: string }
    const existing = await loadBinding(req.workspaceId!, bindingId)
    await deleteBinding(req.workspaceId!, bindingId)
    await audit(req, 'k8s.binding_delete', existing.clusterId ?? 'all', {
      bindingId,
      subjectId: existing.subjectId,
    })
    return reply.status(204).send()
  })

  // ---- exec / kubectl session (K2) -----------------------------------------------------------

  /**
   * Mints a single-use, expiry-bounded session plus a hub ticket, exactly like the
   * node terminal. Admin+ on both modes: a pod shell is unconstrained by the verb
   * allowlist, so it is not an editor-grade capability.
   */
  app.post('/k8s/clusters/:id/exec', { preHandler: admin }, async (req, reply) => {
    const body = execSessionSchema.parse(req.body ?? {})
    const cluster = await clusterOf(req)
    if (body.mode === 'exec' && (!body.pod || !body.namespace)) {
      throw errors.badRequest('exec_target_required', 'pod exec needs a namespace and a pod')
    }
    // fail here, not at the socket: an operator asking for a shell in a pod that
    // does not exist should get the reason, not a close code
    if (body.mode === 'exec') {
      await getResource(cluster, 'pods', body.pod!, body.namespace)
    }

    const sessionId = newId()
    const channel = `k8s-exec:${sessionId}`
    await storeExecSession(app, sessionId, {
      clusterId: cluster.id,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      role: (req.memberRole ?? 'viewer') as WorkspaceRole,
      mode: body.mode,
      namespace: body.namespace,
      ...(body.pod ? { pod: body.pod } : {}),
      ...(body.container ? { container: body.container } : {}),
      command: body.command,
      record: body.record,
    })
    const ticket = app.realtime.createTicket(req.auth!.userId, [channel], config.K8S_EXEC_TTL_SECONDS)
    await audit(req, 'k8s.exec_open', cluster.id, {
      sessionId,
      mode: body.mode,
      namespace: body.namespace,
      pod: body.pod ?? null,
      record: body.record,
    })
    return reply.status(201).send({
      sessionId,
      mode: body.mode,
      sessionToken: ticket.token,
      wsUrl: execWsUrl(sessionId, ticket.token),
      expiresAt: ticket.expiresAt,
    })
  })

  // ---- realtime -------------------------------------------------------------------------

  app.get('/k8s/clusters/:id/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string }
    const [row] = await db.select({ id: k8sClusters.id }).from(k8sClusters).where(eq(k8sClusters.id, id)).limit(1)
    if (!row) throw errors.notFound('cluster', id)
    await openStream(app, req, reply, clusterChannel(id))
  })
}
