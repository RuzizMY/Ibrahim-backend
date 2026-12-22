import { errors } from '../../lib/errors.js'
import { cfFetch, cfGet, invalidateAccountCache } from './client.js'
import type { CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C2 — zone settings.
 *
 * Cloudflare returns roughly a hundred settings from one endpoint, most of them
 * irrelevant, several deprecated, and a few actively dangerous. This file is a
 * **curated allow-list**: a setting the platform does not understand is neither
 * shown nor writable, because a generic key/value editor over a live CDN is a
 * way to break a site with a typo.
 *
 * Two facts about Cloudflare shape the design:
 *
 *   1. **Plan gates are per-setting.** The response carries `editable: false`
 *      when the zone's plan does not include a setting. That is reported as a
 *      plan limitation, never as a failed write.
 *   2. **Writes are per-setting.** Cloudflare's bulk PATCH silently accepts some
 *      combinations and rejects others wholesale, so each setting is written on
 *      its own and the caller is told exactly which ones landed.
 */

export type SettingKind = 'toggle' | 'enum' | 'number'
export type SettingGroup = 'cache' | 'performance' | 'security'

interface SettingSpec {
  id: string
  label: string
  group: SettingGroup
  kind: SettingKind
  help: string
  /** enum only */
  options?: { value: string; label: string }[]
  /** number only — Cloudflare's own accepted values, not a free range */
  allowedNumbers?: number[]
  /** true when turning this off/down weakens security (see `assertNotUnsafe`) */
  securitySensitive?: boolean
}

/**
 * The allow-list. Deliberately excludes:
 *   - `minify` — Cloudflare removed it in 2024; it now lives in Transform Rules.
 *   - `security_header` (HSTS) — its value is a nested object, and a half-built
 *     editor for it would write malformed values. It is READ in `getZoneSettings`
 *     as an informational row and cannot be written here (C2 §note).
 *   - everything else Cloudflare returns.
 */
const SETTING_SPECS: SettingSpec[] = [
  // ---- cache ----
  {
    id: 'cache_level',
    label: 'Caching level',
    group: 'cache',
    kind: 'enum',
    help: 'How much of the query string is part of the cache key.',
    options: [
      { value: 'bypass', label: 'No query string — bypass cache' },
      { value: 'basic', label: 'Ignore query string' },
      { value: 'simplified', label: 'Simplified' },
      { value: 'aggressive', label: 'Standard (query string is part of the key)' },
      { value: 'cache_all_query_strings', label: 'Cache everything' },
    ],
  },
  {
    id: 'browser_cache_ttl',
    label: 'Browser cache TTL',
    group: 'cache',
    kind: 'number',
    help: 'How long a browser keeps a cached asset. 0 respects the origin\'s own headers.',
    allowedNumbers: [
      0, 30, 60, 120, 300, 1200, 1800, 3600, 7200, 10800, 14400, 18000, 28800, 43200, 57600, 72000,
      86400, 172800, 259200, 345600, 432000, 691200, 1382400, 2073600, 2678400, 5356800, 16070400,
      31536000,
    ],
  },
  {
    id: 'always_online',
    label: 'Always Online',
    group: 'cache',
    kind: 'toggle',
    help: 'Serve a cached copy from the Internet Archive when the origin is down.',
  },
  {
    id: 'development_mode',
    label: 'Development mode',
    group: 'cache',
    kind: 'toggle',
    help: 'Bypasses the cache entirely for three hours, then switches itself off.',
  },
  {
    id: 'sort_query_string_for_cache',
    label: 'Sort query string for cache',
    group: 'cache',
    kind: 'toggle',
    help: 'Treats ?a=1&b=2 and ?b=2&a=1 as the same cached object.',
  },

  // ---- performance ----
  { id: 'brotli', label: 'Brotli', group: 'performance', kind: 'toggle', help: 'Compress responses with Brotli.' },
  { id: 'http3', label: 'HTTP/3 (QUIC)', group: 'performance', kind: 'toggle', help: 'Serve over HTTP/3.' },
  { id: 'early_hints', label: 'Early Hints', group: 'performance', kind: 'toggle', help: 'Send 103 Early Hints from cached headers.' },
  { id: '0rtt', label: '0-RTT resumption', group: 'performance', kind: 'toggle', help: 'Faster reconnects, at the cost of replay risk on non-idempotent requests.' },
  { id: 'websockets', label: 'WebSockets', group: 'performance', kind: 'toggle', help: 'Allow WebSocket connections through the proxy.' },
  { id: 'ipv6', label: 'IPv6', group: 'performance', kind: 'toggle', help: 'Accept visitor connections over IPv6.' },

  // ---- security ----
  {
    id: 'ssl',
    label: 'SSL mode',
    group: 'security',
    kind: 'enum',
    securitySensitive: true,
    help: 'How Cloudflare connects to your origin.',
    options: [
      { value: 'off', label: 'Off — no encryption' },
      { value: 'flexible', label: 'Flexible — encrypted to the visitor only' },
      { value: 'full', label: 'Full — encrypted to the origin, certificate not validated' },
      { value: 'strict', label: 'Full (strict) — encrypted and validated' },
    ],
  },
  {
    id: 'min_tls_version',
    label: 'Minimum TLS version',
    group: 'security',
    kind: 'enum',
    securitySensitive: true,
    help: 'Visitors below this version are refused.',
    options: [
      { value: '1.0', label: 'TLS 1.0' },
      { value: '1.1', label: 'TLS 1.1' },
      { value: '1.2', label: 'TLS 1.2' },
      { value: '1.3', label: 'TLS 1.3' },
    ],
  },
  { id: 'always_use_https', label: 'Always use HTTPS', group: 'security', kind: 'toggle', securitySensitive: true, help: 'Redirect every HTTP request to HTTPS.' },
  { id: 'automatic_https_rewrites', label: 'Automatic HTTPS rewrites', group: 'security', kind: 'toggle', help: 'Rewrite http:// links in HTML to https://.' },
  { id: 'tls_1_3', label: 'TLS 1.3', group: 'security', kind: 'toggle', help: 'Offer TLS 1.3 to visitors.' },
  { id: 'opportunistic_encryption', label: 'Opportunistic encryption', group: 'security', kind: 'toggle', help: 'Offer HTTP/2 over TLS to clients that ask for it.' },
  {
    id: 'security_level',
    label: 'Security level',
    group: 'security',
    kind: 'enum',
    securitySensitive: true,
    help: 'How aggressively Cloudflare challenges suspicious visitors.',
    options: [
      { value: 'off', label: 'Off (Enterprise only)' },
      { value: 'essentially_off', label: 'Essentially off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'under_attack', label: 'I\'m Under Attack' },
    ],
  },
  { id: 'browser_check', label: 'Browser integrity check', group: 'security', kind: 'toggle', securitySensitive: true, help: 'Block requests with suspicious or absent user agents.' },
]

const SPEC_BY_ID = new Map(SETTING_SPECS.map((s) => [s.id, s]))

/** Read-only rows: shown because they matter, not written because their value is structured. */
const READ_ONLY_IDS = ['security_header'] as const

// ---- read --------------------------------------------------------------------------------------

export interface CfZoneSetting extends SettingSpec {
  value: string | number | null
  /** Cloudflare's own flag — false when the zone's plan does not include this setting */
  editable: boolean
  modifiedOn: string | null
  /** true for rows this API refuses to write (structured value) */
  readOnly: boolean
  /** development_mode only: seconds until it switches itself back off */
  timeRemaining?: number
}

interface RawSetting {
  id: string
  value?: unknown
  editable?: boolean
  modified_on?: string | null
  time_remaining?: number
}

function scalar(value: unknown): string | number | null {
  if (typeof value === 'string' || typeof value === 'number') return value
  return null
}

export async function getZoneSettings(
  ref: CloudflareAccountRef,
  zoneId: string,
  refresh = false,
): Promise<{ items: CfZoneSetting[] }> {
  const res = await cfGet<RawSetting[]>(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/settings`, { refresh })
  const byId = new Map((res.result ?? []).map((r) => [r.id, r]))

  const items: CfZoneSetting[] = []

  for (const spec of SETTING_SPECS) {
    const raw = byId.get(spec.id)
    // A setting Cloudflare did not return does not exist on this zone/plan — skip
    // it rather than rendering a control that cannot work.
    if (!raw) continue
    items.push({
      ...spec,
      value: scalar(raw.value),
      editable: raw.editable !== false,
      modifiedOn: raw.modified_on ?? null,
      readOnly: false,
      ...(spec.id === 'development_mode' && raw.time_remaining !== undefined
        ? { timeRemaining: raw.time_remaining }
        : {}),
    })
  }

  // HSTS: worth showing, not worth half-writing.
  for (const id of READ_ONLY_IDS) {
    const raw = byId.get(id)
    if (!raw) continue
    const hsts = (raw.value as { strict_transport_security?: { enabled?: boolean; max_age?: number } })
      ?.strict_transport_security
    items.push({
      id,
      label: 'HSTS',
      group: 'security',
      kind: 'toggle',
      help: 'Tells browsers to refuse plain HTTP for this domain. Edit it in Cloudflare — its value is a structured object this screen does not write.',
      value: hsts?.enabled ? `enabled, max-age ${hsts.max_age ?? 0}` : 'disabled',
      editable: false,
      modifiedOn: raw.modified_on ?? null,
      readOnly: true,
    })
  }

  return { items }
}

// ---- write -------------------------------------------------------------------------------------

export interface SettingWrite {
  id: string
  value: string | number
}

export interface SettingWriteResult {
  applied: { id: string; value: string | number }[]
  failed: { id: string; message: string }[]
}

/**
 * The C2 analogue of C1's certificate guard: a handful of these settings make a
 * site measurably less safe, and the two SSL ones do it invisibly — traffic keeps
 * flowing, just unencrypted between Cloudflare and the origin. Those require an
 * explicit acknowledgement rather than a silent PATCH.
 */
function unsafeChange(write: SettingWrite): string | null {
  if (write.id === 'ssl' && (write.value === 'off' || write.value === 'flexible')) {
    return write.value === 'off'
      ? 'Turning SSL off serves this site over plain HTTP.'
      : 'Flexible SSL leaves the Cloudflare→origin hop unencrypted, so anyone on that path can read the traffic. The padlock in the browser will still appear.'
  }
  if (write.id === 'min_tls_version' && (write.value === '1.0' || write.value === '1.1')) {
    return `TLS ${write.value} is deprecated and fails most compliance baselines.`
  }
  if (write.id === 'always_use_https' && write.value === 'off') {
    return 'HTTP requests will no longer be redirected to HTTPS.'
  }
  if (write.id === 'security_level' && (write.value === 'off' || write.value === 'essentially_off')) {
    return 'Cloudflare will stop challenging suspicious visitors.'
  }
  if (write.id === 'browser_check' && write.value === 'off') {
    return 'Requests with suspicious or absent user agents will no longer be blocked.'
  }
  return null
}

function validate(write: SettingWrite): SettingSpec {
  const spec = SPEC_BY_ID.get(write.id)
  if (!spec) {
    throw errors.badRequest(
      'unknown_setting',
      `"${write.id}" is not a setting this platform manages. Change it in Cloudflare.`,
      { allowed: SETTING_SPECS.map((s) => s.id) },
    )
  }
  if (spec.kind === 'toggle' && write.value !== 'on' && write.value !== 'off') {
    throw errors.badRequest('invalid_setting_value', `"${spec.label}" accepts only "on" or "off"`)
  }
  if (spec.kind === 'enum' && !spec.options?.some((o) => o.value === write.value)) {
    throw errors.badRequest('invalid_setting_value', `"${write.value}" is not a valid ${spec.label}`, {
      allowed: spec.options?.map((o) => o.value),
    })
  }
  if (spec.kind === 'number') {
    const n = Number(write.value)
    if (!spec.allowedNumbers?.includes(n)) {
      throw errors.badRequest(
        'invalid_setting_value',
        `${spec.label} accepts only the values Cloudflare defines`,
        { allowed: spec.allowedNumbers },
      )
    }
  }
  return spec
}

/**
 * Writes each setting on its own. A per-setting failure — most often a plan gate —
 * is reported next to the ones that succeeded, because a partial apply the caller
 * cannot see is worse than a partial apply it can.
 */
export async function updateZoneSettings(
  ref: CloudflareAccountRef,
  zoneId: string,
  writes: SettingWrite[],
  opts: { acknowledgeInsecure?: boolean } = {},
): Promise<SettingWriteResult> {
  const risky = writes.map((w) => ({ write: w, reason: unsafeChange(w) })).filter((r) => r.reason)
  if (risky.length > 0 && !opts.acknowledgeInsecure) {
    throw errors.conflict(
      'setting_weakens_security',
      `${risky.map((r) => r.reason).join(' ')} Re-send with acknowledgeInsecure to proceed.`,
      { settings: risky.map((r) => ({ id: r.write.id, value: r.write.value, reason: r.reason })) },
    )
  }

  // Validate everything before writing anything — a typo in the third setting
  // should not leave the first two applied.
  for (const write of writes) validate(write)

  const result: SettingWriteResult = { applied: [], failed: [] }

  for (const write of writes) {
    try {
      await cfFetch(
        ref.ctx,
        `/zones/${encodeURIComponent(zoneId)}/settings/${encodeURIComponent(write.id)}`,
        { method: 'PATCH', body: { value: write.value } },
      )
      result.applied.push(write)
    } catch (err) {
      result.failed.push({ id: write.id, message: err instanceof Error ? err.message : String(err) })
    }
  }

  await invalidateAccountCache(ref.ctx.accountId)
  return result
}

/** The setting ids this platform manages — exported for the route's zod schema. */
export const MANAGED_SETTING_IDS = SETTING_SPECS.map((s) => s.id)
