import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { loadTestTargets } from '../../db/schema/loadtests.js'
import { domains } from '../../db/schema/pipelines.js'
import { AppError } from '../../lib/errors.js'

/**
 * K6_TESTING L3 — whose machine may this workspace load?
 *
 * Until now the answer was "any public address, capped". The caps bound how hard
 * a test pushes; they say nothing about whether the workspace has any business
 * pushing on that host at all. A run is now refused unless its target is one of:
 *
 * - a domain the workspace VERIFIED (`domains.status = 'active'` — the DNS proof
 *   the application platform already collects), or
 * - a host an admin approved here, on the record.
 *
 * What this does not cover is stated in K6_TESTING §4: a script may still call
 * other public hosts (the engine has no host allow-list), and the OAuth token
 * URL is exempt because it receives one request, not load.
 */

export type TargetBasis = 'verified_domain' | 'approved' | 'not_required'

/** Lowercased hostname without brackets, port or trailing dot. Null when the URL is not one. */
export function targetHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase() || null
  } catch {
    return null
  }
}

/** A bare hostname or IP as an admin would type it — no scheme, port, path or wildcard. */
export function normalizeApprovedHost(input: string): string | null {
  const text = input.trim().toLowerCase().replace(/\.$/, '')
  if (!text || text.length > 253 || text.includes('*')) return null
  // a pasted URL is what people have in hand; take its host rather than refuse it
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(text)) return targetHost(text)
  return /^[a-z0-9]([a-z0-9.:-]*[a-z0-9])?$/.test(text) ? text : null
}

/** Exact match only: `api.example.com` being approved says nothing about `example.com`. */
export function basisFor(host: string, verified: Iterable<string>, approved: Iterable<string>): Exclude<TargetBasis, 'not_required'> | null {
  for (const domain of verified) if (domain.toLowerCase() === host) return 'verified_domain'
  for (const entry of approved) if (entry.toLowerCase() === host) return 'approved'
  return null
}

export async function listApprovedTargets(workspaceId: string) {
  return db.select().from(loadTestTargets).where(eq(loadTestTargets.workspaceId, workspaceId)).orderBy(loadTestTargets.host)
}

async function verifiedDomains(workspaceId: string): Promise<string[]> {
  const rows = await db
    .select({ domain: domains.domain })
    .from(domains)
    .where(and(eq(domains.workspaceId, workspaceId), eq(domains.status, 'active')))
  return rows.map((r) => r.domain)
}

export interface TargetStatus {
  host: string | null
  /** null = this host may not be loaded yet */
  basis: TargetBasis | null
  required: boolean
}

/** What the editor shows beside the target, before anyone presses Run. */
export async function targetStatus(workspaceId: string, baseUrl: string): Promise<TargetStatus> {
  const required = config.LOADTEST_REQUIRE_APPROVED_TARGET
  const host = baseUrl ? targetHost(baseUrl) : null
  if (!required) return { host, basis: 'not_required', required }
  if (!host) return { host, basis: null, required }
  const [verified, approved] = await Promise.all([verifiedDomains(workspaceId), listApprovedTargets(workspaceId)])
  return { host, basis: basisFor(host, verified, approved.map((r) => r.host)), required }
}

/** Refuse a run whose target this workspace has not shown it may load. */
export async function assertApprovedTarget(workspaceId: string, baseUrl: string): Promise<void> {
  const status = await targetStatus(workspaceId, baseUrl)
  if (status.basis) return
  throw new AppError(
    'target_not_approved',
    `${status.host ?? 'This target'} is not an approved load test target. It must be a verified domain of an application in this workspace, or a workspace admin must approve the host under Performance → Targets.`,
    403,
    { host: status.host },
  )
}
