import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { appRelations } from '../../db/schema/applications.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { loadTests } from '../../db/schema/loadtests.js'
import { pentestTargets } from '../../db/schema/pentest.js'
import { projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { serviceEdges } from '../telemetry/traces.js'
import { listDomains, type DomainView } from './domains.js'
import { findMonitoredService } from './metrics.js'
import { resolveAppTarget, type ApplicationRow, type AppEnvironmentRow } from './service.js'
import { detectedServiceForApp, telemetryServiceName } from './telemetry.js'

/**
 * docs/APPS.md — the application identity contract.
 *
 * Modules are correlated by stable ids and stated relationships, never by an
 * application's name. Almost every relationship is already WRITTEN somewhere —
 * the environment names its deploy target, a Kubernetes cluster names the deploy
 * target that holds its credential, a domain stores its Cloudflare zone, a
 * security target is made FROM an app environment, a load test says which app it
 * watches — so this file derives them on read and stores nothing it can derive.
 * A relationship read on every request cannot drift from the row it came from.
 *
 * What no row says lives in `app_relations`: a dependency someone added by hand,
 * or a derived relationship someone rejected. A rejection hides the derivation by
 * its key; it never edits the row the derivation came from.
 *
 * Telemetry-derived edges (`depends_on` from the trace service map) are the only
 * inferred ones, and they carry their evidence — span counts over a sampled
 * window — and a confidence below 100, because a span edge is an observation,
 * not a configuration.
 */

export const RELATION_KINDS = [
  'runs_on',
  'routes_through',
  'depends_on',
  'tests',
  'scans',
  'observed_as',
  'built_by',
] as const
export type RelationKind = (typeof RELATION_KINDS)[number]

export const ENTITY_TYPES = [
  'deploy_target',
  'k8s_cluster',
  'k8s_workload',
  'cloud_account',
  'cloud_resource',
  'cloudflare_zone',
  'hostname',
  'observe_service',
  'telemetry_service',
  'security_target',
  'load_test',
  'pipeline',
  'external_service',
] as const
export type EntityType = (typeof ENTITY_TYPES)[number]

export type RelationSource = 'deployment' | 'discovery' | 'manifest' | 'telemetry' | 'manual'

export interface AppRelation {
  /** derived: a deterministic key (`<kind>:<type>:<id>[:<env>]`); manual: the row id */
  key: string
  kind: RelationKind
  entity: { type: EntityType; id: string; name: string; ref: Record<string, string> }
  /** null = every environment */
  environmentId: string | null
  source: RelationSource
  /** 0..100 — 100 is configuration; below it is an observation */
  confidence: number
  /** one sentence naming the row or signal this came from */
  evidence: string
  validFrom: string | null
  validTo: string | null
  /** true for a row in `app_relations` */
  manual: boolean
}

export interface RelationSet {
  relations: AppRelation[]
  /** derived relationships somebody rejected — listed so they can be restored */
  rejected: AppRelation[]
  /** a source that could not be read, named rather than read as "no relationship" */
  gaps: string[]
}

const keyOf = (kind: RelationKind, type: EntityType, id: string, envId: string | null) =>
  `${kind}:${type}:${id}${envId ? `:${envId}` : ''}`

type Derived = Omit<AppRelation, 'key' | 'manual'>

const derived = (r: Derived): AppRelation => ({
  ...r,
  key: keyOf(r.kind, r.entity.type, r.entity.id, r.environmentId),
  manual: false,
})

/** One environment's relationships. Every lookup is best-effort and degrades to a gap. */
async function deriveForEnvironment(
  app: ApplicationRow,
  env: AppEnvironmentRow,
  gaps: string[],
  opts: { telemetry: boolean },
): Promise<AppRelation[]> {
  const out: AppRelation[] = []

  // runs_on — the environment's deploy target, and the cluster holding its credential
  if (env.targetId) {
    const [target] = await db
      .select({ id: deployTargets.id, name: deployTargets.name, type: deployTargets.type })
      .from(deployTargets)
      .where(and(eq(deployTargets.id, env.targetId), eq(deployTargets.workspaceId, app.workspaceId)))
      .limit(1)
    if (target) {
      out.push(
        derived({
          kind: 'runs_on',
          entity: { type: 'deploy_target', id: target.id, name: target.name, ref: { targetType: target.type } },
          environmentId: env.id,
          source: 'deployment',
          confidence: 100,
          evidence: `${env.name} deploys onto the ${target.type} target "${target.name}"`,
          validFrom: env.createdAt,
          validTo: null,
        }),
      )
      if (target.type === 'kubernetes') {
        const [cluster] = await db
          .select({ id: k8sClusters.id, name: k8sClusters.name })
          .from(k8sClusters)
          .where(and(eq(k8sClusters.deployTargetId, target.id), eq(k8sClusters.workspaceId, app.workspaceId)))
          .limit(1)
        let namespace = ''
        let workload = ''
        if (app.serviceId) {
          try {
            const ctx = await resolveAppTarget(app, env)
            namespace = ctx.namespace
            workload = ctx.deploymentName
          } catch {
            gaps.push(`${env.name}: the deploy service could not be resolved, so the workload name is unknown`)
          }
        }
        if (cluster) {
          out.push(
            derived({
              kind: 'runs_on',
              entity: { type: 'k8s_cluster', id: cluster.id, name: cluster.name, ref: namespace ? { namespace } : {} },
              environmentId: env.id,
              source: 'deployment',
              confidence: 100,
              evidence: `Cluster "${cluster.name}" is registered on the same deploy target`,
              validFrom: env.createdAt,
              validTo: null,
            }),
          )
        }
        if (workload) {
          out.push(
            derived({
              kind: 'runs_on',
              entity: {
                type: 'k8s_workload',
                id: `deployments/${namespace}/${workload}`,
                name: workload,
                ref: { ...(cluster ? { clusterId: cluster.id } : {}), namespace, kind: 'deployments', name: workload },
              },
              environmentId: env.id,
              source: 'manifest',
              confidence: 100,
              evidence: `The platform writes Deployment ${namespace}/${workload} on every deploy`,
              validFrom: null,
              validTo: null,
            }),
          )
        }
      }
    }
  }

  // routes_through — an AWS load balancer driving release traffic
  const router = (env.trafficRouter ?? null) as { type?: string; aws?: Record<string, string> } | null
  if (router?.type === 'aws_alb' && router.aws?.cloudAccountId) {
    const [account] = await db
      .select({ id: cloudAccounts.id, name: cloudAccounts.name, provider: cloudAccounts.provider })
      .from(cloudAccounts)
      .where(and(eq(cloudAccounts.id, router.aws.cloudAccountId), eq(cloudAccounts.workspaceId, app.workspaceId)))
      .limit(1)
    if (account) {
      const region = router.aws.region ?? ''
      out.push(
        derived({
          kind: 'routes_through',
          entity: { type: 'cloud_account', id: account.id, name: account.name, ref: { provider: account.provider, region } },
          environmentId: env.id,
          source: 'deployment',
          confidence: 100,
          evidence: `Release traffic is shifted by an ALB listener rule in ${region || 'AWS'}`,
          validFrom: null,
          validTo: null,
        }),
      )
      if (router.aws.ruleArn) {
        out.push(
          derived({
            kind: 'routes_through',
            entity: {
              type: 'cloud_resource',
              id: router.aws.ruleArn,
              name: 'ALB listener rule',
              ref: { accountId: account.id, region, ...(router.aws.listenerArn ? { listenerArn: router.aws.listenerArn } : {}) },
            },
            environmentId: env.id,
            source: 'deployment',
            confidence: 100,
            evidence: 'The canary weight is written onto this listener rule',
            validFrom: null,
            validTo: null,
          }),
        )
      }
    }
  }

  // observed_as — the observe service the platform registered, and the telemetry service
  const [monitored, detected] = await Promise.all([
    findMonitoredService(app, env).catch(() => null),
    detectedServiceForApp(app, env).catch(() => null),
  ])
  if (monitored) {
    out.push(
      derived({
        kind: 'observed_as',
        entity: { type: 'observe_service', id: monitored.id, name: monitored.name, ref: {} },
        environmentId: env.id,
        source: 'deployment',
        confidence: 100,
        evidence: `Registered for ${env.name} when it first went live`,
        validFrom: monitored.createdAt,
        validTo: null,
      }),
    )
  }
  if (detected) {
    out.push(
      derived({
        kind: 'observed_as',
        entity: {
          type: 'telemetry_service',
          id: detected.name,
          name: detected.name,
          ref: { environment: detected.environment },
        },
        environmentId: env.id,
        source: 'telemetry',
        confidence: 100,
        evidence: `Telemetry arrives as service.name "${detected.name}" (stamped by the deploy)`,
        validFrom: detected.firstSeenAt ?? null,
        validTo: null,
      }),
    )
  }

  // scans — a security target made from this environment
  const targets = await db
    .select({ id: pentestTargets.id, name: pentestTargets.name, baseUrl: pentestTargets.baseUrl, createdAt: pentestTargets.createdAt })
    .from(pentestTargets)
    .where(
      and(
        eq(pentestTargets.workspaceId, app.workspaceId),
        eq(pentestTargets.sourceKind, 'application_environment'),
        eq(pentestTargets.sourceRef, env.id),
      ),
    )
    .catch(() => {
      gaps.push('Security targets could not be read')
      return []
    })
  for (const t of targets) {
    out.push(
      derived({
        kind: 'scans',
        entity: { type: 'security_target', id: t.id, name: t.name, ref: { baseUrl: t.baseUrl } },
        environmentId: env.id,
        source: 'deployment',
        confidence: 100,
        evidence: `Security target created from ${env.name}`,
        validFrom: t.createdAt,
        validTo: null,
      }),
    )
  }

  // depends_on — what this service calls, from the trace service map. Observed, never configured.
  if (opts.telemetry && detected) {
    try {
      const graph = await serviceEdges(app.workspaceId, { from: 'now-24h', sampleSize: 2000 })
      for (const edge of graph.edges.filter((e) => e.source === detected.name && e.target !== detected.name)) {
        out.push(
          derived({
            kind: 'depends_on',
            entity: {
              type: 'external_service',
              id: edge.target,
              name: edge.target,
              ref: {
                p95Ms: String(Math.round(edge.p95DurationMs)),
                errorRate: String(edge.errorRate),
                calls: String(edge.count),
              },
            },
            environmentId: env.id,
            source: 'telemetry',
            // a handful of spans is a hint; a steady stream is a dependency
            confidence: edge.count >= 50 ? 90 : edge.count >= 10 ? 70 : 40,
            evidence: `${edge.count} calls seen in the last 24h of traces (${graph.sampled} spans sampled)`,
            validFrom: null,
            validTo: null,
          }),
        )
      }
    } catch {
      gaps.push('The trace service map could not be read, so dependencies are not shown')
    }
  }

  return out
}

/** Relationships that hold for every environment. */
async function deriveForApp(app: ApplicationRow, domains: DomainView[], envs: AppEnvironmentRow[], gaps: string[]) {
  const out: AppRelation[] = []

  if (app.projectId) {
    const [project] = await db
      .select({ id: projects.id, name: projects.name, repo: projects.repo })
      .from(projects)
      .where(and(eq(projects.id, app.projectId), eq(projects.workspaceId, app.workspaceId)))
      .limit(1)
    if (project) {
      out.push(
        derived({
          kind: 'built_by',
          entity: { type: 'pipeline', id: project.id, name: project.name, ref: { repo: project.repo } },
          environmentId: null,
          source: 'deployment',
          confidence: 100,
          evidence: `Built from ${project.repo}`,
          validFrom: app.createdAt,
          validTo: null,
        }),
      )
    }
  }

  // routes_through — every hostname, and the Cloudflare zone when we published its record
  const envIds = new Set(envs.map((e) => e.id))
  const zoneAccounts = new Set(domains.map((d) => d.cloudAccountId).filter((x): x is string => !!x))
  const accountNames = new Map<string, string>()
  if (zoneAccounts.size) {
    const rows = await db
      .select({ id: cloudAccounts.id, name: cloudAccounts.name })
      .from(cloudAccounts)
      .where(and(eq(cloudAccounts.workspaceId, app.workspaceId), inArray(cloudAccounts.id, [...zoneAccounts])))
      .catch(() => [])
    for (const r of rows) accountNames.set(r.id, r.name)
  }
  for (const d of domains) {
    const envId = d.environmentId && envIds.has(d.environmentId) ? d.environmentId : null
    const host = d.pathPrefix ? `${d.domain}${d.pathPrefix}` : d.domain
    out.push(
      derived({
        kind: 'routes_through',
        entity: { type: 'hostname', id: d.id, name: host, ref: { domain: d.domain, status: d.status, ssl: d.sslStatus } },
        environmentId: envId,
        source: 'deployment',
        confidence: 100,
        evidence: d.status === 'active' ? `${host} answers for this application` : `${host} is attached but ${d.status}`,
        validFrom: d.createdAt,
        validTo: null,
      }),
    )
    if (d.zoneId && d.cloudAccountId) {
      out.push(
        derived({
          kind: 'routes_through',
          entity: {
            type: 'cloudflare_zone',
            id: d.zoneId,
            name: accountNames.get(d.cloudAccountId) ?? 'Cloudflare zone',
            ref: { accountId: d.cloudAccountId, zoneId: d.zoneId, hostname: d.domain },
          },
          environmentId: envId,
          source: 'deployment',
          confidence: 100,
          evidence: `The DNS record for ${d.domain} was published in this Cloudflare zone`,
          validFrom: d.createdAt,
          validTo: null,
        }),
      )
    }
  }

  // tests — load tests that declare they watch this application
  const tests = await db
    .select({ id: loadTests.id, name: loadTests.name, createdAt: loadTests.createdAt })
    .from(loadTests)
    .where(and(eq(loadTests.workspaceId, app.workspaceId), sql`${loadTests.definition} -> 'watch' ->> 'appId' = ${app.id}`))
    .orderBy(desc(loadTests.createdAt))
    .limit(50)
    .catch(() => {
      gaps.push('Load tests could not be read')
      return []
    })
  for (const t of tests) {
    out.push(
      derived({
        kind: 'tests',
        entity: { type: 'load_test', id: t.id, name: t.name, ref: {} },
        environmentId: null,
        source: 'manifest',
        confidence: 100,
        evidence: `"${t.name}" names this application as what it puts load on`,
        validFrom: t.createdAt,
        validTo: null,
      }),
    )
  }

  return out
}

type RelationRow = typeof appRelations.$inferSelect

const fromRow = (row: RelationRow): AppRelation => ({
  key: row.id,
  kind: row.kind as RelationKind,
  entity: {
    type: row.entityType as EntityType,
    id: row.entityId,
    name: row.entityName || row.entityId,
    ref: (row.ref ?? {}) as Record<string, string>,
  },
  environmentId: row.environmentId,
  source: 'manual',
  confidence: 100,
  evidence: row.evidence || 'Added by hand',
  validFrom: row.validFrom,
  validTo: row.validTo,
  manual: true,
})

/**
 * Every relationship of one application, optionally narrowed to one
 * environment (an environment-less relationship applies to all of them).
 */
export async function appRelationSet(
  app: ApplicationRow,
  envs: AppEnvironmentRow[],
  opts: { environmentId?: string; telemetry?: boolean } = {},
): Promise<RelationSet> {
  const gaps: string[] = []
  const scoped = opts.environmentId ? envs.filter((e) => e.id === opts.environmentId) : envs
  const [domains, rows] = await Promise.all([
    listDomains(app).catch(() => {
      gaps.push('Domains could not be read')
      return [] as DomainView[]
    }),
    db
      .select()
      .from(appRelations)
      .where(and(eq(appRelations.workspaceId, app.workspaceId), eq(appRelations.appId, app.id))),
  ])
  const perEnv = await Promise.all(
    scoped.map((env) => deriveForEnvironment(app, env, gaps, { telemetry: opts.telemetry ?? true })),
  )
  const all = [...(await deriveForApp(app, domains, envs, gaps)), ...perEnv.flat()]

  const rejectedKeys = new Set(rows.filter((r) => r.state === 'rejected' && r.derivedKey).map((r) => r.derivedKey!))
  const inScope = (r: AppRelation) => !opts.environmentId || r.environmentId === null || r.environmentId === opts.environmentId
  const manual = rows.filter((r) => r.state === 'confirmed').map(fromRow)
  return {
    relations: [...all.filter((r) => !rejectedKeys.has(r.key)), ...manual].filter(inScope),
    rejected: all.filter((r) => rejectedKeys.has(r.key)).filter(inScope),
    gaps: [...new Set(gaps)],
  }
}

/** The `service.name` an app's telemetry carries — the logs/traces deep-link key. */
export const appServiceName = telemetryServiceName

// ---- writes -----------------------------------------------------------------------------------

export const createRelationSchema = z.object({
  environmentId: z.string().uuid().nullable().default(null),
  kind: z.enum(RELATION_KINDS),
  entityType: z.enum(ENTITY_TYPES),
  entityId: z.string().min(1).max(500),
  entityName: z.string().max(200).default(''),
  ref: z.record(z.string().max(100), z.string().max(2000)).default({}),
  evidence: z.string().max(500).default(''),
  validFrom: z.string().datetime({ offset: true }).nullable().default(null),
  validTo: z.string().datetime({ offset: true }).nullable().default(null),
})

export const rejectRelationSchema = z.object({ key: z.string().min(1).max(700) })

export async function addRelation(
  app: ApplicationRow,
  envs: AppEnvironmentRow[],
  body: z.infer<typeof createRelationSchema>,
  actorId: string,
): Promise<AppRelation> {
  if (body.environmentId && !envs.some((e) => e.id === body.environmentId)) {
    throw errors.badRequest('unknown_environment', 'That environment does not belong to this application')
  }
  if (body.validFrom && body.validTo && body.validTo <= body.validFrom) {
    throw errors.badRequest('invalid_window', '`validTo` must be after `validFrom`')
  }
  const [row] = await db
    .insert(appRelations)
    .values({
      workspaceId: app.workspaceId,
      appId: app.id,
      environmentId: body.environmentId,
      kind: body.kind,
      entityType: body.entityType,
      entityId: body.entityId,
      entityName: body.entityName,
      ref: body.ref,
      state: 'confirmed',
      evidence: body.evidence,
      validFrom: body.validFrom,
      validTo: body.validTo,
      createdBy: actorId,
    })
    .returning()
  return fromRow(row!)
}

/** Hide a derived relationship. Only a key the derivation actually produced can be rejected. */
export async function rejectRelation(
  app: ApplicationRow,
  envs: AppEnvironmentRow[],
  key: string,
  actorId: string,
): Promise<void> {
  const set = await appRelationSet(app, envs)
  const rel = set.relations.find((r) => r.key === key && !r.manual)
  if (!rel) {
    if (set.rejected.some((r) => r.key === key)) return
    throw errors.notFound('Derived relationship', key)
  }
  await db
    .insert(appRelations)
    .values({
      workspaceId: app.workspaceId,
      appId: app.id,
      environmentId: rel.environmentId,
      kind: rel.kind,
      entityType: rel.entity.type,
      entityId: rel.entity.id,
      entityName: rel.entity.name,
      ref: rel.entity.ref,
      state: 'rejected',
      derivedKey: key,
      evidence: rel.evidence,
      createdBy: actorId,
    })
    .onConflictDoNothing()
}

/** Remove a manual relationship, or restore a rejected derived one (by its key). */
export async function removeRelation(app: ApplicationRow, keyOrId: string): Promise<void> {
  const uuidLike = /^[0-9a-f-]{36}$/i.test(keyOrId)
  const deleted = await db
    .delete(appRelations)
    .where(
      and(
        eq(appRelations.workspaceId, app.workspaceId),
        eq(appRelations.appId, app.id),
        uuidLike ? eq(appRelations.id, keyOrId) : eq(appRelations.derivedKey, keyOrId),
      ),
    )
    .returning({ id: appRelations.id })
  if (!deleted.length) throw errors.notFound('Relationship', keyOrId)
}
