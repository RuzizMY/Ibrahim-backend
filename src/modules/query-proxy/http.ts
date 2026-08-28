import { errors } from '../../lib/errors.js'
import { guardedFetch, ssrfBlocked } from '../../lib/ssrf.js'
import type { Config, Secrets } from '../data-sources/drivers.js'

/**
 * HTTP (bearer) proxy (§6.4, §22.4) — API Request tool + workflow HTTP
 * sources. Injects the stored token server-side; target is pinned to the
 * source's baseUrl origin and every hop passes the SSRF guard.
 */

interface Source {
  id: string
  type: string
  config: Config
}

export interface HttpProxyRequest {
  method?: string
  path?: string
  headers?: Record<string, string>
  query?: Record<string, string>
  body?: unknown
}

export interface HttpProxyResponse {
  status: number
  statusText: string
  headers: Record<string, string>
  body: unknown
  elapsedMs: number
  sizeBytes: number
  truncated: boolean
}

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const BODY_CAP_BYTES = 2_000_000
// hop-by-hop / connection-managed headers the client may not set
const STRIPPED_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'expect'])

export async function requestHttp(
  workspaceId: string,
  source: Source,
  secrets: Secrets,
  req: HttpProxyRequest,
): Promise<HttpProxyResponse> {
  if (source.type !== 'bearer') throw errors.badRequest('wrong_source_type', 'Endpoint requires a bearer source')
  const method = (req.method ?? 'GET').toUpperCase()
  if (!ALLOWED_METHODS.has(method)) throw errors.badRequest('invalid_method', `Method ${method} is not allowed`)

  if (!source.config.baseUrl) throw errors.badRequest('missing_base_url', 'Source has no baseUrl configured')
  const base = new URL(source.config.baseUrl)
  const target = new URL(req.path ?? '/', base)
  for (const [key, value] of Object.entries(req.query ?? {})) target.searchParams.append(key, value)
  // §6.4: resolved target must match the source's baseUrl origin
  if (target.origin !== base.origin) {
    throw ssrfBlocked(`Target ${target.origin} does not match the source baseUrl origin ${base.origin}`)
  }

  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    if (!STRIPPED_HEADERS.has(key.toLowerCase())) headers[key] = value
  }
  if (secrets.token) {
    const headerName = source.config.headerName || 'Authorization'
    headers[headerName] = `${source.config.prefix || 'Bearer'} ${secrets.token}`.trim()
  }

  let body: string | undefined
  if (req.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof req.body === 'string') {
      body = req.body
    } else {
      body = JSON.stringify(req.body)
      const hasContentType = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')
      if (!hasContentType) headers['Content-Type'] = 'application/json'
    }
  }

  const started = Date.now()
  const res = await guardedFetch(workspaceId, target, { method, headers, body, timeoutMs: 30_000 })
  const { text, sizeBytes, truncated } = await readCapped(res, BODY_CAP_BYTES)
  const elapsedMs = Date.now() - started

  const responseHeaders: Record<string, string> = {}
  res.headers.forEach((value, key) => {
    responseHeaders[key] = value
  })

  let parsed: unknown = text
  if (!truncated && (responseHeaders['content-type'] ?? '').includes('json') && text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch {
      // leave as text — upstream lied about content-type
    }
  }

  return {
    status: res.status,
    statusText: res.statusText,
    headers: responseHeaders,
    body: parsed,
    elapsedMs,
    sizeBytes,
    truncated,
  }
}

async function readCapped(res: Response, cap: number): Promise<{ text: string; sizeBytes: number; truncated: boolean }> {
  if (!res.body) return { text: '', sizeBytes: 0, truncated: false }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > cap) {
      chunks.push(value.subarray(0, value.byteLength - (size - cap)))
      truncated = true
      await reader.cancel().catch(() => {})
      size = cap
      break
    }
    chunks.push(value)
  }
  return { text: Buffer.concat(chunks).toString('utf8'), sizeBytes: size, truncated }
}
