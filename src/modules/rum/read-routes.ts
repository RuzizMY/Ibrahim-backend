import { and, asc, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { deployments } from '../../db/schema/deployments.js'
import { rumKeys } from '../../db/schema/rum.js'
import { supportCaseLinks, supportCases } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { hasScope } from '../../plugins/auth.js'
import {
  rumErrors,
  rumOverview,
  rumPages,
  rumSession,
  rumSessions,
  rumSlowLoads,
  rumStoreAvailable,
  rumWorkspaceApps,
  RUM_WORKSPACE_APPS_MAX,
  type RumReadScope,
} from '../../telemetry-store/index.js'
import { loadApplication, type ApplicationRow } from '../applications/service.js'
import { hasModule } from '../teams/gate.js'
import { listScope } from '../teams/list-scope.js'
import { checkTimeRange, runGuardedQuery } from '../telemetry/query-guard.js'
import { canViewReplay } from './replay-read-routes.js'
import { correlateVersions, deployMarkers, rumEnvToSlot, type DeployRowLite } from './correlate.js'

/**
 * docs/ANALYTICS.md R2 — reading real-user monitoring for one application: Overview, Pages,
 * Errors, Sessions and one session's timeline.
 *
 * Every route goes through the O7 telemetry query guard with signal `rum`: a time range is
 * REQUIRED (never widened to all time) and at most TELEMETRY_QUERY_MAX_RANGE_RUM wide, a
 * per-workspace concurrency slot, the ES timeout, and a `telemetry.query` metric point.
 * The application is resolved first, which is the workspace-ownership check, and every
 * query is filtered by workspace AND application — the app id in the URL is never trusted
 * on its own. Rides `read:deployments` like the rest of the per-application routes.
 *
 * R3 (correlation): Overview joins the versions real users ran to the deployments that
 * shipped them (`correlate.ts`), `slow-loads` lists the slowest page loads with the backend
 * trace that served each, and one session names the support cases that link to it.
 *
 * What is NOT here: a raw event search. The reads are fixed shapes over a scrubbed store,
 * so nothing a browser sent can be turned into an arbitrary query by a reader.
 */

const tags = ['rum']
const appParams = z.object({ id: z.string().uuid() })
const sessionParams = z.object({ id: z.string().uuid(), sessionId: z.string().min(8).max(64).regex(/^[A-Za-z0-9-]+$/) })

const flag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => v === 'true' || v === '1')

const scopeQuery = z.object({
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  env: z.string().max(64).optional(),
  version: z.string().max(128).optional(),
})
const listQuery = scopeQuery.extend({ limit: z.coerce.number().int().min(1).max(200).default(50) })
const sessionsQuery = listQuery.extend({
  hasError: flag,
  slowLcp: flag,
  userId: z.string().max(128).optional(),
  path: z.string().max(1024).optional(),
  hasReplay: flag,
})
const sessionQuery = scopeQuery.extend({ limit: z.coerce.number().int().min(1).max(2000).default(1000) })

const DEPLOY_LOOKBACK_MS = 30 * 86_400_000

/**
 * R3 — the support cases whose report came from this session. Case titles are support data,
 * so they ride the caller's support access, not this route's: without it the answer is
 * `allowed: false`, never a 403 for the whole session.
 */
async function casesFor(req: FastifyRequest, sessionId: string) {
  if (!hasScope(req, 'read:support') || !hasModule(req, 'support')) return { allowed: false as const, items: [] }
  const rows = await db
    .select({
      id: supportCases.id,
      number: supportCases.number,
      title: supportCases.title,
      status: supportCases.status,
      linkedAt: supportCaseLinks.createdAt,
    })
    .from(supportCaseLinks)
    .innerJoin(supportCases, and(eq(supportCases.id, supportCaseLinks.caseId), eq(supportCases.workspaceId, supportCaseLinks.workspaceId)))
    .where(
      and(
        eq(supportCaseLinks.workspaceId, req.workspaceId!),
        eq(supportCaseLinks.targetType, 'rum_session'),
        eq(supportCaseLinks.targetId, sessionId),
      ),
    )
    .orderBy(desc(supportCaseLinks.createdAt))
    .limit(20)
  return { allowed: true as const, items: rows }
}

export async function rumReadRoutes(base: FastifyInstance, read: preValidationHookHandler[]): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()

  /** resolve app → check store → check range → guarded run */
  async function guarded<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    op: string,
    q: z.infer<typeof scopeQuery>,
    run: (scope: RumReadScope, application: ApplicationRow) => Promise<T>,
  ): Promise<T> {
    const { id } = req.params as { id: string }
    const application = await loadApplication(req.workspaceId!, id)
    if (!rumStoreAvailable()) {
      throw errors.badRequest('rum_store_unavailable', 'Real-user monitoring needs the platform Elasticsearch')
    }
    const range = { from: q.from, to: q.to }
    // validated twice on purpose: here for the resolved bounds, in the guard for the refusal path + metric
    const bounds = checkTimeRange('rum', range, 'required')!
    const scope: RumReadScope = {
      workspaceId: req.workspaceId!,
      appId: application.id,
      fromMs: bounds.fromMs,
      toMs: bounds.toMs,
      ...(q.env ? { env: q.env } : {}),
      ...(q.version ? { version: q.version } : {}),
    }
    return runGuardedQuery(
      { redis: app.redis, workspaceId: req.workspaceId!, signal: 'rum', op, range, rule: 'required', reply },
      () => run(scope, application),
    )
  }

  /** Deployments of this app's service from a month before the window to its end, as the join needs. */
  async function deploysFor(application: ApplicationRow, scope: RumReadScope): Promise<DeployRowLite[] | null> {
    if (!application.serviceId) return []
    const slot = rumEnvToSlot(scope.env)
    try {
      const rows = await db
        .select({
          id: deployments.id,
          version: deployments.version,
          commitSha: deployments.commitSha,
          environment: deployments.environment,
          status: deployments.status,
          releaseId: deployments.releaseId,
          createdAt: deployments.createdAt,
          startedAt: deployments.startedAt,
          finishedAt: deployments.finishedAt,
        })
        .from(deployments)
        .where(
          and(
            eq(deployments.serviceId, application.serviceId),
            eq(deployments.workspaceId, scope.workspaceId),
            gte(deployments.createdAt, new Date(scope.fromMs - DEPLOY_LOOKBACK_MS).toISOString()),
            lte(deployments.createdAt, new Date(scope.toMs).toISOString()),
            ...(slot ? [eq(deployments.environment, slot)] : []),
          ),
        )
        .orderBy(desc(deployments.createdAt))
        .limit(300)
      return rows.map((r) => ({
        id: r.id,
        version: r.version,
        commitSha: r.commitSha,
        environment: r.environment,
        status: r.status,
        releaseId: r.releaseId,
        at: r.finishedAt ?? r.startedAt ?? r.createdAt,
      }))
    } catch (err) {
      base.log.warn({ err }, 'rum: deployments read failed')
      return null
    }
  }

  const echo = (scope: RumReadScope) => ({
    from: new Date(scope.fromMs).toISOString(),
    to: new Date(scope.toMs).toISOString(),
  })

  /**
   * Every application at once — the workspace-wide Real users page. Lists the apps this caller
   * may see (archived ones left out, TM3-hidden ones excluded in SQL like `GET /applications`),
   * says which of them have a live RUM key, and adds one aggregation over exactly those ids.
   * An app with a key and no events is `installed` with zero sessions; an app without a key
   * is listed too, so the page can say "not set up" rather than leave it out.
   */
  app.get(
    '/rum/apps',
    { preValidation: read, schema: { tags, querystring: scopeQuery.omit({ version: true }) } },
    async (req, reply) => {
      if (!rumStoreAvailable()) {
        throw errors.badRequest('rum_store_unavailable', 'Real-user monitoring needs the platform Elasticsearch')
      }
      const q = req.query
      const range = { from: q.from, to: q.to }
      const bounds = checkTimeRange('rum', range, 'required')!
      const rows = await db
        .select({ id: applications.id, name: applications.name, slug: applications.slug, kind: applications.kind })
        .from(applications)
        .where(
          and(
            eq(applications.workspaceId, req.workspaceId!),
            isNull(applications.archivedAt),
            ...(await listScope(req, 'application', applications.id)),
          ),
        )
        .orderBy(asc(applications.name))
        .limit(RUM_WORKSPACE_APPS_MAX + 1)
      const truncated = rows.length > RUM_WORKSPACE_APPS_MAX
      const apps = rows.slice(0, RUM_WORKSPACE_APPS_MAX)
      const ids = apps.map((a) => a.id)
      const keyed = new Set(
        ids.length === 0
          ? []
          : (
              await db
                .selectDistinct({ applicationId: rumKeys.applicationId })
                .from(rumKeys)
                .where(and(eq(rumKeys.workspaceId, req.workspaceId!), inArray(rumKeys.applicationId, ids), isNull(rumKeys.revokedAt)))
            ).map((r) => r.applicationId),
      )
      const data = await runGuardedQuery(
        { redis: app.redis, workspaceId: req.workspaceId!, signal: 'rum', op: 'rum.workspace_apps', range, rule: 'required', reply },
        () =>
          rumWorkspaceApps({
            workspaceId: req.workspaceId!,
            appIds: ids,
            fromMs: bounds.fromMs,
            toMs: bounds.toMs,
            ...(q.env ? { env: q.env } : {}),
          }),
      )
      const byApp = new Map(data.items.map((i) => [i.appId, i]))
      return {
        range: { from: new Date(bounds.fromMs).toISOString(), to: new Date(bounds.toMs).toISOString() },
        timedOut: data.timedOut,
        partial: data.partial,
        truncated,
        items: apps.map((a) => {
          const m = byApp.get(a.id)
          return {
            id: a.id,
            name: a.name,
            slug: a.slug,
            // what the app is — RUM is browser data, so the page leaves api/worker apps out
            kind: a.kind,
            installed: keyed.has(a.id),
            sessions: m?.sessions ?? 0,
            pageViews: m?.pageViews ?? 0,
            errors: m?.errors ?? 0,
            sessionsWithError: m?.sessionsWithError ?? 0,
            errorRate: m?.errorRate ?? null,
            vitals: m?.vitals ?? (['LCP', 'INP', 'CLS'] as const).map((name) => ({ name, p75: null, samples: 0 })),
            lastSeen: m?.lastSeen ?? null,
          }
        }),
      }
    },
  )

  app.get(
    '/applications/:id/rum/overview',
    { preValidation: read, schema: { tags, params: appParams, querystring: scopeQuery } },
    async (req, reply) =>
      guarded(req, reply, 'rum.overview', req.query, async (scope, application) => {
        const [overview, deploys] = await Promise.all([rumOverview(scope), deploysFor(application, scope)])
        return {
          range: echo(scope),
          ...overview,
          // R3: each version joined to the deployment that shipped it; null = the read failed, never "none"
          versions: correlateVersions(overview.versions, deploys ?? []),
          deployments:
            deploys === null
              ? { available: false as const, items: [] }
              : {
                  available: true as const,
                  /** the slot deployments were filtered to, from the RUM env picker; null = every slot */
                  environment: rumEnvToSlot(scope.env),
                  linked: !!application.serviceId,
                  items: deployMarkers(deploys, overview.versions, scope.fromMs, scope.toMs),
                },
        }
      }),
  )

  app.get(
    '/applications/:id/rum/slow-loads',
    { preValidation: read, schema: { tags, params: appParams, querystring: listQuery } },
    async (req, reply) =>
      guarded(req, reply, 'rum.slow_loads', req.query, async (scope) => ({
        range: echo(scope),
        ...(await rumSlowLoads(scope, Math.min(req.query.limit, 100))),
      })),
  )

  app.get(
    '/applications/:id/rum/pages',
    { preValidation: read, schema: { tags, params: appParams, querystring: listQuery } },
    async (req, reply) =>
      guarded(req, reply, 'rum.pages', req.query, async (scope) => ({ range: echo(scope), ...(await rumPages(scope, req.query.limit)) })),
  )

  app.get(
    '/applications/:id/rum/errors',
    { preValidation: read, schema: { tags, params: appParams, querystring: listQuery } },
    async (req, reply) =>
      guarded(req, reply, 'rum.errors', req.query, async (scope) => ({ range: echo(scope), ...(await rumErrors(scope, req.query.limit)) })),
  )

  app.get(
    '/applications/:id/rum/sessions',
    { preValidation: read, schema: { tags, params: appParams, querystring: sessionsQuery } },
    async (req, reply) => {
      const { hasError, slowLcp, userId, path, hasReplay, limit } = req.query
      return guarded(req, reply, 'rum.sessions', req.query, async (scope) => ({
        range: echo(scope),
        ...(await rumSessions(scope, { hasError, slowLcp, hasReplay, userId: userId || undefined, path: path || undefined }, limit)),
      }))
    },
  )

  app.get(
    '/applications/:id/rum/sessions/:sessionId',
    { preValidation: read, schema: { tags, params: sessionParams, querystring: sessionQuery } },
    async (req, reply) => {
      const detail = await guarded(req, reply, 'rum.session', req.query, (scope) =>
        rumSession(scope, req.params.sessionId, req.query.limit),
      )
      if (!detail) throw errors.notFound('rum_session', req.params.sessionId)
      return {
        ...detail,
        cases: await casesFor(req, req.params.sessionId),
        // R4 — whether THIS caller may open the recording (role per app, view:replay for a token)
        replay: { ...detail.replay, canView: detail.replay.segments > 0 && (await canViewReplay(req, req.params.id)) },
      }
    },
  )
}
