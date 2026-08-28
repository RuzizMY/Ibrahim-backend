import { guardedFetch } from '../../lib/ssrf.js'

/**
 * PLAN_11 §19 — post-deployment testing.
 *
 * This is NOT the unit-test step. It runs on the host, after a deploy, against
 * the environment that deploy produced: wait for the health endpoint, then
 * replay a short list of requests and assert on status and body. Smoke tests
 * and API tests are the same mechanism with different lists.
 *
 * Every request goes through `guardedFetch`, so a pipeline definition cannot be
 * used to probe the platform's own network or a cloud metadata endpoint — the
 * same egress guard the query proxy and the model drivers use, allowlistable
 * per workspace for a genuinely internal staging host (§22.4).
 */

export interface HttpCheck {
  name: string
  method: string
  path: string
  headers: Record<string, string>
  body: string | undefined
  expectStatus: number[]
  expectBodyContains: string | null
  /** per-request cap; the step's overall budget still applies */
  timeoutMs: number
}

export interface HttpTestConfig {
  baseUrl: string
  waitFor: { path: string; timeoutSeconds: number; intervalSeconds: number } | null
  checks: HttpCheck[]
  /** retries per check before it counts as failed */
  retries: number
  retryDelayMs: number
}

const MAX_CHECKS = 50
const MAX_BODY_LOG = 500
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000

const asString = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const asNumber = (v: unknown, fallback: number): number => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''))
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseStatuses(raw: unknown): number[] {
  const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
  const parsed = values.map((v) => Math.trunc(asNumber(v, 0))).filter((n) => n >= 100 && n <= 599)
  return parsed.length > 0 ? parsed : [200]
}

function parseHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
      .map(([k, v]) => [k, String(v)]),
  )
}

function parseBody(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

/** Throws a readable message when the step is misconfigured — never silently no-ops. */
export function parseHttpTestConfig(raw: Record<string, unknown> | undefined): HttpTestConfig {
  const w = raw ?? {}
  const baseUrl = asString(w.baseUrl ?? w.url).trim()
  if (!baseUrl) throw new Error('http-test: `with.baseUrl` is required (the deployed environment to test)')
  if (!URL.canParse(baseUrl)) {
    throw new Error(`http-test: \`with.baseUrl\` is not a valid URL: ${baseUrl}`)
  }

  const waitRaw = w.waitFor ?? w.waitForHealthy
  const waitFor =
    waitRaw === undefined || waitRaw === false
      ? null
      : {
          path: asString(typeof waitRaw === 'object' && waitRaw ? (waitRaw as Record<string, unknown>).path : '', '/health') || '/health',
          timeoutSeconds: Math.min(
            900,
            asNumber(typeof waitRaw === 'object' && waitRaw ? (waitRaw as Record<string, unknown>).timeoutSeconds : undefined, 120),
          ),
          intervalSeconds: Math.max(
            1,
            asNumber(typeof waitRaw === 'object' && waitRaw ? (waitRaw as Record<string, unknown>).intervalSeconds : undefined, 5),
          ),
        }

  const rawChecks = Array.isArray(w.requests) ? w.requests : Array.isArray(w.checks) ? w.checks : []
  const checks: HttpCheck[] = rawChecks.slice(0, MAX_CHECKS).map((entry, index) => {
    const c = (typeof entry === 'string' ? { path: entry } : (entry ?? {})) as Record<string, unknown>
    const path = asString(c.path ?? c.url, '/')
    return {
      name: asString(c.name) || `${asString(c.method, 'GET').toUpperCase()} ${path}` || `check ${index + 1}`,
      method: asString(c.method, 'GET').toUpperCase(),
      path,
      headers: parseHeaders(c.headers),
      body: parseBody(c.body),
      expectStatus: parseStatuses(c.expectStatus ?? c.status),
      expectBodyContains: typeof c.expectBodyContains === 'string' ? c.expectBodyContains : null,
      timeoutMs: Math.min(MAX_TIMEOUT_MS, Math.round(asNumber(c.timeoutSeconds, DEFAULT_TIMEOUT_MS / 1000) * 1000)),
    }
  })

  if (checks.length === 0 && !waitFor) {
    throw new Error('http-test: nothing to do — give it `with.requests` or `with.waitFor`')
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    waitFor,
    checks,
    retries: Math.min(10, Math.trunc(asNumber(w.retries, 0))),
    retryDelayMs: Math.round(asNumber(w.retryDelaySeconds, 3) * 1000),
  }
}

export interface HttpCheckResult {
  name: string
  ok: boolean
  status: number | null
  durationMs: number
  detail: string
}

export interface HttpTestResult {
  ok: boolean
  results: HttpCheckResult[]
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const resolveUrl = (baseUrl: string, path: string): URL =>
  /^https?:\/\//i.test(path) ? new URL(path) : new URL(path.startsWith('/') ? path : `/${path}`, `${baseUrl}/`)

/** One attempt. Network errors are results, not exceptions — the caller retries. */
async function attempt(workspaceId: string, baseUrl: string, check: HttpCheck): Promise<HttpCheckResult> {
  const started = Date.now()
  try {
    const url = resolveUrl(baseUrl, check.path)
    const res = await guardedFetch(workspaceId, url, {
      method: check.method,
      headers: {
        accept: '*/*',
        'user-agent': 'ibrahim-ci/http-test',
        ...(check.body !== undefined && !Object.keys(check.headers).some((h) => h.toLowerCase() === 'content-type')
          ? { 'content-type': 'application/json' }
          : {}),
        ...check.headers,
      },
      body: check.body,
      timeoutMs: check.timeoutMs,
    })
    const durationMs = Date.now() - started
    // always drained: the body is either the assertion subject or the error snippet
    const text = await res.text().catch(() => '')
    if (!check.expectStatus.includes(res.status)) {
      const snippet = text.slice(0, MAX_BODY_LOG).replace(/\s+/g, ' ').trim()
      return {
        name: check.name,
        ok: false,
        status: res.status,
        durationMs,
        detail: `expected status ${check.expectStatus.join('|')}, got ${res.status}${snippet ? ` — ${snippet}` : ''}`,
      }
    }
    if (check.expectBodyContains && !text.includes(check.expectBodyContains)) {
      return {
        name: check.name,
        ok: false,
        status: res.status,
        durationMs,
        detail: `body does not contain ${JSON.stringify(check.expectBodyContains)}`,
      }
    }
    return { name: check.name, ok: true, status: res.status, durationMs, detail: `${res.status} in ${durationMs}ms` }
  } catch (err) {
    return {
      name: check.name,
      ok: false,
      status: null,
      durationMs: Date.now() - started,
      detail: (err as Error).message,
    }
  }
}

/**
 * Poll the health path until it answers 2xx. Returns the reason it gave up, or
 * null when the environment came up.
 */
export async function waitForHealthy(
  workspaceId: string,
  cfg: HttpTestConfig,
  onLog: (line: string) => void,
): Promise<string | null> {
  if (!cfg.waitFor) return null
  const { path, timeoutSeconds, intervalSeconds } = cfg.waitFor
  const deadline = Date.now() + timeoutSeconds * 1000
  onLog(`waiting for ${cfg.baseUrl}${path} to become healthy (up to ${timeoutSeconds}s)`)
  let last = 'no attempt completed'
  let attempts = 0
  while (Date.now() < deadline) {
    attempts++
    const probe = await attempt(workspaceId, cfg.baseUrl, {
      name: 'health',
      method: 'GET',
      path,
      headers: {},
      body: undefined,
      expectStatus: [200, 201, 202, 204],
      expectBodyContains: null,
      timeoutMs: Math.min(DEFAULT_TIMEOUT_MS, intervalSeconds * 1000 + 5000),
    })
    if (probe.ok) {
      onLog(`healthy after ${attempts} attempt${attempts === 1 ? '' : 's'} (${probe.detail})`)
      return null
    }
    last = probe.detail
    await delay(intervalSeconds * 1000)
  }
  return `not healthy within ${timeoutSeconds}s — last: ${last}`
}

/** Run every check, retrying each up to `retries` times. Logs one line per check. */
export async function runHttpChecks(
  workspaceId: string,
  cfg: HttpTestConfig,
  onLog: (stream: 'stdout' | 'stderr', line: string) => void,
): Promise<HttpTestResult> {
  const results: HttpCheckResult[] = []
  for (const check of cfg.checks) {
    let result = await attempt(workspaceId, cfg.baseUrl, check)
    for (let retry = 0; !result.ok && retry < cfg.retries; retry++) {
      onLog('stderr', `↻ ${check.name}: ${result.detail} — retry ${retry + 1}/${cfg.retries}`)
      await delay(cfg.retryDelayMs)
      result = await attempt(workspaceId, cfg.baseUrl, check)
    }
    results.push(result)
    onLog(result.ok ? 'stdout' : 'stderr', `${result.ok ? '✓' : '✗'} ${check.name} — ${result.detail}`)
  }
  return { ok: results.every((r) => r.ok), results }
}
