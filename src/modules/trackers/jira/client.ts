import { config as appConfig } from '../../../config.js'
import { AppError } from '../../../lib/errors.js'
import { guardedFetch } from '../../../lib/ssrf.js'
import { oauthAccessToken } from '../../connect/oauth.js'
import { TrackerError, type TrackerConn } from '../provider.js'

/**
 * JIRA.md §2 — one HTTP client, two dialects.
 *
 * Cloud speaks REST v3 with basic auth (email + API token); Data Center speaks v2
 * with a bearer personal access token. Everything else a caller needs to know
 * about the difference is `dialect.cloud` — which body format and which search
 * route — and lives in provider.ts.
 *
 * Every request goes through `guardedFetch`: a Data Center site is usually on a
 * private address, and reaching it is an explicit Server Egress entry, never a
 * tracker-shaped bypass of the guard.
 */

const TIMEOUT_MS = 15_000

export interface JiraDialect {
  cloud: boolean
  /** `${siteUrl}/rest/api/3` or `/2` */
  api: string
  siteUrl: string
}

export function dialectOf(c: TrackerConn): JiraDialect {
  const cloud = (c.config.deployment ?? 'cloud') === 'cloud'
  const siteUrl = (c.config.siteUrl ?? '').replace(/\/+$/, '')
  if (!siteUrl) throw new TrackerError('jira_config', 'This Jira connector has no site URL')
  // docs/CONNECT_APPS.md §4.3 — an OAuth connector is called through Atlassian's gateway by cloud id
  if (cloud && c.config.cloudId) {
    const gateway = appConfig.ATLASSIAN_API_BASE.replace(/\/+$/, '')
    return { cloud, siteUrl, api: `${gateway}/ex/jira/${encodeURIComponent(c.config.cloudId)}/rest/api/3` }
  }
  return { cloud, siteUrl, api: `${siteUrl}/rest/api/${cloud ? 3 : 2}` }
}

async function authHeader(c: TrackerConn, d: JiraDialect): Promise<string> {
  if (d.cloud && c.config.cloudId) {
    if (!c.connectorId) throw new TrackerError('jira_credentials', 'Save the Jira connector before testing a connected site')
    // refreshed here when it has minutes left; a refused refresh is `oauth_reconnect_required`
    const token = await oauthAccessToken({ workspaceId: c.workspaceId, ownerType: 'data_source', ownerId: c.connectorId })
    return `Bearer ${token}`
  }
  if (d.cloud) {
    const email = c.config.email
    const token = c.secrets.apiToken
    if (!email || !token) {
      throw new TrackerError('jira_credentials', 'Jira Cloud needs the account email and an API token')
    }
    return `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`
  }
  const pat = c.secrets.personalAccessToken
  if (!pat) throw new TrackerError('jira_credentials', 'Jira Data Center needs a personal access token')
  return `Bearer ${pat}`
}

/** Jira's error envelope: `{ errorMessages: string[], errors: { field: message } }`. */
function jiraErrorText(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const b = body as { errorMessages?: unknown; errors?: unknown; message?: unknown }
  const parts: string[] = []
  if (Array.isArray(b.errorMessages)) parts.push(...b.errorMessages.map(String))
  if (b.errors && typeof b.errors === 'object') {
    for (const [field, msg] of Object.entries(b.errors as Record<string, unknown>)) parts.push(`${field}: ${String(msg)}`)
  }
  if (!parts.length && typeof b.message === 'string') parts.push(b.message)
  return parts.length ? parts.join('; ') : null
}

export interface JiraRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** path under the REST root (`/issue/OPS-1`), or an absolute site path (`/rest/...`) when `raw` */
  path: string
  query?: Record<string, string | number | undefined>
  body?: unknown
  /** treat 404 as `null` instead of an error */
  allow404?: boolean
}

export async function jiraRequest<T>(c: TrackerConn, req: JiraRequest): Promise<T> {
  const d = dialectOf(c)
  const url = new URL(`${d.api}${req.path}`)
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v))

  // outside the try: a refused refresh must surface as itself, not as "could not reach"
  const authorization = await authHeader(c, d)
  let res: Response
  try {
    res = await guardedFetch(c.workspaceId, url, {
      method: req.method ?? 'GET',
      headers: {
        authorization,
        accept: 'application/json',
        ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
        // Data Center's XSRF check refuses API writes that do not opt out of it
        'x-atlassian-token': 'no-check',
      },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      timeoutMs: TIMEOUT_MS,
    })
  } catch (err) {
    if (err instanceof TrackerError) throw err
    if (err instanceof AppError && err.code === 'ssrf_blocked') {
      throw new TrackerError(
        'egress_blocked',
        `${err.message}. A Jira site on a private network needs an entry in Settings → Server Egress.`,
        403,
      )
    }
    const msg = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)
    throw new TrackerError('jira_unreachable', `Could not reach ${d.siteUrl}: ${msg}`, 502)
  }

  if (res.status === 204) return undefined as T
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  if (res.ok) {
    if (body === null && text) {
      // HTML from a proxy or an SSO login page answering instead of Jira
      throw new TrackerError('jira_not_json', `${d.siteUrl} answered with something that is not the Jira API`, 502)
    }
    return body as T
  }
  if (res.status === 404 && req.allow404) return null as T
  const detail = jiraErrorText(body)
  if (res.status === 401) throw new TrackerError('jira_unauthorized', 'Jira rejected the credentials')
  if (res.status === 403) throw new TrackerError('jira_forbidden', detail ?? 'The Jira account is not allowed to do this', 403)
  if (res.status === 404) throw new TrackerError('jira_not_found', detail ?? 'Not found in Jira', 404)
  if (res.status === 429) {
    const after = res.headers.get('retry-after')
    throw new TrackerError('jira_rate_limited', `Jira is rate limiting this account${after ? ` (retry after ${after}s)` : ''}`, 429)
  }
  if (res.status >= 500) throw new TrackerError('jira_error', `Jira answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`, 502)
  throw new TrackerError('jira_rejected', detail ?? `Jira answered HTTP ${res.status}`)
}
