import { BlockList } from 'node:net'
import { promises as dns } from 'node:dns'

/**
 * docs/BARE_HOST.md T1 — one verdict per hostname, the same for all four servers: is
 * HTTPS on, and if not, the ONE thing standing in the way, in a sentence. Read from what
 * the agent reports (certificate expiry, the CA's last problem type, the local self-check)
 * plus a DNS lookup made here, because "Let's Encrypt could not connect" is nearly always
 * "the name points somewhere else" and only DNS can say which.
 *
 * Order matters: a valid certificate wins over everything (an old error is history), then
 * DNS (the most common cause, and the CA's error text rarely names it), then the CA's own
 * problem type.
 */

export type CertState =
  | 'off'
  | 'ok'
  | 'expiring'
  | 'issuing'
  | 'dns_missing'
  | 'dns_elsewhere'
  | 'cloudflare_proxied'
  | 'port_80'
  | 'caa'
  | 'rate_limited'
  | 'challenge_failed'
  | 'failed'

export interface HostCertReport {
  site: string
  host: string
  source: string
  notAfter?: string
  issuer?: string
  lastAttempt?: string
  lastError?: string
  errorType?: string
}

export interface Resolution {
  addrs: string[]
  error?: string
}

export interface CertVerdict {
  host: string
  state: CertState
  tone: 'ok' | 'warn' | 'error' | 'info' | 'neutral'
  message: string
  notAfter: string | null
  issuer: string | null
}

// https://www.cloudflare.com/ips/ — a proxied (orange-cloud) name resolves into these
const CLOUDFLARE = new BlockList()
for (const c of [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
]) {
  const [ip, bits] = c.split('/')
  CLOUDFLARE.addSubnet(ip!, Number(bits), 'ipv4')
}
for (const c of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']) {
  const [ip, bits] = c.split('/')
  CLOUDFLARE.addSubnet(ip!, Number(bits), 'ipv6')
}

const isCloudflare = (addr: string) => CLOUDFLARE.check(addr, addr.includes(':') ? 'ipv6' : 'ipv4')

const TONE: Record<CertState, CertVerdict['tone']> = {
  off: 'neutral',
  ok: 'ok',
  expiring: 'warn',
  issuing: 'info',
  dns_missing: 'error',
  dns_elsewhere: 'error',
  cloudflare_proxied: 'warn',
  port_80: 'error',
  caa: 'error',
  rate_limited: 'warn',
  challenge_failed: 'error',
  failed: 'error',
}

export function certificateVerdict(input: {
  host: string
  tlsEnabled: boolean
  server: string | null
  cert: HostCertReport | null
  dns: Resolution | null
  publicAddress: string | null
  now?: number
}): CertVerdict {
  const { host, cert } = input
  const now = input.now ?? Date.now()
  const v = (state: CertState, message: string): CertVerdict => ({
    host,
    state,
    tone: TONE[state],
    message,
    notAfter: cert?.notAfter ?? null,
    issuer: cert?.issuer ?? null,
  })
  if (!input.tlsEnabled) return v('off', 'HTTPS is off for this site.')

  const expiry = cert?.notAfter ? Date.parse(cert.notAfter) : NaN
  if (Number.isFinite(expiry) && expiry > now) {
    const days = Math.floor((expiry - now) / 86_400_000)
    if (days < 14)
      return v(
        'expiring',
        cert?.lastError
          ? `The certificate expires in ${days} day${days === 1 ? '' : 's'} and renewing it failed: ${cert.lastError}`
          : `The certificate expires in ${days} day${days === 1 ? '' : 's'}; it renews automatically.`,
      )
    return v('ok', `HTTPS on — ${cert?.issuer ?? 'certificate'} valid for ${days} more days.`)
  }

  const dnsAnswer = input.dns
  if (dnsAnswer && dnsAnswer.addrs.length === 0)
    return v(
      'dns_missing',
      `${host} has no A or AAAA record${input.publicAddress ? ` — point it at ${input.publicAddress}` : ''}. A certificate cannot be issued for a name that resolves nowhere.`,
    )
  if (dnsAnswer && dnsAnswer.addrs.some(isCloudflare))
    return v(
      'cloudflare_proxied',
      `${host} is proxied by Cloudflare (orange cloud). Let's Encrypt reaches this server through Cloudflare, which works only if Cloudflare passes plain HTTP on port 80 through — turn the proxy off while the certificate is issued, or turn "Always Use HTTPS" off.`,
    )
  if (dnsAnswer && input.publicAddress && !dnsAnswer.addrs.includes(input.publicAddress))
    return v(
      'dns_elsewhere',
      `${host} points at ${dnsAnswer.addrs.join(', ')}, not this server (${input.publicAddress}). Update the DNS record; Let's Encrypt checks the address the name points to.`,
    )

  switch (cert?.errorType) {
    case 'local':
      return v('port_80', `This server's own web server did not serve the challenge file: ${cert.lastError}`)
    case 'connection':
      return v(
        'port_80',
        `Let's Encrypt could not connect to ${host} on port 80. Open port 80 in the firewall (and the cloud provider's security group) — the challenge always arrives over plain HTTP.`,
      )
    case 'caa':
      return v('caa', `The domain's CAA record does not allow Let's Encrypt to issue for ${host}. Add "0 issue \\"letsencrypt.org\\"" to the CAA record.`)
    case 'rateLimited':
      return v('rate_limited', `Let's Encrypt is rate-limiting this domain; it will be retried automatically. ${cert.lastError ?? ''}`.trim())
    case 'unauthorized':
    case 'incorrectResponse':
    case 'dns':
      return v('challenge_failed', `Let's Encrypt could not verify ${host}: ${cert.lastError ?? 'the challenge failed'}`)
  }
  if (cert?.lastError) return v('failed', cert.lastError)
  return v(
    'issuing',
    input.server === 'caddy' || input.server === 'traefik'
      ? `${input.server === 'caddy' ? 'Caddy' : 'Traefik'} is getting the certificate; this takes a minute after the name points here.`
      : 'The certificate has not been issued yet.',
  )
}

// ---- DNS -------------------------------------------------------------------------------

export type Resolver = (host: string) => Promise<Resolution>

const cache = new Map<string, { at: number; value: Resolution }>()

async function systemResolve(host: string): Promise<Resolution> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), 3000))
  const all = await Promise.allSettled([
    Promise.race([dns.resolve4(host), timeout]),
    Promise.race([dns.resolve6(host), timeout]),
  ])
  const addrs = all.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
  const failure = all.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
  const code = (failure?.reason as { code?: string } | undefined)?.code
  // NXDOMAIN / no data is an answer (nothing there); a timeout is not
  if (!addrs.length && failure && code !== 'ENOTFOUND' && code !== 'ENODATA') {
    return { addrs, error: String((failure.reason as Error)?.message ?? failure.reason) }
  }
  return { addrs }
}

let resolver: Resolver = systemResolve

/** tests swap the resolver; production uses the system's */
export function setResolver(r: Resolver | null): void {
  resolver = r ?? systemResolve
  cache.clear()
}

/** A failed lookup reads as `null` (unknown), never as "no record". */
export async function resolveHost(host: string): Promise<Resolution | null> {
  const hit = cache.get(host)
  if (hit && Date.now() - hit.at < 60_000) return hit.value
  try {
    const value = await resolver(host)
    if (value.error) return null
    cache.set(host, { at: Date.now(), value })
    return value
  } catch {
    return null
  }
}
