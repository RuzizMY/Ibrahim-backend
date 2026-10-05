import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { eq } from 'drizzle-orm'
import { db } from '../db/index.js'
import { egressAllowlist } from '../db/schema/query-proxy.js'
import { AppError } from './errors.js'

/**
 * §22.4 SSRF guard — shared by the HTTP proxy, webhook actions and the API
 * builder. Every user-influenced URL is DNS-resolved and checked against
 * private/link-local/loopback ranges before any connection; redirects are
 * followed manually so every hop is re-checked. A workspace-level allowlist
 * (egress_allowlist) can opt specific hosts back in.
 */

export const ssrfBlocked = (message: string): AppError => new AppError('ssrf_blocked', message, 403)

const ipv4ToInt = (ip: string): number => ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0

const inCidr4 = (ip: string, cidr: string): boolean => {
  const [base, bitsRaw] = cidr.split('/')
  const bits = Number(bitsRaw ?? 32)
  if (isIP(base ?? '') !== 4 || bits < 0 || bits > 32) return false
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base!) & mask)
}

export const PRIVATE_V4 = [
  '0.0.0.0/8', // "this network"
  '10.0.0.0/8',
  '100.64.0.0/10', // CGNAT
  '127.0.0.0/8',
  '169.254.0.0/16', // link-local / cloud metadata
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved + broadcast
]

function isPrivateV4(ip: string): boolean {
  return PRIVATE_V4.some((cidr) => inCidr4(ip, cidr))
}

function isPrivateIp(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return isPrivateV4(ip)
  if (family !== 6) return true // unparseable → refuse
  const lower = ip.toLowerCase()
  // IPv4-mapped/compat (::ffff:1.2.3.4) — check the embedded v4
  const v4 = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (v4) return isPrivateV4(v4[1]!)
  if (lower === '::' || lower === '::1') return true
  const head = lower.split(':')[0] ?? ''
  if (/^fc/.test(head) || /^fd/.test(head)) return true // fc00::/7 unique-local
  if (/^fe[89ab]/.test(head)) return true // fe80::/10 link-local
  return false
}

export async function loadAllowlist(workspaceId: string): Promise<string[]> {
  const rows = await db
    .select({ host: egressAllowlist.host })
    .from(egressAllowlist)
    .where(eq(egressAllowlist.workspaceId, workspaceId))
  return rows.map((r) => r.host.toLowerCase())
}

function matchesAllowlist(entries: string[], hostname: string, ips: string[]): boolean {
  const host = hostname.toLowerCase()
  return entries.some((entry) => {
    if (entry === host) return true
    if (entry.includes('/')) return ips.some((ip) => isIP(ip) === 4 && inCidr4(ip, entry))
    return isIP(entry) !== 0 && ips.includes(entry)
  })
}

/**
 * Throws `ssrf_blocked` unless every resolved address of the URL's host is
 * public, or the host is workspace-allowlisted. Returns the resolved IPs.
 */
export async function assertPublicTarget(url: URL, workspaceId: string): Promise<string[]> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw ssrfBlocked(`Protocol ${url.protocol.replace(':', '')} is not allowed`)
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '') // strip ipv6 brackets

  let ips: string[]
  if (isIP(hostname) !== 0) {
    ips = [hostname]
  } else {
    try {
      const resolved = await lookup(hostname, { all: true })
      ips = resolved.map((r) => r.address)
    } catch {
      throw ssrfBlocked(`Cannot resolve host ${hostname}`)
    }
    if (ips.length === 0) throw ssrfBlocked(`Cannot resolve host ${hostname}`)
  }

  if (ips.some(isPrivateIp)) {
    const allowlist = await loadAllowlist(workspaceId)
    if (!matchesAllowlist(allowlist, hostname, ips)) {
      throw ssrfBlocked(`Target ${hostname} resolves to a private or reserved address`)
    }
  }
  return ips
}

const MAX_REDIRECTS = 5

export interface GuardedFetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

/**
 * fetch() with manual redirect handling — every hop (including the first)
 * passes through assertPublicTarget so a public host cannot bounce the request
 * into a private range (§22.4).
 */
export async function guardedFetch(workspaceId: string, target: URL, init: GuardedFetchInit): Promise<Response> {
  let url = target
  let method = init.method ?? 'GET'
  let body = init.body
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicTarget(url, workspaceId)
    const res = await fetch(url, {
      method,
      headers: init.headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel()
      url = new URL(location, url)
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      continue
    }
    return res
  }
  throw ssrfBlocked(`Too many redirects (> ${MAX_REDIRECTS})`)
}
