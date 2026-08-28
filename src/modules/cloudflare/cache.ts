import { errors } from '../../lib/errors.js'
import { cfFetch, invalidateAccountCache } from './client.js'
import { getZone, type CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C2 — cache purge.
 *
 * Purging is the one Cloudflare operation whose blast radius is *your own
 * origin*: `purge_everything` on a busy zone sends every subsequent request to
 * the origin at once. So the scoped forms come first here, and the wide one is
 * separated in the API rather than being a flag on the same shape.
 *
 * Two Cloudflare facts are handled rather than passed through:
 *   - purge by **tag** and by **prefix** is Enterprise-only, which is checked
 *     against the zone's plan *before* spending an API call on a guaranteed 403;
 *   - purge calls are metered separately from the general API budget (Cloudflare
 *     allows 1000/day per zone, 30 `purge_everything`/minute per zone), so a
 *     failure here is surfaced verbatim instead of being retried.
 */

export type PurgeScope = 'everything' | 'files' | 'hosts' | 'tags' | 'prefixes'

export interface PurgeInput {
  scope: PurgeScope
  /** absolute URLs for `files`, bare hostnames for `hosts`, cache tags / path prefixes otherwise */
  values?: string[]
}

export interface PurgeResult {
  scope: PurgeScope
  /** how many entries were submitted; 0 for `everything` */
  count: number
  message: string
}

/** Cloudflare's own per-call caps. Exceeding them is a 400 from them — refuse locally instead. */
const MAX_ENTRIES: Record<Exclude<PurgeScope, 'everything'>, number> = {
  files: 30,
  hosts: 30,
  tags: 30,
  prefixes: 30,
}

const ENTERPRISE_SCOPES: PurgeScope[] = ['tags', 'prefixes']

function bodyFor(input: PurgeInput): Record<string, unknown> {
  switch (input.scope) {
    case 'everything':
      return { purge_everything: true }
    case 'files':
      return { files: input.values }
    case 'hosts':
      return { hosts: input.values }
    case 'tags':
      return { tags: input.values }
    case 'prefixes':
      return { prefixes: input.values }
  }
}

export async function purgeCache(
  ref: CloudflareAccountRef,
  zoneId: string,
  input: PurgeInput,
): Promise<PurgeResult> {
  if (input.scope === 'everything') {
    await cfFetch(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
      method: 'POST',
      body: bodyFor(input),
    })
    await invalidateAccountCache(ref.ctx.accountId)
    return {
      scope: 'everything',
      count: 0,
      message: 'Purged the whole zone. Every request now goes to the origin until the cache refills.',
    }
  }

  const values = (input.values ?? []).map((v) => v.trim()).filter(Boolean)
  if (values.length === 0) {
    throw errors.badRequest('purge_values_required', `Purging by ${input.scope} needs at least one entry`)
  }
  const max = MAX_ENTRIES[input.scope]
  if (values.length > max) {
    throw errors.badRequest(
      'purge_too_many_entries',
      `Cloudflare accepts at most ${max} ${input.scope} per purge; you sent ${values.length}.`,
      { max },
    )
  }
  if (input.scope === 'files' && values.some((v) => !/^https?:\/\//i.test(v))) {
    throw errors.badRequest(
      'purge_invalid_url',
      'Purging by file needs absolute URLs, e.g. https://example.com/app.js — use "prefixes" or "hosts" for anything broader.',
    )
  }

  // Enterprise gate, checked before the call so the error names the plan rather
  // than reading as a permission problem.
  if (ENTERPRISE_SCOPES.includes(input.scope)) {
    const zone = await getZone(ref, zoneId)
    if (!/enterprise/i.test(zone.plan)) {
      throw errors.badRequest(
        'purge_requires_enterprise',
        `Purging by ${input.scope} is an Enterprise feature; this zone is on ${zone.plan}. Purge by URL or hostname instead.`,
        { plan: zone.plan, scope: input.scope },
      )
    }
  }

  await cfFetch(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
    method: 'POST',
    body: bodyFor({ ...input, values }),
  })
  await invalidateAccountCache(ref.ctx.accountId)

  return {
    scope: input.scope,
    count: values.length,
    message: `Purged ${values.length} ${input.scope === 'files' ? 'URL' : input.scope.replace(/e?s$/, '')}${values.length === 1 ? '' : 's'}.`,
  }
}
