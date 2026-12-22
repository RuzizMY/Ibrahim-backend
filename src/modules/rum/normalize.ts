import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { clamp, errorGroup, scrubProps, scrubSelector, scrubText, scrubUrl } from './scrub.js'
import { rumEventSchema, type RumBatchInput, type RumDocument } from './schemas.js'
import type { UaInfo } from './ua.js'

/**
 * docs/ANALYTICS.md §7.5 steps 2–4 — a parsed batch → stored documents. Pure: the route
 * resolves the key, origin, UA and country and hands them in, so every rule here is unit
 * testable without a request.
 */

export interface RumIngestContext {
  workspaceId: string
  appId: string
  /** lower-cased host of the page's Origin, so a same-site referrer is dropped */
  originHost: string | null
  ua: UaInfo
  country: string | null
  queryAllowList: readonly string[]
  receivedAt: number
}

/**
 * The stored `_id`: namespaced by application, so a client id is only ever compared with
 * ids from the same app — a forged id cannot collide with (and so suppress) another
 * tenant's event.
 */
export const rumDocId = (appId: string, eventId: string): string =>
  createHash('sha256').update(`${appId}:${eventId}`).digest('base64url').slice(0, 32)

function clientTime(ts: number | string): number | null {
  const ms = typeof ts === 'number' ? ts : Date.parse(ts)
  return Number.isFinite(ms) ? ms : null
}

/** An id-shaped value (session, user) the SDK generated or the customer passed to identify(). */
const cleanId = (s: string, max: number): string => clamp(scrubText(s, max), max)

export interface NormalizeResult {
  docs: RumDocument[]
  /** events that did not validate */
  invalid: number
}

export function normalizeBatch(batch: RumBatchInput, ctx: RumIngestContext): NormalizeResult {
  const docs: RumDocument[] = []
  let invalid = 0
  const received = new Date(ctx.receivedAt).toISOString()
  // SDK-generated and random; the schema already limits it to [A-Za-z0-9-]
  const sessionId = batch.session.id
  const env = batch.app?.env ? clamp(batch.app.env, 64) : undefined
  const version = batch.app?.version ? clamp(batch.app.version, 128) : undefined

  for (const raw of batch.events) {
    const parsed = rumEventSchema.safeParse(raw)
    if (!parsed.success) {
      invalid++
      continue
    }
    const e = parsed.data
    const client = clientTime(e.ts)
    const skewed = client === null || Math.abs(client - ctx.receivedAt) > config.RUM_MAX_CLOCK_SKEW_MS

    const doc: RumDocument = {
      _id: rumDocId(ctx.appId, e.id),
      '@timestamp': skewed ? received : new Date(client).toISOString(),
      received_at: received,
      ts_client: client === null ? null : new Date(client).toISOString(),
      ...(skewed ? { clock_skewed: true as const } : {}),
      workspaceId: ctx.workspaceId,
      app: { id: ctx.appId, ...(env ? { env } : {}), ...(version ? { version } : {}) },
      event: { id: e.id, type: e.type, ...(e.name ? { name: scrubText(e.name, 128) } : {}) },
      session: { id: sessionId, replay: batch.session.replay === true },
      device: { type: ctx.ua.device },
      browser: { name: ctx.ua.browser, ...(ctx.ua.browserVersion ? { version: ctx.ua.browserVersion } : {}) },
      os: { name: ctx.ua.os },
      ...(ctx.country ? { geo: { country: ctx.country } } : {}),
    }

    if (e.user?.id) doc.user = { id: cleanId(e.user.id, 128) }

    if (e.page) {
      const page: NonNullable<RumDocument['page']> = {}
      const url = e.page.url ? scrubUrl(e.page.url, ctx.queryAllowList) : null
      if (url) {
        page.path = url.path
        if (url.query) page.query = url.query
      }
      if (e.page.route) page.route = clamp(e.page.route.replace(/[?#].*$/, ''), 256)
      // §7.1: host only, external referrers only
      const ref = e.page.referrer ? scrubUrl(e.page.referrer, []) : null
      if (ref?.host && ref.host !== ctx.originHost) page.referrer = ref.host
      if (Object.keys(page).length) doc.page = page
    }

    if (e.view && (e.type === 'page_view' || e.type === 'view_end' || e.type === 'session_end')) doc.view = { duration_ms: e.view.duration_ms }
    if (e.action && e.type === 'action') doc.action = { target: scrubSelector(e.action.target) }
    if (e.error && e.type === 'error') {
      const message = scrubText(e.error.message, 1024)
      const type = e.error.type ? clamp(e.error.type.replace(/[^\w.$-]/g, ''), 128) : undefined
      doc.error = {
        message,
        group: errorGroup(type, message),
        ...(type ? { type } : {}),
        ...(e.error.stack ? { stack: scrubText(e.error.stack, 8192) } : {}),
        ...(e.error.source ? { source: e.error.source } : {}),
      }
    }
    if (e.vital && e.type === 'vital') doc.vital = { ...e.vital }
    if (e.resource && e.type === 'resource') {
      const url = scrubUrl(e.resource.url, ctx.queryAllowList)
      // never the body (§7.1); a URL that does not parse is not worth a row
      if (!url) {
        invalid++
        continue
      }
      doc.resource = {
        url: clamp(`${url.origin}${url.path}${url.query ? `?${url.query}` : ''}`, 1024),
        duration_ms: e.resource.duration_ms,
        ...(e.resource.method ? { method: e.resource.method.toUpperCase().replace(/[^A-Z]/g, '') } : {}),
        ...(e.resource.status !== undefined ? { status: e.resource.status } : {}),
        ...(e.resource.kind ? { kind: e.resource.kind } : {}),
      }
    }
    if (e.trace) {
      doc.trace = { id: e.trace.id.toLowerCase() }
      if (e.trace.span_id) doc.span = { id: e.trace.span_id.toLowerCase() }
    }
    const props = scrubProps(e.props)
    if (props) doc.props = props

    // an event whose type-specific body is missing carries nothing worth storing
    if (
      (e.type === 'error' && !doc.error) ||
      (e.type === 'vital' && !doc.vital) ||
      (e.type === 'resource' && !doc.resource) ||
      (e.type === 'identify' && !doc.user) ||
      (e.type === 'view_end' && !doc.view)
    ) {
      invalid++
      continue
    }
    docs.push(doc)
  }
  return { docs, invalid }
}
