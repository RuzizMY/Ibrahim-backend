import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appDeployEvents, applications, deployments, deployTargets, servicesDeploy } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import {
  listAppDeployments,
  listEnvironments,
  loadApplication,
  loadRepos,
  rollupApplications,
  serializeApplication,
  type ApplicationRow,
} from '../applications/service.js'
import { listFailures, serializeFailure } from '../applications/explain.js'
import { findRollbackCandidate, loadDeployment } from '../deployments/service.js'
import { latestAttempt, loadLogs } from '../applications/logs.js'
import { listAppEvents, phaseOf, serializeAppEvent } from '../applications/timeline.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * PLAN_9 N7 — the Application read tools.
 *
 * The `application` scope is the one PLAN_6 built a whole failure vocabulary for
 * (§N7: "the failure catalog, build logs, deploy timeline"), and none of it was
 * reachable through the N3 tool set. These five tools close that, under exactly
 * the N3 rules: the owning module's loaders and serializers, the caller's
 * workspace, compact projections, no HTTP-to-self, no free-form SQL.
 *
 * The helper duplication below (`objectSchema`, `clampLimit`) mirrors what
 * `actions.ts` already does. It is deliberate: importing them from `tools.ts`
 * would make the registry file import this one and this one import it back, and a
 * runtime import cycle over module-level arrays is not worth saving six lines.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Applications are addressed by slug in the UI and by id in a scope, and a model
 * has no reason to know which it is holding. Slug first, because a uuid-shaped
 * slug is not a thing and a slug lookup cannot raise on a bad cast.
 */
async function resolveApp(ctx: ToolContext, ref: string): Promise<ApplicationRow> {
  const [bySlug] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.slug, ref), eq(applications.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (bySlug) return bySlug
  if (UUID_RE.test(ref)) return loadApplication(ctx.workspaceId, ref)
  throw errors.notFound('application', ref)
}

const appRef = { type: 'string', description: 'application slug or id' }

const appCitation = (app: { id: string; name: string }, path = '') => [
  { kind: 'document' as const, label: app.name, href: `/apps/${app.id}${path}`, resourceId: app.id },
]

// ---- list ---------------------------------------------------------------------------------

const listApplicationsInput = z.object({
  status: z.enum(['healthy', 'deploying', 'failed', 'never_deployed']).optional(),
  limit: limitSchema,
})

const listApplications: AssistantTool<z.infer<typeof listApplicationsInput>> = {
  name: 'listApplications',
  description:
    'List the applications in this workspace with their deploy status, last deployed version and environment.',
  risk: 'read',
  input: listApplicationsInput,
  parameters: objectSchema({
    status: {
      type: 'string',
      enum: ['healthy', 'deploying', 'failed', 'never_deployed'],
      description: 'filter by current deploy status',
    },
    limit: limitField('how many applications to return (default 20)'),
  }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(applications)
      .where(eq(applications.workspaceId, ctx.workspaceId))
      .orderBy(desc(applications.updatedAt))
      .limit(clampLimit(input.limit))
    // the rollup is what makes "status" mean the live deploy state rather than the
    // stale column — the /apps page reads the same two queries for the same reason
    const rollups = await rollupApplications(ctx.workspaceId, rows)
    const items = rows
      .map((row) => {
        const rollup = rollups.get(row.id)
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          kind: row.kind,
          status: rollup?.status ?? row.status,
          environment: rollup?.environment ?? null,
          version: rollup?.version ?? null,
          lastDeployedAt: rollup?.lastDeployedAt ?? null,
          archived: row.archivedAt !== null,
        }
      })
      .filter((app) => !input.status || app.status === input.status)
    // models add a status filter the user never asked for, then read the empty list
    // as "no applications" — the note is what turns that into a corrected retry
    return {
      items,
      ...(input.status && items.length === 0 && rows.length > 0
        ? {
            note: `no applications have status "${input.status}" — ${rows.length} exist with other statuses; call again without the status filter to see them`,
          }
        : {}),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((app) => ({
      kind: 'document' as const,
      label: app.name,
      href: `/apps/${app.id}`,
      resourceId: app.id,
    })),
}

// ---- one application ----------------------------------------------------------------------

const getApplicationInput = z.object({ app: z.string().min(1).max(200) })

const getApplication: AssistantTool<z.infer<typeof getApplicationInput>> = {
  name: 'getApplication',
  description:
    'One application in full: deploy status, repository, environments and its most recent deployments.',
  risk: 'read',
  input: getApplicationInput,
  parameters: objectSchema({ app: appRef }, ['app']),
  async run(ctx, input) {
    const row = await resolveApp(ctx, input.app)
    const [rollups, environments, repos, recent] = await Promise.all([
      rollupApplications(ctx.workspaceId, [row]),
      listEnvironments(ctx.workspaceId, row.id),
      row.projectId ? loadRepos([row.projectId]) : Promise.resolve(new Map()),
      listAppDeployments(row, 5),
    ])
    const app = serializeApplication(row, {
      rollup: rollups.get(row.id),
      environments,
      repo: row.projectId ? (repos.get(row.projectId) ?? null) : null,
    })
    return {
      id: app.id,
      slug: app.slug,
      name: app.name,
      description: app.description,
      kind: app.kind,
      status: app.status,
      version: app.version,
      commitSha: app.commitSha,
      lastDeployedAt: app.lastDeployedAt,
      lastEnvironment: app.lastEnvironment,
      repo: app.repo ?? null,
      // config can carry build args and a port; it never carries a secret (those
      // live in env_vars behind the vault), so it is safe to show and useful here
      config: app.config,
      environments: environments.map((env) => ({
        id: env.id,
        name: env.name,
        slot: env.slot,
        branchPattern: env.branchPattern,
        autoDeploy: env.autoDeploy,
        requiresApproval: env.requiresApproval,
      })),
      recentDeployments: recent.map((deployment) => ({
        id: deployment.id,
        status: deployment.status,
        environment: deployment.environment,
        version: deployment.version,
        commitSha: deployment.commitSha,
        error: deployment.error,
        startedAt: deployment.startedAt,
        finishedAt: deployment.finishedAt,
      })),
    }
  },
  cite: (_input, output) => appCitation(output as { id: string; name: string }),
}

// ---- failure catalog (PLAN_6 A3) -------------------------------------------------------------

const listAppFailuresInput = z.object({ app: z.string().min(1).max(200), limit: limitSchema })

const listAppFailures: AssistantTool<z.infer<typeof listAppFailuresInput>> = {
  name: 'listAppFailures',
  description:
    'Classified deploy and build failures for one application: what broke, why, the suggested fix and the log lines it was derived from.',
  risk: 'read',
  input: listAppFailuresInput,
  parameters: objectSchema({ app: appRef, limit: limitField('how many failures to return (default 10)') }, ['app']),
  async run(ctx, input) {
    const app = await resolveApp(ctx, input.app)
    const rows = await listFailures(ctx.workspaceId, app.id, clampLimit(input.limit, 10))
    return {
      app: { id: app.id, name: app.name },
      items: rows.map(serializeFailure).map((failure) => ({
        id: failure.id,
        cause: failure.cause,
        phase: failure.phase,
        source: failure.source,
        what: failure.what,
        why: failure.why,
        fix: failure.fix?.text ?? null,
        confidence: failure.confidence,
        deploymentId: failure.deploymentId,
        runId: failure.runId,
        resolvedAt: failure.resolvedAt,
        createdAt: failure.createdAt,
        // the evidence, not the whole log: the classifier already picked the lines
        // that mattered, and the executor clamps whatever is left
        logTail: failure.logTail.slice(-12),
      })),
    }
  },
  cite: (_input, output) => appCitation((output as { app: { id: string; name: string } }).app, '/logs'),
}

// ---- build / deploy logs -----------------------------------------------------------------------

const getAppLogsInput = z.object({
  app: z.string().min(1).max(200),
  deploymentId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
  limit: limitSchema,
})

const getAppLogs: AssistantTool<z.infer<typeof getAppLogsInput>> = {
  name: 'getAppLogs',
  description:
    'The build or deploy log of one attempt for an application. Defaults to the most recent attempt. Returns the tail of the output plus the attempt status and exit codes.',
  risk: 'read',
  input: getAppLogsInput,
  parameters: objectSchema(
    {
      app: appRef,
      deploymentId: { type: 'string', description: 'read this deployment instead of the latest attempt' },
      runId: { type: 'string', description: 'read this pipeline run instead of the latest attempt' },
      limit: limitField('how many log lines to return, newest last (default 40)'),
    },
    ['app'],
  ),
  async run(ctx, input) {
    const app = await resolveApp(ctx, input.app)
    const attempt =
      input.deploymentId || input.runId
        ? { deploymentId: input.deploymentId ?? null, runId: input.runId ?? null }
        : await latestAttempt(app)
    if (!attempt.deploymentId && !attempt.runId) {
      return { app: { id: app.id, name: app.name }, found: false, reason: 'this application has never built or deployed' }
    }
    const logs = await loadLogs({
      workspaceId: ctx.workspaceId,
      deploymentId: attempt.deploymentId,
      runId: attempt.runId,
      // read a wide window, hand back a narrow tail: the failure is at the end
      limit: 500,
    })
    const tail = clampLimit(input.limit, 40)
    return {
      app: { id: app.id, name: app.name },
      found: logs.lines.length > 0 || logs.status !== null,
      origin: logs.origin,
      sourceId: logs.sourceId,
      status: logs.status,
      live: logs.live,
      error: logs.error,
      exitCodes: logs.exitCodes,
      totalLines: logs.lines.length,
      lines: logs.lines.slice(-tail).map((line) => line.line),
    }
  },
  cite: (_input, output) => appCitation((output as { app: { id: string; name: string } }).app, '/logs'),
}

// ---- deploy timeline (PLAN_6 A2) -----------------------------------------------------------------

const getAppTimelineInput = z.object({
  app: z.string().min(1).max(200),
  deploymentId: z.string().uuid().optional(),
  limit: limitSchema,
})

const getAppTimeline: AssistantTool<z.infer<typeof getAppTimelineInput>> = {
  name: 'getAppTimeline',
  description:
    'The deploy timeline for an application: each phase (build, push, release, health check) with its status, message and duration, oldest first.',
  risk: 'read',
  input: getAppTimelineInput,
  parameters: objectSchema(
    {
      app: appRef,
      deploymentId: { type: 'string', description: 'restrict to one deployment' },
      limit: limitField('how many timeline events to return (default 40)'),
    },
    ['app'],
  ),
  async run(ctx, input) {
    const app = await resolveApp(ctx, input.app)
    const rows = await listAppEvents(ctx.workspaceId, app.id, {
      deploymentId: input.deploymentId,
      limit: clampLimit(input.limit, 40),
    })
    const events = rows.map(serializeAppEvent)
    return {
      app: { id: app.id, name: app.name },
      // the derived phase is the answer to "where did it stop?", which is the
      // question a timeline is usually opened to answer
      phase: phaseOf(rows),
      items: events.map((event) => ({
        phase: event.phase,
        status: event.status,
        type: event.type,
        message: event.message,
        durationMs: event.durationMs,
        deploymentId: event.deploymentId,
        at: event.at,
      })),
    }
  },
  cite: (_input, output) => appCitation((output as { app: { id: string; name: string } }).app, '/deployments'),
}

// ---- deployments across the workspace ----------------------------------------------------------

const listDeploymentsInput = z.object({
  status: z.enum(['pending', 'in_progress', 'healthy', 'unhealthy', 'rolled_back', 'failed']).optional(),
  limit: limitSchema,
})

const listDeployments: AssistantTool<z.infer<typeof listDeploymentsInput>> = {
  name: 'listDeployments',
  description: 'Recent deployments across the workspace, newest first, with status, environment and version.',
  risk: 'read',
  input: listDeploymentsInput,
  parameters: objectSchema({
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'healthy', 'unhealthy', 'rolled_back', 'failed'],
      description: 'filter by deployment status',
    },
    limit: limitField('how many deployments to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(deployments.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(deployments.status, input.status))
    const rows = await db
      .select()
      .from(deployments)
      .where(and(...conds))
      .orderBy(desc(deployments.createdAt))
      .limit(clampLimit(input.limit))
    // one lookup back to the app, so the model can name what deployed rather than
    // quoting a service uuid at the user
    const serviceIds = [...new Set(rows.map((row) => row.serviceId))]
    const apps = serviceIds.length
      ? await db
          .select({ id: applications.id, name: applications.name, serviceId: applications.serviceId })
          .from(applications)
          .where(
            and(
              eq(applications.workspaceId, ctx.workspaceId),
              or(...serviceIds.map((id) => eq(applications.serviceId, id))),
            ),
          )
      : []
    const byService = new Map(apps.map((app) => [app.serviceId, app]))
    return {
      items: rows.map((row) => {
        const app = byService.get(row.serviceId)
        return {
          id: row.id,
          app: app ? { id: app.id, name: app.name } : null,
          status: row.status,
          environment: row.environment,
          version: row.version,
          commitSha: row.commitSha,
          strategy: row.strategy,
          // pipeline · manual · rollback — a run of "rollback" entries is the rollback history
          trigger: (row.triggeredBy as { kind?: string } | null)?.kind ?? null,
          error: row.error,
          startedAt: row.startedAt,
          finishedAt: row.finishedAt,
          createdAt: row.createdAt,
        }
      }),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; app: { id: string; name: string } | null }> }).items ?? [])
      .slice(0, 5)
      .filter((item) => item.app !== null)
      .map((item) => ({
        kind: 'document' as const,
        label: item.app!.name,
        href: `/apps/${item.app!.id}/deployments`,
        resourceId: item.id,
      })),
}

// ---- one deployment -----------------------------------------------------------------------------

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — deployment depth: the canary, the rollback, the target.
 *
 * `listDeployments` says a deployment finished `unhealthy`. It cannot say what PLAN_11 R3
 * exists to record: whether the traffic split it reports was HONOURED by the cluster or
 * approximated by scaling replicas, what the canary analysis measured, and what a rollback
 * would put back. Those live on the deploy timeline and in the engine's own candidate
 * rule, and neither was reachable.
 */

const getDeploymentInput = z.object({ deploymentId: z.string().uuid() })

const TRAFFIC_EVENT_TYPES = ['TrafficShifted', 'CanaryAnalysis']

const getDeployment: AssistantTool<z.infer<typeof getDeploymentInput>> = {
  name: 'getDeployment',
  description:
    'One deployment in full: what was shipped and to which environment, what triggered it (a pipeline, a person, or a ROLLBACK and of what), ' +
    'the target it ran on, every canary traffic step with whether the weight was really honoured by the router or only approximated by instance count, ' +
    'each canary analysis verdict with what it measured, the version a rollback would restore, and any rollback already made from it. ' +
    'Use the id from listDeployments. Read this before proposing rollbackDeployment.',
  risk: 'read',
  input: getDeploymentInput,
  parameters: objectSchema({ deploymentId: { type: 'string', description: 'deployment id (from listDeployments)' } }, ['deploymentId']),
  async run(ctx, input) {
    const row = await loadDeployment(ctx.workspaceId, input.deploymentId)
    const finished = row.status !== 'pending' && row.status !== 'in_progress'
    const [[service], [app], events, rolledBackBy, candidate] = await Promise.all([
      db
        .select()
        .from(servicesDeploy)
        .where(and(eq(servicesDeploy.id, row.serviceId), eq(servicesDeploy.workspaceId, ctx.workspaceId)))
        .limit(1),
      db
        .select({ id: applications.id, name: applications.name })
        .from(applications)
        .where(and(eq(applications.serviceId, row.serviceId), eq(applications.workspaceId, ctx.workspaceId)))
        .limit(1),
      db
        .select()
        .from(appDeployEvents)
        .where(
          and(
            eq(appDeployEvents.workspaceId, ctx.workspaceId),
            eq(appDeployEvents.deploymentId, row.id),
            inArray(appDeployEvents.type, TRAFFIC_EVENT_TYPES),
          ),
        )
        .orderBy(asc(appDeployEvents.at))
        .limit(50),
      db
        .select({ id: deployments.id, status: deployments.status, version: deployments.version, createdAt: deployments.createdAt })
        .from(deployments)
        .where(
          and(
            eq(deployments.workspaceId, ctx.workspaceId),
            eq(deployments.serviceId, row.serviceId),
            sql`${deployments.triggeredBy}->>'fromDeploymentId' = ${row.id}`,
          ),
        )
        .orderBy(desc(deployments.createdAt))
        .limit(5),
      // the engine's own rule for "previous healthy", so what this reports is what a
      // rollback would actually ship
      finished ? findRollbackCandidate(row) : Promise.resolve(null),
    ])
    const [target] = service
      ? await db
          .select({ id: deployTargets.id, name: deployTargets.name, type: deployTargets.type, config: deployTargets.config })
          .from(deployTargets)
          .where(and(eq(deployTargets.id, service.targetId), eq(deployTargets.workspaceId, ctx.workspaceId)))
          .limit(1)
      : []

    const shifts = events
      .filter((event) => event.type === 'TrafficShifted')
      .map((event) => {
        const data = (event.data ?? {}) as { weightPct?: number; routing?: string; honored?: boolean; detail?: string }
        return {
          at: event.at,
          weightPct: data.weightPct ?? null,
          routing: data.routing ?? null,
          // false = the router could not split traffic, so replicas were scaled instead:
          // the percentage is then a share of INSTANCES, not of requests
          honored: data.honored ?? null,
          message: event.message,
        }
      })
    const analyses = events
      .filter((event) => event.type === 'CanaryAnalysis')
      .map((event) => ({ at: event.at, status: event.status, message: event.message, data: event.data }))
    const approximated = shifts.filter((shift) => shift.honored === false).length

    return {
      id: row.id,
      app: app ?? null,
      service: service ? { id: service.id, name: service.name, autoRollback: service.autoRollback } : null,
      status: row.status,
      environment: row.environment,
      version: row.version,
      commitSha: row.commitSha,
      releaseId: row.releaseId,
      strategy: row.strategy,
      triggeredBy: row.triggeredBy,
      error: row.error,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      createdAt: row.createdAt,
      target: target
        ? {
            id: target.id,
            name: target.name,
            type: target.type,
            // what the last Test probed: nginx / traefik really split traffic, `replicas`
            // approximates it, `none` cannot split at all
            trafficRouting: (target.config as { trafficRouting?: string } | null)?.trafficRouting ?? null,
          }
        : null,
      canary: service?.canary ?? null,
      trafficShifts: shifts,
      canaryAnalyses: analyses,
      rollbackTarget: candidate
        ? { deploymentId: candidate.id, version: candidate.version, commitSha: candidate.commitSha, releaseId: candidate.releaseId }
        : null,
      rolledBackBy,
      note: !finished
        ? 'This deployment is still in progress, so no rollback target is reported — a rollback is refused until it finishes.'
        : approximated > 0
          ? `${approximated} traffic step${approximated === 1 ? ' was' : 's were'} NOT honoured by the router: the weight was approximated by instance count, ` +
            'so "40%" there means 2 of 5 instances, not 40% of requests. Say so rather than quoting the percentage as traffic.'
          : !candidate
            ? 'There is no earlier healthy deployment of this service in this environment, so there is nothing to roll back to.'
            : 'rollbackTarget is what a rollback would ship right now. It is re-read at the moment a rollback runs.',
    }
  },
  cite: (_input, output) => {
    const out = output as { id: string; app: { id: string; name: string } | null }
    return out.app
      ? [{ kind: 'document' as const, label: out.app.name, href: `/apps/${out.app.id}/deployments`, resourceId: out.id }]
      : []
  },
}

// ---- deploy targets -----------------------------------------------------------------------------

const listDeployTargetsInput = z.object({
  type: z.enum(['kubernetes', 'ssh', 'agent', 'docker_swarm', 'vercel', 'railway']).optional(),
  limit: limitSchema,
})

/**
 * `config` is documented as non-secret and is still not forwarded whole: it is a jsonb an
 * operator typed into, and a host, a namespace and a routing mode answer every question a
 * target is asked without trusting that nobody ever pasted something else beside them.
 */
const TARGET_CONFIG_KEYS = [
  'namespace',
  'context',
  'host',
  'port',
  'user',
  'nodeId',
  'project',
  'projectId',
  'team',
  'teamId',
  'environment',
  'ingressClass',
  'trafficRouting',
  'tls',
] as const

const listDeployTargets: AssistantTool<z.infer<typeof listDeployTargetsInput>> = {
  name: 'listDeployTargets',
  description:
    'Where this workspace can deploy: every deploy target with its type (kubernetes, ssh, fleet agent, docker swarm, vercel, railway), ' +
    'which one is the workspace default, how many deploy services use it, and how it routes canary traffic — a real weighted split, ' +
    'an approximation by instance count, or none at all. Use it for "where does this run", "why can it not canary" and "Deploy is blocked: no target". ' +
    'Credentials are never part of a target\'s readable config.',
  risk: 'read',
  input: listDeployTargetsInput,
  parameters: objectSchema({
    type: {
      type: 'string',
      enum: ['kubernetes', 'ssh', 'agent', 'docker_swarm', 'vercel', 'railway'],
      description: 'only targets of this type',
    },
    limit: limitField('how many targets to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(deployTargets.workspaceId, ctx.workspaceId)]
    if (input.type) conds.push(eq(deployTargets.type, input.type))
    const rows = await db
      .select()
      .from(deployTargets)
      .where(and(...conds))
      .orderBy(desc(deployTargets.isDefault), desc(deployTargets.createdAt))
      .limit(clampLimit(input.limit))
    const usage = rows.length
      ? await db
          .select({ targetId: servicesDeploy.targetId, n: sql<number>`count(*)::int` })
          .from(servicesDeploy)
          .where(and(eq(servicesDeploy.workspaceId, ctx.workspaceId), inArray(servicesDeploy.targetId, rows.map((r) => r.id))))
          .groupBy(servicesDeploy.targetId)
      : []
    const used = new Map(usage.map((u) => [u.targetId, u.n]))
    return {
      total: rows.length,
      defaultTargetId: rows.find((row) => row.isDefault)?.id ?? null,
      items: rows.map((row) => {
        const cfg = (row.config ?? {}) as Record<string, unknown>
        return {
          id: row.id,
          name: row.name,
          type: row.type,
          isDefault: row.isDefault,
          services: used.get(row.id) ?? 0,
          config: Object.fromEntries(TARGET_CONFIG_KEYS.filter((key) => cfg[key] !== undefined).map((key) => [key, cfg[key]])),
          createdAt: row.createdAt,
        }
      }),
      ...(rows.length === 0
        ? {
            note: input.type
              ? `No ${input.type} deploy target exists.`
              : 'This workspace has no deploy target, so no application can deploy: the first Deploy answers target_required. One is created at /apps → Settings.',
          }
        : !rows.some((row) => row.isDefault) && rows.length > 1
          ? { note: 'Several targets exist and none is the default, so a new application has to be told where to run.' }
          : {}),
    }
  },
  cite: () => [{ kind: 'document', label: 'Deploy targets', href: '/apps?tab=settings' }],
}

export const ASSISTANT_APP_TOOLS: AssistantTool<never>[] = [
  listApplications,
  getApplication,
  listAppFailures,
  getAppLogs,
  getAppTimeline,
  listDeployments,
  getDeployment,
  listDeployTargets,
] as unknown as AssistantTool<never>[]
