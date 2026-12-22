import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, inArray, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { appInstalls, appStackInstalls } from '../../db/schema/apps.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource, serializeSource } from '../data-sources/service.js'
import { queryProxy } from '../query-proxy/service.js'
import { getApp, listApps, type AppDef, type TableDef } from './catalog.js'
import { diffUpgrade, generateDDL } from './ddl.js'
import {
  deployFineract,
  fineractDeploySchema,
  fineractManualBundle,
  fineractStackOptionsSchema,
  probeFineract,
} from './fineract-deploy.js'
import {
  removeInstallCollection,
  removeInstallEndpoints,
  seedInstallCollection,
  seedInstallEndpoints,
} from './endpoints.js'
import {
  deployStack,
  listStackInstalls,
  loadStackInstall,
  reconfigureStack,
  refreshStackInstall,
  removeStack,
  serializeStackInstall,
  stackActionSchema,
  stackDeploySchema,
  stackReconfigureSchema,
  stackRemoveSchema,
} from './stack-deploy.js'
import {
  STACK_TARGETS,
  getStack,
  listStacks,
  parseStackOptions,
  serializeStack,
  stackK8sManualBundle,
  stackManualBundle,
} from './stacks.js'
import type { WorkspaceRole } from '../k8s/rbac.js'
import { catalogDdlQuerySchema, installSchema, installsQuerySchema, uninstallSchema } from './schemas.js'
import {
  createInstall,
  dialectForSourceType,
  findConflictingInstall,
  loadInstall,
  type AppInstallRow,
} from './service.js'

/** Applications marketplace API (§18, plan 14). */

const serializeApp = (app: AppDef) => ({
  id: app.id,
  name: app.name,
  description: app.description,
  category: app.category,
  sourceKind: app.sourceKind ?? 'template',
  license: app.license ?? null,
  homepageUrl: app.homepageUrl ?? null,
  sourceUrl: app.sourceUrl ?? null,
  docsUrl: app.docsUrl ?? null,
  tags: app.tags ?? [],
  docs: app.docs ?? [],
  installOptions: app.installOptions ?? [],
  api: app.api ?? null,
  streaming: app.streaming ?? null,
  version: app.version,
  tables: app.tables,
  endpoints: app.endpoints.map((e) => ({
    method: e.method,
    path: e.path,
    summary: e.summary,
    mode: e.mode,
    params: e.params ?? [],
  })),
})

const serializeInstall = (row: AppInstallRow, sourceName?: string) => ({
  id: row.id,
  appId: row.appId,
  appVersion: row.appVersion,
  dataSourceId: row.dataSourceId,
  dataSourceName: sourceName ?? null,
  schemaName: row.schemaName,
  status: row.status,
  error: row.error,
  installedAt: row.installedAt,
  createdAt: row.createdAt,
})

export async function appsRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:apps')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:apps')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:apps')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'app_install',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  const sourceNames = async (workspaceId: string, ids: string[]): Promise<Map<string, string>> => {
    if (ids.length === 0) return new Map()
    const rows = await db
      .select({ id: dataSources.id, name: dataSources.name })
      .from(dataSources)
      .where(and(eq(dataSources.workspaceId, workspaceId), inArray(dataSources.id, [...new Set(ids)])))
    return new Map(rows.map((r) => [r.id, r.name]))
  }

  // ---- catalog (server-owned, versioned) --------------------------------------------

  app.get('/apps/catalog', { preHandler: read }, async () => ({ apps: listApps().map(serializeApp) }))

  app.get('/apps/catalog/:appId/ddl', { preHandler: read }, async (req) => {
    const { appId } = req.params as { appId: string }
    const query = catalogDdlQuerySchema.parse(req.query)
    const appDef = getApp(appId)
    if (!appDef) throw errors.notFound('app', appId)
    const schema = query.schema ?? appDef.id.replaceAll('-', '_')
    const ddl = generateDDL(appDef.tables, query.dialect, schema)
    return { appId, dialect: query.dialect, schema, statements: ddl.statements, sql: ddl.sql }
  })

  // ---- install ----------------------------------------------------------------------

  app.post('/apps/install', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = installSchema.parse(req.body)
    const appDef = getApp(body.appId)
    if (!appDef) throw errors.notFound('app', body.appId)

    const source = await loadSource(req.workspaceId!, body.dataSourceId)
    dialectForSourceType(source.type) // 400 if not postgresql|mysql

    const conflict = await findConflictingInstall(req.workspaceId!, body.dataSourceId, body.schemaName)
    if (conflict) {
      throw errors.conflict('install_conflict', `Schema "${body.schemaName}" already has an app installed`, {
        installId: conflict.id,
        appId: conflict.appId,
      })
    }

    const install = (await createInstall({
      workspaceId: req.workspaceId!,
      appId: appDef.id,
      appVersion: appDef.version,
      dataSourceId: body.dataSourceId,
      schemaName: body.schemaName,
      catalog: appDef.tables,
      createdBy: req.auth!.userId,
    })) as AppInstallRow & { jobId?: string }

    await audit(req, 'app_install.create', install.id, {
      appId: appDef.id,
      dataSourceId: body.dataSourceId,
      schemaName: body.schemaName,
    })
    return reply.status(202).send({ installId: install.id, jobId: install.jobId ?? null, ...serializeInstall(install, source.name) })
  })

  app.get('/apps/installs', { preHandler: read }, async (req) => {
    const query = installsQuerySchema.parse(req.query)
    const conds = [eq(appInstalls.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(appInstalls.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(appInstalls.createdAt, c.createdAt), and(eq(appInstalls.createdAt, c.createdAt), lt(appInstalls.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(appInstalls)
      .where(and(...conds))
      .orderBy(desc(appInstalls.createdAt), desc(appInstalls.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const names = await sourceNames(req.workspaceId!, page.items.map((r) => r.dataSourceId))
    return { items: page.items.map((r) => serializeInstall(r, names.get(r.dataSourceId))), nextCursor: page.nextCursor }
  })

  app.get('/apps/installs/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadInstall(req.workspaceId!, id)
    const names = await sourceNames(req.workspaceId!, [row.dataSourceId])
    return serializeInstall(row, names.get(row.dataSourceId))
  })

  // ---- uninstall (Admin+, audit-logged) ---------------------------------------------

  app.delete('/apps/installs/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = uninstallSchema.parse(req.body ?? {})
    const install = await loadInstall(req.workspaceId!, id)
    if (install.status === 'installing') {
      throw errors.conflict('install_active', 'Install is still in progress')
    }
    if (install.status === 'removed') {
      throw errors.conflict('already_removed', 'App install is already removed')
    }
    if (body.dropSchema) {
      // best-effort: source may be gone/unreachable — still mark removed
      await queryProxy.sql.installer
        .dropSchema(req.workspaceId!, install.dataSourceId, install.schemaName)
        .catch((err: unknown) => {
          throw errors.badRequest('drop_failed', `DROP SCHEMA failed: ${(err as Error).message}`)
        })
    }
    await db.update(appInstalls).set({ status: 'removed', error: null }).where(eq(appInstalls.id, id))
    await removeInstallEndpoints(req.workspaceId!, id) // tear down the seeded API
    await removeInstallCollection(req.workspaceId!, id) // and its mirror collection
    await audit(req, 'app_install.remove', id, {
      appId: install.appId,
      schemaName: install.schemaName,
      dropSchema: body.dropSchema,
    })
    return reply.status(200).send({ id, status: 'removed', dropSchema: body.dropSchema })
  })

  // ---- upgrade (additive migrations; destructive rejected) --------------------------

  app.post('/apps/installs/:id/upgrade', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const install = await loadInstall(req.workspaceId!, id)
    if (install.status !== 'installed') {
      throw errors.conflict('not_installed', 'Only an installed app can be upgraded')
    }
    const appDef = getApp(install.appId)
    if (!appDef) throw errors.notFound('app', install.appId)
    if (appDef.version === install.appVersion) {
      return { upgraded: false, fromVersion: install.appVersion, toVersion: appDef.version, additions: [] }
    }

    const source = await loadSource(req.workspaceId!, install.dataSourceId)
    const dialect = dialectForSourceType(source.type)
    // throws destructive_upgrade (400) with the offending change list when unsafe
    const diff = diffUpgrade(install.catalog as TableDef[], appDef.tables, dialect, install.schemaName)

    await queryProxy.sql.installer.runStatements(req.workspaceId!, install.dataSourceId, diff.statements)
    await db
      .update(appInstalls)
      .set({ appVersion: appDef.version, catalog: appDef.tables })
      .where(eq(appInstalls.id, id))

    // re-seed the API from the new catalog version (endpoints may have changed)
    const seedInput = {
      workspaceId: req.workspaceId!,
      appInstallId: id,
      dataSourceId: install.dataSourceId,
      schemaName: install.schemaName,
      dialect,
      createdBy: install.createdBy,
    }
    await removeInstallEndpoints(req.workspaceId!, id)
    await removeInstallCollection(req.workspaceId!, id)
    await seedInstallEndpoints(appDef, seedInput)
    await seedInstallCollection(appDef, seedInput)
    await audit(req, 'app_install.upgrade', id, {
      appId: appDef.id,
      fromVersion: install.appVersion,
      toVersion: appDef.version,
      additions: diff.additions,
    })
    return {
      upgraded: true,
      fromVersion: install.appVersion,
      toVersion: appDef.version,
      additions: diff.additions,
      applied: diff.statements.length,
    }
  })

  // ---- Apache Fineract server (CORE_BANKING.md) ---------------------------------------
  // Installs the Fineract server itself; the staging schema above is a separate install.

  /** Manual option: the same compose stack the automated deploy runs, for copy-paste. */
  app.get('/apps/fineract/manual', { preHandler: read }, async (req) => {
    return fineractManualBundle(fineractStackOptionsSchema.parse(req.query))
  })

  /**
   * Automated option: runs the stack on a fleet node via the agent's `run-script`
   * (dual-control applies per node policy) and creates the apache_fineract
   * connector. Fineract keeps starting after this returns — poll /health.
   */
  app.post(
    '/apps/fineract/deploy',
    { preHandler: [...write, app.requireScope('write:infra'), app.requireScope('write:connectors')] },
    async (req, reply) => {
      const input = fineractDeploySchema.parse(req.body)
      const result = await deployFineract({
        redis: app.redis,
        workspaceId: req.workspaceId!,
        userId: req.auth!.userId,
        ip: req.ip,
        input,
      })
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth!.userId,
        action: 'fineract.deploy',
        resourceType: 'node',
        resourceId: input.nodeId,
        metadata: {
          commandId: result.commandId,
          dataSourceId: result.dataSource.id,
          dbEngine: input.dbEngine,
          imageTag: input.imageTag,
          port: input.port,
        },
        ip: req.ip,
      })
      return reply.status(202).send({
        commandId: result.commandId,
        baseUrl: result.baseUrl,
        dataSource: await serializeSource(result.dataSource),
        warnings: result.warnings,
      })
    },
  )

  app.get('/apps/fineract/health', { preHandler: read }, async (req) => {
    const { dataSourceId } = z.object({ dataSourceId: z.string().uuid() }).parse(req.query)
    return probeFineract(req.workspaceId!, dataSourceId)
  })

  // ---- container stacks (stacks.ts) ---------------------------------------------------
  // Compose bundles of software somebody else wrote — Debezium + Kafka, PostgreSQL,
  // Redis — installed on a host that has Docker and nothing else.

  /**
   * A stack reaches a machine through somebody else's module, and carries that
   * module's scope: `infra` for a fleet node's run-script, `k8s` for a cluster.
   * Reading a cluster is a read; asking a node anything is a command, so that
   * side is always a write.
   */
  const requireTargetScope = async (
    req: FastifyRequest,
    target: 'docker' | 'kubernetes',
    access: 'read' | 'write' = 'write',
  ): Promise<void> => {
    const scope = target === 'kubernetes' ? `${access}:k8s` : 'write:infra'
    // the same check a preHandler would run; it throws, and the error handler answers
    await (app.requireScope(scope) as unknown as (req: FastifyRequest) => Promise<void>)(req)
  }

  app.get('/apps/stacks', { preHandler: read }, async () => ({ stacks: listStacks().map(serializeStack) }))

  /**
   * Manual option: the same files the automated install writes, for copy-paste.
   * `target` picks which — a compose bundle, or a manifest for a cluster — and
   * the stack's options ride the query string beside it.
   */
  app.get('/apps/stacks/:stackId/manual', { preHandler: read }, async (req) => {
    const { stackId } = req.params as { stackId: string }
    const { target, ...options } = z
      .object({ target: z.enum(STACK_TARGETS).default('docker') })
      .passthrough()
      .parse(req.query)
    const stack = getStack(stackId)
    const values = parseStackOptions(stack, options, target)
    return target === 'kubernetes' ? stackK8sManualBundle(stack, values) : stackManualBundle(stack, values)
  })

  /**
   * Automated option. `clusterId` installs on a registered cluster through the
   * Helm and apply engines (their role bindings and audit apply); `nodeId`
   * writes a compose bundle on a fleet node through the agent's `run-script`
   * (dual control applies per node policy). Either way images are still being
   * pulled when this returns — poll the install's `/refresh`.
   *
   * One route, two scopes: the target decides which is needed, and it is checked
   * here because a preHandler cannot read the body's meaning.
   */
  app.post('/apps/stacks/:stackId/deploy', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { stackId } = req.params as { stackId: string }
    const input = stackDeploySchema.parse(req.body)
    await requireTargetScope(req, input.clusterId ? 'kubernetes' : 'docker')
    const result = await deployStack({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      role: (req.memberRole ?? 'viewer') as WorkspaceRole,
      ip: req.ip,
      stackId,
      input,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'stack.deploy',
      resourceType: 'stack_install',
      resourceId: result.install.id,
      // options carry no secret: generated passwords are never among them
      metadata: {
        stackId,
        target: result.install.target,
        nodeId: input.nodeId ?? null,
        clusterId: input.clusterId ?? null,
        name: result.install.name,
        commandId: result.commandId,
        options: result.install.options,
      },
      ip: req.ip,
    })
    return reply.status(202).send({
      install: serializeStackInstall(result.install),
      commandId: result.commandId,
      secrets: result.secrets,
      warnings: result.warnings,
      nextSteps: input.clusterId ? (getStack(stackId).kubernetes?.nextSteps ?? []) : getStack(stackId).nextSteps,
    })
  })

  app.get('/apps/stacks/installs', { preHandler: read }, async (req) => ({
    items: (await listStackInstalls(req.workspaceId!)).map(serializeStackInstall),
  }))

  app.get('/apps/stacks/installs/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeStackInstall(await loadStackInstall(req.workspaceId!, id))
  })

  /**
   * Ask the host what compose is running and store the answer. A POST, not a
   * GET: it issues a command to a machine and writes a row.
   */
  app.post('/apps/stacks/installs/:id/refresh', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = stackActionSchema.parse(req.body ?? {})
    const install = await loadStackInstall(req.workspaceId!, id)
    await requireTargetScope(req, install.target === 'kubernetes' ? 'kubernetes' : 'docker', 'read')
    const fresh = await refreshStackInstall({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      ip: req.ip,
      install,
      approvedBy: body.approvedBy,
    })
    return serializeStackInstall(fresh)
  })

  /**
   * Change an install in place — option values, its configuration file, or
   * both — keeping the directory, the compose project and so the volumes.
   * Docker only; a cluster's objects are edited through the cluster screens.
   */
  app.post('/apps/stacks/installs/:id/reconfigure', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const input = stackReconfigureSchema.parse(req.body ?? {})
    const install = await loadStackInstall(req.workspaceId!, id)
    await requireTargetScope(req, install.target === 'kubernetes' ? 'kubernetes' : 'docker')
    const result = await reconfigureStack({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      ip: req.ip,
      install,
      input,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'stack.reconfigure',
      resourceType: 'stack_install',
      resourceId: install.id,
      // which file was replaced, never what it says: it holds credentials
      metadata: {
        stackId: install.stackId,
        target: install.target,
        nodeId: install.nodeId,
        name: install.name,
        commandId: result.commandId,
        changed: result.changed,
        options: result.install.options,
        replacedFiles: result.replacedFiles,
      },
      ip: req.ip,
    })
    return reply.status(202).send({
      install: serializeStackInstall(result.install),
      commandId: result.commandId,
      changed: result.changed,
      replacedFiles: result.replacedFiles,
      warnings: result.warnings,
    })
  })

  /**
   * Stop the stack and remove its directory. Volumes — the data — are kept
   * unless `removeVolumes` says otherwise. The record is deleted only once the
   * host confirms, or with `forget` when the host can no longer be asked.
   */
  app.delete('/apps/stacks/installs/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = stackRemoveSchema.parse(req.body ?? {})
    const install = await loadStackInstall(req.workspaceId!, id)
    await requireTargetScope(req, install.target === 'kubernetes' ? 'kubernetes' : 'docker')
    let commandId: string | null = null
    if (body.forget) {
      await db.delete(appStackInstalls).where(eq(appStackInstalls.id, install.id))
    } else {
      const removed = await removeStack({
        redis: app.redis,
        workspaceId: req.workspaceId!,
        userId: req.auth!.userId,
        role: (req.memberRole ?? 'viewer') as WorkspaceRole,
        ip: req.ip,
        install,
        removeVolumes: body.removeVolumes,
        approvedBy: body.approvedBy,
      })
      commandId = removed.commandId
    }
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'stack.remove',
      resourceType: 'stack_install',
      resourceId: install.id,
      metadata: {
        stackId: install.stackId,
        target: install.target,
        nodeId: install.nodeId,
        clusterId: install.clusterId,
        name: install.name,
        commandId,
        removeVolumes: body.removeVolumes,
        forget: body.forget,
      },
      ip: req.ip,
    })
    return reply.status(200).send({ removed: true, commandId })
  })
}
