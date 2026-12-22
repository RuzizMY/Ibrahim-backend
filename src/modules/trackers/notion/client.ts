import { AppError } from '../../../lib/errors.js'
import { guardedFetch } from '../../../lib/ssrf.js'
import { oauthAccessToken } from '../../connect/oauth.js'
import { TrackerError, type TrackerConn } from '../provider.js'

/**
 * NOTION.md §2 — one HTTP client, pinned to the data-source API.
 *
 * `2025-09-03` split a database into data sources: rows live in a data source, so
 * that is the id we store and the version we send on every request. The host is a
 * constant — a caller names a data source or a page, never a URL — and the request
 * still goes through `guardedFetch`, because there is no tracker-shaped way around
 * the egress guard.
 */

export const NOTION_API = 'https://api.notion.com/v1'
export const NOTION_VERSION = '2025-09-03'

const TIMEOUT_MS = 15_000
/** a 429 is retried only when Notion asks for a wait a request can afford */
const MAX_RETRY_AFTER_S = 5
const MAX_RETRIES = 2

export interface NotionRequest {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** path under /v1 (`/pages/<id>`) */
  path: string
  query?: Record<string, string | number | undefined>
  body?: unknown
  /** treat 404 as `null` instead of an error */
  allow404?: boolean
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * docs/CONNECT_APPS.md §4.4 — a connector made by "Connect with Notion" holds its
 * token as `token` + `oauth` (refreshed there if Notion gave it an expiry); one made
 * by the form holds `integrationToken`. Resolved before any fetch, so a refused
 * refresh surfaces as itself rather than as "could not reach".
 */
async function notionToken(c: TrackerConn): Promise<string> {
  if (c.secrets.oauth && c.connectorId) {
    return oauthAccessToken({ workspaceId: c.workspaceId, ownerType: 'data_source', ownerId: c.connectorId })
  }
  const token = c.secrets.integrationToken
  if (!token) throw new TrackerError('notion_credentials', 'This Notion connector has no integration token')
  return token
}

export async function notionRequest<T>(c: TrackerConn, req: NotionRequest): Promise<T> {
  const token = await notionToken(c)
  const url = new URL(`${NOTION_API}${req.path}`)
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v))

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await guardedFetch(c.workspaceId, url, {
        method: req.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'notion-version': NOTION_VERSION,
          accept: 'application/json',
          ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        timeoutMs: TIMEOUT_MS,
      })
    } catch (err) {
      if (err instanceof TrackerError) throw err
      if (err instanceof AppError && err.code === 'ssrf_blocked') throw new TrackerError('egress_blocked', err.message, 403)
      const msg = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)
      throw new TrackerError('notion_unreachable', `Could not reach Notion: ${msg}`, 502)
    }

    const text = await res.text()
    let body: { code?: string; message?: string } | null = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (res.ok) {
      if (body === null) throw new TrackerError('notion_not_json', 'Notion answered with something that is not its API', 502)
      return body as T
    }
    if (res.status === 404 && req.allow404) return null as T

    const detail = typeof body?.message === 'string' ? body.message : null
    if (res.status === 429) {
      const after = Number(res.headers.get('retry-after') ?? '1')
      if (attempt < MAX_RETRIES && Number.isFinite(after) && after <= MAX_RETRY_AFTER_S) {
        await sleep(Math.max(after, 0) * 1000)
        continue
      }
      throw new TrackerError('notion_rate_limited', `Notion is rate limiting this integration (retry after ${after}s)`, 429)
    }
    if (res.status === 401) throw new TrackerError('notion_unauthorized', 'Notion rejected the integration token')
    if (res.status === 403) {
      throw new TrackerError(
        'notion_forbidden',
        detail ?? 'The Notion integration is missing a capability for this (check Read / Update / Insert content)',
        403,
      )
    }
    if (res.status === 404) {
      // Notion answers 404 for both "does not exist" and "not shared with you"
      throw new TrackerError(
        'notion_not_found',
        'Notion has no such page or database that this integration can see — share it with the integration (••• → Connections)',
        404,
      )
    }
    if (res.status >= 500) throw new TrackerError('notion_error', `Notion answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`, 502)
    throw new TrackerError('notion_rejected', detail ?? `Notion answered HTTP ${res.status}`)
  }
}
