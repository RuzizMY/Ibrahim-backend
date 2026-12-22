import { cfGet, isScopeDenied } from './client.js'
import type { CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C1 — the certificate picture for one zone.
 *
 * Cloudflare spreads this across four unrelated endpoints, each behind a
 * different token permission. A single failed sub-call must not blank the panel,
 * so every part is fetched tolerantly and reports its own absence: `null` means
 * "not readable with this token", which the UI says out loud rather than
 * rendering as "no certificates".
 */

export interface CfCertificatePack {
  id: string
  type: string
  status: string
  hosts: string[]
  /** google | lets_encrypt | digicert | ssl_com */
  authority: string | null
  validityDays: number | null
  expiresOn: string | null
  issuedOn: string | null
  /** days until expiry; negative once expired */
  daysToExpiry: number | null
}

export interface CfZoneSsl {
  zoneId: string
  /** off | flexible | full | strict — null when the setting is not readable */
  mode: string | null
  minTlsVersion: string | null
  alwaysUseHttps: boolean | null
  universalSslEnabled: boolean | null
  certificatePacks: CfCertificatePack[] | null
  /** per-hostname validation state, when Cloudflare exposes it */
  verification: { hostname: string; status: string; method: string | null }[] | null
  /** which parts this token could not read, and why */
  unavailable: { part: string; reason: string }[]
}

interface RawPack {
  id: string
  type?: string
  status?: string
  hosts?: string[]
  certificates?: { expires_on?: string; issued_on?: string }[]
  certificate_authority?: string
  validity_days?: number
  primary_certificate?: string
}

interface RawSetting<T> {
  id?: string
  value?: T
}

interface RawVerification {
  hostname?: string
  certificate_status?: string
  validation_method?: string
}

function daysUntil(iso: string | null): number | null {
  if (!iso) return null
  const ms = new Date(iso).getTime() - Date.now()
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null
}

function normalizePack(raw: RawPack): CfCertificatePack {
  const cert = raw.certificates?.[0]
  const expiresOn = cert?.expires_on ?? null
  return {
    id: raw.id,
    type: raw.type ?? 'unknown',
    status: raw.status ?? 'unknown',
    hosts: raw.hosts ?? [],
    authority: raw.certificate_authority ?? null,
    validityDays: raw.validity_days ?? null,
    expiresOn,
    issuedOn: cert?.issued_on ?? null,
    daysToExpiry: daysUntil(expiresOn),
  }
}

/**
 * Run one sub-read, recording rather than throwing when the token cannot do it.
 * A 403 is a permission gap the user can close; anything else is a real failure —
 * both are reported, neither is silently swallowed into an empty result.
 */
async function tolerant<T>(
  part: string,
  unavailable: { part: string; reason: string }[],
  call: () => Promise<T>,
): Promise<T | null> {
  try {
    return await call()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    unavailable.push({
      part,
      reason: isScopeDenied(err) ? `The API token is not permitted to read ${part}.` : message,
    })
    return null
  }
}

export async function getZoneSsl(ref: CloudflareAccountRef, zoneId: string, refresh = false): Promise<CfZoneSsl> {
  const zone = encodeURIComponent(zoneId)
  const unavailable: { part: string; reason: string }[] = []
  const opts = { refresh }

  const [mode, minTls, alwaysHttps, universal, packs, verification] = await Promise.all([
    tolerant('the SSL mode', unavailable, () =>
      cfGet<RawSetting<string>>(ref.ctx, `/zones/${zone}/settings/ssl`, opts),
    ),
    tolerant('the minimum TLS version', unavailable, () =>
      cfGet<RawSetting<string>>(ref.ctx, `/zones/${zone}/settings/min_tls_version`, opts),
    ),
    tolerant('the Always Use HTTPS setting', unavailable, () =>
      cfGet<RawSetting<string>>(ref.ctx, `/zones/${zone}/settings/always_use_https`, opts),
    ),
    tolerant('Universal SSL', unavailable, () =>
      cfGet<{ enabled?: boolean }>(ref.ctx, `/zones/${zone}/ssl/universal/settings`, opts),
    ),
    tolerant('certificates', unavailable, () =>
      cfGet<RawPack[]>(ref.ctx, `/zones/${zone}/ssl/certificate_packs?status=all`, opts),
    ),
    tolerant('certificate validation', unavailable, () =>
      cfGet<RawVerification[]>(ref.ctx, `/zones/${zone}/ssl/verification`, opts),
    ),
  ])

  return {
    zoneId,
    mode: mode?.result?.value ?? null,
    minTlsVersion: minTls?.result?.value ?? null,
    alwaysUseHttps: alwaysHttps ? alwaysHttps.result?.value === 'on' : null,
    universalSslEnabled: universal?.result?.enabled ?? null,
    certificatePacks: packs
      ? (packs.result ?? [])
          .map(normalizePack)
          // soonest expiry first — the only ordering anyone reads this list for
          .sort((a, b) => (a.daysToExpiry ?? Infinity) - (b.daysToExpiry ?? Infinity))
      : null,
    verification: verification
      ? (verification.result ?? []).map((v) => ({
          hostname: v.hostname ?? '',
          status: v.certificate_status ?? 'unknown',
          method: v.validation_method ?? null,
        }))
      : null,
    unavailable,
  }
}
