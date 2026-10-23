import { createHash, randomBytes } from 'node:crypto'
import { resolveCname, resolveTxt } from 'node:dns/promises'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, gte, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { analyticsEvents, domains, firewallRules, projects } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import {
  analyticsRangeSchema,
  beaconSchema,
  createDomainSchema,
  createFirewallRuleSchema,
  patchFirewallRuleSchema,
} from './schemas.js'
import { loadProject } from './service.js'
import { bufferPageview, newPageview } from './beacon-buffer.js'

/**
 * Domains + firewall + traffic analytics (§12.2, plan 09 task 6). SSL issuance
 * is gated on the edge-hosting decision — verify + model only. Analytics on
 * Postgres per Open Decision #3 (revisit past ~5M events/day).
 */

type DomainRow = typeof domains.$inferSelect
type FirewallRow = typeof firewallRules.$inferSelect

const serializeDomain = (row: DomainRow) => ({
  id: row.id,
  projectId: row.projectId,
  domain: row.domain,
  branch: row.branch,
  status: row.status,
  sslStatus: row.sslStatus,
  verificationRecord: row.verificationRecord,
  addedAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeRule = (row: FirewallRow) => ({
  id: row.id,
  name: row.name,
  matchType: row.matchType,
  matchValue: row.matchValue,
  action: row.action,
  active: row.active,
  hits: row.hits,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const RANGE_DAYS: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 }

const rangeStart = (range: string): string =>
  new Date(Date.now() - (RANGE_DAYS[range] ?? 7) * 24 * 3600 * 1000).toISOString()

/**
 * Beacon token → project, cached in-process for a minute: the beacon is the one
 * public route hit once per visitor pageview, and the token→project mapping only
 * changes when a project is deleted (a stale hit then buffers a row for a project
 * that no longer exists, which its own retention ages out). Unknown tokens are
 * not cached, so a fresh project is never refused.
 */
const BEACON_PROJECT_TTL_MS = 60_000
const beaconProjects = new Map<string, { project: { id: string; workspaceId: string }; at: number }>()
async function projectForBeaconToken(token: string): Promise<{ id: string; workspaceId: string } | null> {
  const hit = beaconProjects.get(token)
  if (hit && Date.now() - hit.at < BEACON_PROJECT_TTL_MS) return hit.project
  const [project] = await db
    .select({ id: projects.id, workspaceId: projects.workspaceId })
    .from(projects)
    .where(eq(projects.webhookToken, token))
    .limit(1)
  if (!project) {
    beaconProjects.delete(token)
    return null
  }
  if (beaconProjects.size >= 10_000) beaconProjects.clear()
  beaconProjects.set(token, { project, at: Date.now() })
  return project
}

/** crude UA classification for the beacon — enough for the devices widget */
export function classifyUa(ua: string): { device: string; browser: string } {
  const device = /ipad|tablet/i.test(ua) ? 'tablet' : /mobile|android|iphone/i.test(ua) ? 'mobile' : 'desktop'
  const browser = /edg\//i.test(ua)
    ? 'edge'
    : /firefox\//i.test(ua)
      ? 'firefox'
      : /chrome\//i.test(ua)
        ? 'chrome'
        : /safari\//i.test(ua)
          ? 'safari'
          : 'other'
  return { device, browser }
}

export async function edgeRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- domains (§12.2) ---------------------------------------------------------

  app.get('/projects/:id/domains', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadProject(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(domains)
      .where(and(eq(domains.projectId, id), eq(domains.workspaceId, req.workspaceId!)))
      .orderBy(desc(domains.createdAt))
    return { items: rows.map(serializeDomain) }
  })

  app.post('/projects/:id/domains', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createDomainSchema.parse(req.body)
    await loadProject(req.workspaceId!, id)
    const domain = body.domain.toLowerCase()
    // the index is (domain, path_prefix) since applications can share a hostname
    // by path; a project still takes the whole hostname or none of it
    const [held] = await db.select({ id: domains.id }).from(domains).where(eq(domains.domain, domain)).limit(1)
    if (held) throw errors.conflict('domain_taken', `${domain} is already registered`)
    const verificationRecord = {
      type: 'TXT',
      name: `_ibrahim.${domain}`,
      value: `ibrahim-verify=${randomBytes(16).toString('hex')}`,
    }
    const [row] = await db
      .insert(domains)
      .values({
        workspaceId: req.workspaceId!,
        projectId: id,
        domain,
        branch: body.branch,
        verificationRecord,
        createdBy: req.auth!.userId,
      })
      .onConflictDoNothing({ target: [domains.domain, domains.pathPrefix] })
      .returning()
    if (!row) throw errors.conflict('domain_taken', `${domain} is already registered`)
    await audit(req, 'domain.create', 'domain', row.id, { domain })
    return reply.status(201).send(serializeDomain(row))
  })

  app.delete('/domains/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(domains)
      .where(and(eq(domains.id, id), eq(domains.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('domain', id)
    await db.delete(domains).where(eq(domains.id, id))
    await audit(req, 'domain.delete', 'domain', id, { domain: row.domain })
    return reply.status(204).send()
  })

  // DNS TXT (or CNAME) lookup → status update; SSL issuance stays 'pending'
  // until the edge-hosting decision lands (plan note)
  app.post('/domains/:id/verify', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(domains)
      .where(and(eq(domains.id, id), eq(domains.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('domain', id)
    const record = row.verificationRecord as { name: string; value: string }

    let verified = false
    let detail = ''
    try {
      const txt = await resolveTxt(record.name)
      verified = txt.some((chunks) => chunks.join('') === record.value)
      if (!verified) detail = `TXT records found at ${record.name}, none match`
    } catch (err) {
      detail = `TXT lookup failed: ${(err as { code?: string }).code ?? (err as Error).message}`
      // CNAME fallback (§12.2 "TXT/CNAME"): domain pointed at our edge host
      const edgeHost = new URL(config.PUBLIC_URL).hostname
      const cname = await resolveCname(row.domain).catch(() => [] as string[])
      if (cname.some((target) => target === edgeHost)) verified = true
    }

    const [updated] = await db
      .update(domains)
      .set({ status: verified ? 'active' : row.status === 'active' ? 'active' : 'pending' })
      .where(eq(domains.id, id))
      .returning()
    await audit(req, 'domain.verify', 'domain', id, { domain: row.domain, verified })
    return { ...serializeDomain(updated ?? row), verified, detail: verified ? undefined : detail }
  })

  // ---- firewall rules (§12.2) ------------------------------------------------------

  app.get('/firewall-rules', { preHandler: read }, async (req) => {
    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT), cursor: z.string().optional() })
      .parse(req.query)
    const conds = [eq(firewallRules.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(firewallRules.createdAt, c.createdAt), and(eq(firewallRules.createdAt, c.createdAt), lt(firewallRules.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(firewallRules)
      .where(and(...conds))
      .orderBy(desc(firewallRules.createdAt), desc(firewallRules.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeRule), nextCursor: page.nextCursor }
  })

  app.post('/firewall-rules', { preHandler: write }, async (req, reply) => {
    const body = createFirewallRuleSchema.parse(req.body)
    const [row] = await db
      .insert(firewallRules)
      .values({ ...body, workspaceId: req.workspaceId!, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('firewall rule insert failed')
    await audit(req, 'firewall_rule.create', 'firewall_rule', row.id, { name: row.name, action: row.action })
    return reply.status(201).send(serializeRule(row))
  })

  app.patch('/firewall-rules/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchFirewallRuleSchema.parse(req.body)
    const [row] = await db
      .update(firewallRules)
      .set(body)
      .where(and(eq(firewallRules.id, id), eq(firewallRules.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('firewall rule', id)
    await audit(req, 'firewall_rule.update', 'firewall_rule', id, { fields: Object.keys(body) })
    return serializeRule(row)
  })

  app.delete('/firewall-rules/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .delete(firewallRules)
      .where(and(eq(firewallRules.id, id), eq(firewallRules.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('firewall rule', id)
    await audit(req, 'firewall_rule.delete', 'firewall_rule', id, { name: row.name })
    return reply.status(204).send()
  })

  // ---- analytics (§12.2) ------------------------------------------------------------

  // beacon ingress: public (visitor browsers), keyed by the project webhook
  // token, rate-limited per token (§22.8)
  app.post(
    '/beacon/:projectToken',
    {
      config: {
        rateLimit: {
          max: 600,
          timeWindow: '1 minute',
          keyGenerator: (req: { params?: unknown }) =>
            `bcn:${(req.params as { projectToken?: string })?.projectToken ?? 'none'}`,
        },
      },
    },
    async (req, reply) => {
      const { projectToken } = req.params as { projectToken: string }
      const body = beaconSchema.parse(req.body ?? {})
      const project = await projectForBeaconToken(projectToken)
      if (!project) throw errors.notFound('project')

      const ua = (req.headers['user-agent'] as string | undefined) ?? ''
      const classified = classifyUa(ua)
      // sessionless visitor identity: stable per ip+ua per UTC day
      const visitorId =
        body.visitorId ??
        createHash('sha256').update(`${req.ip}|${ua}|${new Date().toISOString().slice(0, 10)}`).digest('hex').slice(0, 32)
      const country =
        body.country ??
        ((req.headers['cf-ipcountry'] as string | undefined) ?? (req.headers['x-vercel-ip-country'] as string | undefined)) ??
        null

      // P1: buffered — the worker drains the list in multi-row INSERTs (beacon-buffer.ts)
      await bufferPageview(
        app.redis,
        newPageview({
          workspaceId: project.workspaceId,
          projectId: project.id,
          visitorId,
          path: body.path,
          referrer: body.referrer ?? null,
          device: body.device ?? classified.device,
          browser: body.browser ?? classified.browser,
          country: country?.toUpperCase() ?? null,
        }),
      )
      return reply.status(204).send()
    },
  )

  const scoped = async (workspaceId: string, projectId: string, range: string) => {
    await loadProject(workspaceId, projectId)
    return and(
      eq(analyticsEvents.projectId, projectId),
      eq(analyticsEvents.workspaceId, workspaceId),
      gte(analyticsEvents.ts, rangeStart(range)),
    )
  }

  app.get('/projects/:id/analytics/summary', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { range } = analyticsRangeSchema.parse(req.query)
    const where = await scoped(req.workspaceId!, id, range)
    const [row] = await db
      .select({
        visitors: sql<number>`count(distinct ${analyticsEvents.visitorId})::int`,
        pageviews: sql<number>`count(*)::int`,
        bounced: sql<number>`(
          select count(*)::int from (
            select 1 from ${analyticsEvents}
            where ${where}
            group by ${analyticsEvents.visitorId}
            having count(*) = 1
          ) single_page
        )`,
      })
      .from(analyticsEvents)
      .where(where)
    const visitors = row?.visitors ?? 0
    return {
      range,
      visitors,
      pageviews: row?.pageviews ?? 0,
      bounce: visitors > 0 ? Math.round(((row?.bounced ?? 0) / visitors) * 100) / 100 : 0,
    }
  })

  app.get('/projects/:id/analytics/timeseries', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { range } = analyticsRangeSchema.parse(req.query)
    const where = await scoped(req.workspaceId!, id, range)
    const rows = await db
      .select({
        day: sql<string>`to_char(date_trunc('day', ${analyticsEvents.ts}), 'YYYY-MM-DD')`,
        visitors: sql<number>`count(distinct ${analyticsEvents.visitorId})::int`,
        pageviews: sql<number>`count(*)::int`,
      })
      .from(analyticsEvents)
      .where(where)
      .groupBy(sql`1`)
      .orderBy(sql`1`)
    return { range, items: rows }
  })

  const breakdown = (column: 'path' | 'referrer' | 'device' | 'country') =>
    async (req: Parameters<preHandlerHookHandler>[0]) => {
      const { id } = req.params as { id: string }
      const { range } = analyticsRangeSchema.parse(req.query)
      const where = await scoped(req.workspaceId!, id, range)
      const col = analyticsEvents[column]
      const rows = await db
        .select({
          key: sql<string | null>`${col}`,
          pageviews: sql<number>`count(*)::int`,
          visitors: sql<number>`count(distinct ${analyticsEvents.visitorId})::int`,
        })
        .from(analyticsEvents)
        .where(where)
        .groupBy(col)
        .orderBy(desc(sql`count(*)`))
        .limit(20)
      return { range, items: rows.filter((r) => r.key !== null) }
    }

  app.get('/projects/:id/analytics/pages', { preHandler: read }, breakdown('path'))
  app.get('/projects/:id/analytics/referrers', { preHandler: read }, breakdown('referrer'))
  app.get('/projects/:id/analytics/devices', { preHandler: read }, breakdown('device'))
  app.get('/projects/:id/analytics/geo', { preHandler: read }, breakdown('country'))
}
