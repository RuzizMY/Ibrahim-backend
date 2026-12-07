import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { createHash } from 'node:crypto'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { apiTokens } from '../../db/schema/auth.js'
import {
  supportCaseEvidence,
  supportCases,
  supportCustomers,
} from '../../db/schema/support.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { getObjectStream, putObject, s3Configured, signedGetUrl } from '../../lib/storage.js'
import { hashToken as hashApiToken, TOKEN_PREFIX } from '../../plugins/auth.js'
import { browserReportSchema, createEvidenceSchema, type BrowserReport } from './schemas.js'
import {
  defaultSlaPolicy,
  loadCase,
  nextCaseNumber,
  recordCaseEvent,
  slaDueTimes,
  userName,
} from './service.js'
import { redactDeep, redactString } from './redact.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'
import { loadWidget, widgetUserVerified } from './widgets.js'
import { linkRumSession } from './rum-link.js'

/**
 * PLAN_10 Phase 2 — evidence store + the browser-SDK ingest door.
 *
 * The diagnostics endpoint authenticates with a workspace API token carrying
 * `ingest:support` (same model as telemetry's `ingest:telemetry`): the tenant is
 * resolved from the credential, never from the payload. CORS for this one path
 * is opened to any origin by the delegate in app.ts — the credential is a
 * Bearer header, not a cookie, so a wildcard origin grants nothing by itself.
 */

export const INGEST_SUPPORT_SCOPE = 'ingest:support'

export async function authSupportIngest(req: FastifyRequest): Promise<{ workspaceId: string }> {
  const bearer = req.headers.authorization
  const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length) : null
  if (!token || !token.startsWith(TOKEN_PREFIX)) throw errors.unauthorized('Ingest credential required')
  const [row] = await db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.tokenHash, hashApiToken(token)), isNull(apiTokens.revokedAt)))
    .limit(1)
  if (!row) throw errors.unauthorized('Invalid token')
  if (row.expiresAt && new Date(row.expiresAt) < new Date()) throw errors.unauthorized('Token expired')
  const scopes = (row.scopes as string[]) ?? []
  if (!scopes.includes(INGEST_SUPPORT_SCOPE)) {
    throw errors.forbidden(`Token missing scope ${INGEST_SUPPORT_SCOPE}`)
  }
  return { workspaceId: row.workspaceId }
}

/**
 * Route options every SDK door shares. Phase 8: the size cap is enforced before
 * the body is parsed, and the rate limit is keyed on the ingest token rather
 * than the IP — a page behind a CDN presents one address for every visitor, so
 * an IP bucket would either throttle a whole tenant or nobody.
 */
export const ingestRouteOptions = () => ({
  bodyLimit: config.SUPPORT_DIAGNOSTIC_MAX_BYTES,
  config: {
    rateLimit: {
      max: config.SUPPORT_DIAGNOSTIC_RATE_LIMIT,
      timeWindow: '1 minute',
      keyGenerator: (req: { headers: Record<string, unknown>; ip: string }) => {
        const bearer = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
        return bearer ? `supdiag:${createHash('sha256').update(bearer).digest('hex').slice(0, 32)}` : `supdiag:${req.ip}`
      },
    },
  },
})

/** data URL → { buffer, contentType, ext } — refuses anything that is not an image. */
function parseScreenshot(dataUrl: string): { buffer: Buffer; contentType: string; ext: string } | null {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!match) return null
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]!
  return { buffer: Buffer.from(match[2]!, 'base64'), contentType: `image/${match[1]}`, ext }
}

function caseTitleFrom(report: BrowserReport): string {
  const description = report.description.trim()
  if (description) return description.length > 140 ? `${description.slice(0, 137)}…` : description
  const url = typeof report.page.url === 'string' ? report.page.url : ''
  return url ? `Problem report on ${redactString(url).slice(0, 120)}` : 'Browser problem report'
}

export async function matchOrCreateCustomer(
  workspaceId: string,
  user: BrowserReport['user'],
): Promise<string | null> {
  const email = user.email?.trim().toLowerCase()
  if (!email) return null
  const [existing] = await db
    .select({ id: supportCustomers.id })
    .from(supportCustomers)
    .where(and(eq(supportCustomers.workspaceId, workspaceId), eq(supportCustomers.email, email)))
    .limit(1)
  if (existing) return existing.id
  const [created] = await db
    .insert(supportCustomers)
    .values({
      workspaceId,
      name: user.name?.trim() || email,
      email,
      externalId: user.id ?? null,
    })
    .returning({ id: supportCustomers.id })
  return created?.id ?? null
}

/**
 * PLAN_10 Phase 8 §41.10 — keep large evidence out of the transactional row.
 *
 * Above the inline ceiling the whole redacted document goes to object storage and
 * the row keeps a *bounded excerpt*: the page/browser context plus the first few
 * errors and failing requests, which is what the case list, the AI context and
 * the collapsed viewer actually read. The full document stays one fetch away.
 */
async function spillPayload(
  workspaceId: string,
  caseId: string,
  payload: Record<string, unknown>,
): Promise<{ payload: Record<string, unknown>; payloadKey: string | null }> {
  const serialized = JSON.stringify(payload)
  if (Buffer.byteLength(serialized, 'utf8') <= config.SUPPORT_EVIDENCE_INLINE_MAX_BYTES) {
    return { payload, payloadKey: null }
  }
  if (!s3Configured()) {
    // no object store: truncate rather than write a multi-megabyte jsonb, and say so
    return {
      payload: { ...excerpt(payload), payloadTruncated: 'object storage not configured' },
      payloadKey: null,
    }
  }
  const key = `support/evidence/${workspaceId}/${caseId}/${Date.now()}-payload.json`
  await putObject(key, Buffer.from(serialized, 'utf8'), 'application/json')
  return { payload: excerpt(payload), payloadKey: key }
}

/** The bounded view kept in the row when the full document was spilled. */
function excerpt(payload: Record<string, unknown>): Record<string, unknown> {
  const p = payload as {
    description?: unknown
    page?: unknown
    browser?: unknown
    console?: unknown[]
    errors?: unknown[]
    network?: unknown[]
    metadata?: unknown
  }
  const failing = (p.network ?? []).filter((r) => {
    const entry = r as { status?: unknown; error?: unknown }
    return Number(entry.status) >= 400 || Boolean(entry.error)
  })
  return {
    description: p.description,
    page: p.page,
    browser: p.browser,
    // embedder-supplied context (build sha, tenant, plan). Small, and it is what
    // makes an excerpt actionable — dropping it here hid it on every large report
    metadata: p.metadata,
    console: (p.console ?? []).slice(-20),
    errors: (p.errors ?? []).slice(0, 10),
    network: failing.slice(0, 20),
    counts: {
      console: (p.console ?? []).length,
      errors: (p.errors ?? []).length,
      network: (p.network ?? []).length,
    },
  }
}

const serializeEvidence = (row: typeof supportCaseEvidence.$inferSelect) => ({
  id: row.id,
  caseId: row.caseId,
  kind: row.kind,
  source: row.source,
  summary: row.summary,
  payload: row.payload,
  reporter: row.reporter,
  hasScreenshot: !!row.screenshotKey || !!(row.payload as { screenshotInline?: string }).screenshotInline,
  /** Phase 8 — the row holds an excerpt; the full document is one fetch away */
  spilled: !!row.payloadKey,
  createdAt: row.createdAt,
})

export async function supportEvidenceRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]

  /**
   * Browser SDK ingest. Redacts, matches/creates the customer, opens a case (or
   * appends to one the SDK was told about), stores the screenshot outside
   * Postgres, and records the timeline.
   */
  app.post(
    '/support/diagnostics/browser',
    ingestRouteOptions(),
    async (req, reply) => {
    const { workspaceId } = await authSupportIngest(req)
    const report = browserReportSchema.parse(req.body)

    // defense in depth: the SDK redacts before sending, the server re-redacts
    const clean = {
      description: redactString(report.description),
      page: redactDeep(report.page) as Record<string, unknown>,
      browser: redactDeep(report.browser) as Record<string, unknown>,
      console: redactDeep(report.console) as unknown[],
      errors: redactDeep(report.errors) as unknown[],
      network: redactDeep(report.network) as unknown[],
      metadata: redactDeep(report.metadata) as Record<string, unknown>,
    }

    const customerId = await matchOrCreateCustomer(workspaceId, report.user)

    // A widget report names its widget. The reporter id is stamped only when the
    // widget's secret verified it — and a signature that does not verify costs
    // the report nothing: it is still filed, it just is not on anybody's list.
    let widgetId: string | null = null
    let widgetApplicationId: string | null = null
    let reporterExternalId: string | null = null
    if (report.widgetId) {
      const widget = await loadWidget(workspaceId, report.widgetId).catch(() => null)
      if (widget?.enabled) {
        widgetId = widget.id
        widgetApplicationId = widget.applicationId
        if (await widgetUserVerified(widget, report.user.id, report.userHash)) reporterExternalId = report.user.id!
      }
    }

    // append to the case the SDK named, if it exists in this workspace — else open one
    let caseRow: typeof supportCases.$inferSelect | null = null
    if (report.caseId) {
      const [existing] = await db
        .select()
        .from(supportCases)
        .where(and(eq(supportCases.id, report.caseId), eq(supportCases.workspaceId, workspaceId)))
        .limit(1)
      caseRow = existing ?? null
    }
    let created = false
    if (!caseRow) {
      const policy = await defaultSlaPolicy(workspaceId)
      const dues = slaDueTimes(policy, 'P3', new Date().toISOString())
      const number = await nextCaseNumber(workspaceId)
      const [row] = await db
        .insert(supportCases)
        .values({
          workspaceId,
          number,
          title: caseTitleFrom(report),
          description: clean.description,
          type: 'bug',
          status: 'new',
          priority: 'P3',
          severity: 'medium',
          channel: 'browser_sdk',
          customerId,
          reporterExternalId,
          applicationId: widgetApplicationId ?? report.applicationId ?? null,
          ...(widgetId ? { metadata: { widget: { widgetId } } } : {}),
          slaPolicyId: policy?.id ?? null,
          ...dues,
        })
        .returning()
      if (!row) throw errors.internal('case insert failed')
      caseRow = row
      created = true
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'case.created',
        actorName: report.user.name ?? report.user.email ?? 'end user',
        message: 'Case created from a browser problem report',
        data: { channel: 'browser_sdk' },
      })
    }

    // screenshot bytes → object storage; small dev fallback stays inline
    let screenshotKey: string | null = null
    const payload: Record<string, unknown> = { ...clean }
    if (report.screenshot) {
      const parsed = parseScreenshot(report.screenshot)
      if (parsed) {
        if (s3Configured()) {
          screenshotKey = `support/evidence/${workspaceId}/${caseRow.id}/${Date.now()}.${parsed.ext}`
          await putObject(screenshotKey, parsed.buffer, parsed.contentType)
        } else if (report.screenshot.length <= 700_000) {
          payload.screenshotInline = report.screenshot
        } else {
          payload.screenshotDropped = 'object storage not configured and image too large'
        }
      }
    }

    const stored = await spillPayload(workspaceId, caseRow.id, payload)
    const [evidence] = await db
      .insert(supportCaseEvidence)
      .values({
        workspaceId,
        caseId: caseRow.id,
        kind: 'browser_report',
        source: 'browser_sdk',
        summary: clean.description.slice(0, 200) || 'Browser diagnostic report',
        payload: stored.payload,
        payloadKey: stored.payloadKey,
        reporter: report.user,
        screenshotKey,
      })
      .returning()
    if (!evidence) throw errors.internal('evidence insert failed')

    await recordCaseEvent({
      workspaceId,
      caseId: caseRow.id,
      type: 'evidence.added',
      actorName: report.user.name ?? report.user.email ?? 'end user',
      message: `Browser diagnostics captured (${clean.errors.length} errors, ${clean.network.length} requests)`,
      data: { evidenceId: evidence.id },
    })

    // docs/ANALYTICS.md R3 — the real-user session the report came from; never costs the report
    if (report.rumSessionId) {
      await linkRumSession({
        workspaceId,
        caseId: caseRow.id,
        caseApplicationId: caseRow.applicationId ?? null,
        sessionId: report.rumSessionId,
        actorName: report.user.name ?? report.user.email ?? 'end user',
      }).catch((err) => req.log.warn({ err }, 'support: rum session link failed'))
    }

    // Phase 5 — fan out to subscribed workflows; a fresh case fires case.created too
    if (created) {
      await fireSupportWorkflows(
        app.redis,
        workspaceId,
        caseEventPayload('case.created', caseRow, { evidenceId: evidence.id }),
      )
    }
    await fireSupportWorkflows(
      app.redis,
      workspaceId,
      caseEventPayload('diagnostic.received', caseRow, {
        evidenceId: evidence.id,
        errorCount: clean.errors.length,
        requestCount: clean.network.length,
      }),
    )

    return reply.status(201).send({
      caseId: caseRow.id,
      caseKey: `SUP-${caseRow.number}`,
      evidenceId: evidence.id,
      created,
    })
    },
  )

  app.get('/support/cases/:id/evidence', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(supportCaseEvidence)
      .where(and(eq(supportCaseEvidence.caseId, id), eq(supportCaseEvidence.workspaceId, req.workspaceId!)))
      .orderBy(asc(supportCaseEvidence.createdAt))
      .limit(200)
    return { items: rows.map(serializeEvidence) }
  })

  app.post('/support/cases/:id/evidence', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = createEvidenceSchema.parse(req.body)
    const stored = await spillPayload(
      req.workspaceId!,
      id,
      redactDeep(body.payload) as Record<string, unknown>,
    )
    const [row] = await db
      .insert(supportCaseEvidence)
      .values({
        workspaceId: req.workspaceId!,
        caseId: id,
        kind: body.kind,
        source: 'api',
        summary: body.summary,
        payload: stored.payload,
        payloadKey: stored.payloadKey,
      })
      .returning()
    if (!row) throw errors.internal('evidence insert failed')
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: id,
      type: 'evidence.added',
      actorId: req.auth!.userId,
      actorName: await userName(req.auth!.userId),
      message: body.summary || 'Evidence attached',
      data: { evidenceId: row.id },
    })
    return reply.status(201).send(serializeEvidence(row))
  })

  /**
   * The full evidence document when it was spilled to object storage. Read
   * through the API rather than handed out as a signed URL: unlike a screenshot,
   * this is a JSON body the viewer renders inline, and keeping it behind the
   * workspace's own auth means the bytes never become reachable by a URL that
   * outlives the session.
   */
  app.get('/support/evidence/:id/payload', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(supportCaseEvidence)
      .where(and(eq(supportCaseEvidence.id, id), eq(supportCaseEvidence.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('evidence', id)
    if (!row.payloadKey) return { spilled: false, payload: row.payload }

    const stream = await getObjectStream(row.payloadKey)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    try {
      return { spilled: true, payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    } catch {
      throw errors.internal('stored evidence payload could not be read')
    }
  })

  /** Screenshot access — a short-lived signed URL, or the inline dev fallback. */
  app.get('/support/evidence/:id/screenshot', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(supportCaseEvidence)
      .where(and(eq(supportCaseEvidence.id, id), eq(supportCaseEvidence.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('evidence', id)
    if (row.screenshotKey) {
      const url = await signedGetUrl(row.screenshotKey, { expiresIn: 5 * 60 })
      return { url }
    }
    const inline = (row.payload as { screenshotInline?: string }).screenshotInline
    if (inline) return { url: inline }
    throw errors.notFound('screenshot', id)
  })
}
