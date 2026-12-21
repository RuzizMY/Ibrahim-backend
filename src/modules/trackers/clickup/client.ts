import { config } from '../../../config.js'
import { AppError } from '../../../lib/errors.js'
import { guardedFetch } from '../../../lib/ssrf.js'
import { oauthAccessToken } from '../../connect/oauth.js'
import { TrackerError, type TrackerConn } from '../provider.js'

/**
 * CLICKUP.md §1 — one REST dialect (API v2), one constant host.
 *
 * ClickUp is cloud only, so a caller names a list or a task and never a URL. The
 * request still goes through `guardedFetch`: there is no tracker-shaped way around
 * the egress guard. A personal token is sent bare in `Authorization` — no scheme —
 * while a "Connect with ClickUp" token is a Bearer one.
 */

export const CLICKUP_API = config.CLICKUP_API_BASE.replace(/\/+$/, '')

const TIMEOUT_MS = 15_000
/** a 429 is retried only when the reset is close enough for a request to wait for */
const MAX_WAIT_S = 5

export interface ClickUpRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  /** an array value is sent as repeated `key[]=` params, the way ClickUp reads lists */
  query?: Record<string, string | number | boolean | string[] | undefined>
  body?: unknown
  /** treat "no such thing, or not yours to see" as `null` instead of an error */
  allowMissing?: boolean
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * docs/CONNECT_APPS.md §4.5 — a connector made by "Connect with ClickUp" holds
 * `token` + `oauth`; one made by the form holds `apiToken`. Resolved before any
 * fetch, so a credential problem is not reported as "could not reach".
 */
async function authorization(c: TrackerConn): Promise<{ header: string; connected: boolean }> {
  if (c.secrets.oauth && c.connectorId) {
    const token = await oauthAccessToken({ workspaceId: c.workspaceId, ownerType: 'data_source', ownerId: c.connectorId })
    return { header: `Bearer ${token}`, connected: true }
  }
  const token = c.secrets.apiToken
  if (!token) throw new TrackerError('clickup_credentials', 'This ClickUp connector has no API token')
  return { header: token, connected: false }
}

export async function clickupRequest<T>(c: TrackerConn, req: ClickUpRequest): Promise<T> {
  const auth = await authorization(c)
  const url = new URL(`${CLICKUP_API}${req.path}`)
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v === undefined || v === '') continue
    if (Array.isArray(v)) for (const x of v) url.searchParams.append(`${k}[]`, x)
    else url.searchParams.set(k, String(v))
  }

  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await guardedFetch(c.workspaceId, url, {
        method: req.method ?? 'GET',
        headers: {
          authorization: auth.header,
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
      throw new TrackerError('clickup_unreachable', `Could not reach ClickUp: ${msg}`, 502)
    }

    const text = await res.text()
    let body: { err?: string; ECODE?: string } | null = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (res.ok) {
      if (body === null) throw new TrackerError('clickup_not_json', 'ClickUp answered with something that is not its API', 502)
      return body as T
    }

    const detail = typeof body?.err === 'string' ? body.err : null
    if (res.status === 429) {
      // X-RateLimit-Reset is the unix second the per-token window reopens
      const reset = Number(res.headers.get('x-ratelimit-reset') ?? '0')
      const wait = reset > 0 ? Math.max(0, reset - Math.floor(Date.now() / 1000)) : 1
      if (attempt === 0 && wait <= MAX_WAIT_S) {
        await sleep(wait * 1000)
        continue
      }
      throw new TrackerError('clickup_rate_limited', `ClickUp is rate limiting this token (window reopens in ${wait}s)`, 429)
    }
    // ClickUp answers 401 both for a bad token and for an object in a workspace the
    // token is not a member of ("Team not authorized") — only the first is a credential problem
    const notYours = res.status === 404 || (res.status === 401 && /not authorized|access/i.test(detail ?? ''))
    if (notYours) {
      if (req.allowMissing) return null as T
      throw new TrackerError('clickup_not_found', detail ?? 'ClickUp has nothing there that this token can see', 404)
    }
    if (res.status === 401) {
      const what = auth.connected ? 'ClickUp no longer accepts this sign-in. Connect with ClickUp again' : 'ClickUp rejected the API token'
      throw new TrackerError('clickup_unauthorized', `${what}${detail ? ` (${detail})` : ''}`)
    }
    if (res.status === 403) throw new TrackerError('clickup_forbidden', detail ?? 'The ClickUp account is not allowed to do this', 403)
    if (res.status >= 500) throw new TrackerError('clickup_error', `ClickUp answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`, 502)
    throw new TrackerError('clickup_rejected', detail ?? `ClickUp answered HTTP ${res.status}`)
  }
}
