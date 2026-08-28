import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { AppError } from '../../lib/errors.js'

/**
 * §22.4 egress rule for model endpoints.
 *
 * A model `baseUrl` is deliberately allowed to point at private space — a
 * self-hosted Ollama / vLLM box on the LAN is the whole point of the feature,
 * and the platform SSRF guard (`lib/ssrf.ts`) would refuse it without an
 * `egress_allowlist` row that has no management surface yet.
 *
 * What is never allowed is the link-local range, where every cloud provider
 * parks its instance metadata service (169.254.169.254 / fd00:ec2::254): a
 * "model" pointed there would return IAM credentials in the prediction body.
 * Non-http(s) schemes are refused too, so `file://` cannot read the disk.
 *
 * Redirects are followed manually by the driver so each hop is re-checked —
 * a public endpoint cannot bounce a request into metadata.
 */

export const egressBlocked = (message: string): AppError => new AppError('ssrf_blocked', message, 403)

const ipv4ToInt = (ip: string): number => ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0

/**
 * 169.254.0.0/16 — link-local, and the home of every cloud metadata service.
 * `>>> 0` after the mask: JS bitwise ops yield a signed int32, so without it the
 * masked value is negative and never equals the unsigned network address.
 */
const isLinkLocalV4 = (ip: string): boolean => ((ipv4ToInt(ip) & 0xffff0000) >>> 0) === ipv4ToInt('169.254.0.0')

function isLinkLocal(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return isLinkLocalV4(ip)
  if (family !== 6) return true // unparseable → refuse
  const lower = ip.toLowerCase()
  const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (mapped) return isLinkLocalV4(mapped[1]!)
  if (/^fe[89ab]/.test(lower.split(':')[0] ?? '')) return true // fe80::/10
  if (lower.startsWith('fd00:ec2:')) return true // EC2 IPv6 metadata
  return false
}

/** DNS results cached briefly so a predict per request does not become a lookup per request. */
const RESOLVE_TTL_MS = 60_000
const resolved = new Map<string, { ips: string[]; at: number }>()

async function resolveHost(hostname: string): Promise<string[]> {
  if (isIP(hostname) !== 0) return [hostname]
  const hit = resolved.get(hostname)
  const now = Date.now()
  if (hit && now - hit.at < RESOLVE_TTL_MS) return hit.ips
  let ips: string[]
  try {
    ips = (await lookup(hostname, { all: true })).map((r) => r.address)
  } catch {
    throw egressBlocked(`Cannot resolve endpoint host ${hostname}`)
  }
  if (ips.length === 0) throw egressBlocked(`Cannot resolve endpoint host ${hostname}`)
  resolved.set(hostname, { ips, at: now })
  return ips
}

/**
 * Validate a model endpoint before any connection. Private/LAN targets pass —
 * link-local (cloud metadata) and non-http(s) schemes do not.
 */
export async function assertModelEndpoint(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw egressBlocked(`"${raw}" is not a valid URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw egressBlocked(`Protocol ${url.protocol.replace(':', '')} is not allowed for a model endpoint`)
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const ips = await resolveHost(hostname)
  if (ips.some(isLinkLocal)) {
    throw egressBlocked(`Endpoint ${hostname} resolves into link-local space (cloud metadata) and is refused`)
  }
  return url
}

/** Test seam: drop cached DNS answers. */
export const clearEndpointCache = (): void => resolved.clear()
