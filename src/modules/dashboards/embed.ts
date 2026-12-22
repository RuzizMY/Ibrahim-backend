import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dashboardEmbeds } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { filterValueSchema, type FilterValue } from './schemas.js'

/**
 * PLAN_12 D4 §18 — signed embeds.
 *
 * The host application holds the signing key and mints a SHORT-LIVED token for
 * the viewer it already authenticated. We verify the signature and serve the
 * dashboard read-only. That indirection is the whole point: we never learn who
 * their customer is, and they never have to give their customer a credential of
 * ours.
 *
 * The token is a compact JWS (HS256) so any language's JWT library can mint it:
 *
 *   header  { alg: "HS256", typ: "JWT", kid: "<embedId>" }
 *   payload { embedId, exp, iat?, filters?, rls? }
 *
 * `kid` is what locates the embed, so the key is chosen before a byte of the
 * payload is trusted. `filters` pins values the viewer cannot change; `rls`
 * carries the row-level context D5 will enforce and is stored unread until then.
 */

export type EmbedRow = typeof dashboardEmbeds.$inferSelect

/** Vault address for an embed's signing key — the row id IS the reference. */
const SIGNING_KEY = 'signingKey'

/** A token valid for a week is a credential, not a session. */
export const MAX_TOKEN_LIFETIME_SECONDS = 24 * 3600

export const embedOptionsSchema = z
  .object({
    hideToolbar: z.boolean().optional(),
    hideFilters: z.boolean().optional(),
    theme: z.enum(['dark', 'light', 'auto']).optional(),
    logoUrl: z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'logo URLs must be https').optional(),
    /**
     * Filter values the AUTHOR pins. Merged after the viewer's own values and
     * after the token's, so an embed can be narrowed further at mint time but
     * never widened by whoever is looking at it.
     */
    lockedFilters: z.record(z.string().max(64), filterValueSchema).optional(),
  })
  .strict()

export type EmbedOptions = z.infer<typeof embedOptionsSchema>

export const createEmbedSchema = z.object({
  name: z.string().min(1).max(255),
  options: embedOptionsSchema.default({}),
})

export const patchEmbedSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  options: embedOptionsSchema.optional(),
})

/** What a mint may claim. Anything else in the payload is ignored, not rejected —
 *  a host's own JWT tooling adds `iss`/`aud`/`jti` and none of it is ours. */
const claimsSchema = z.object({
  embedId: z.string().uuid(),
  exp: z.number().int().positive(),
  iat: z.number().int().positive().optional(),
  filters: z.record(z.string().max(64), filterValueSchema).optional(),
  /** D5 reads this; D4 only carries it, and never lets the viewer supply it */
  rls: z.record(z.string().max(64), z.unknown()).optional(),
})

export type EmbedClaims = z.infer<typeof claimsSchema>

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url')

const fromB64url = (input: string): Buffer => Buffer.from(input, 'base64url')

function sign(signingInput: string, secret: string): string {
  return createHmac('sha256', secret).update(signingInput).digest('base64url')
}

/** A fresh signing key, shown once at creation the way an API token is. */
export function newSigningKey(): string {
  return randomBytes(32).toString('base64url')
}

export async function putSigningKey(workspaceId: string, embedId: string, key: string): Promise<void> {
  await vault.put(workspaceId, 'dashboard_embed', embedId, SIGNING_KEY, key)
}

export async function getSigningKey(embedId: string): Promise<string | null> {
  return vault.get('dashboard_embed', embedId, SIGNING_KEY)
}

export async function dropSigningKey(embedId: string): Promise<void> {
  await vault.remove('dashboard_embed', embedId, SIGNING_KEY)
}

/**
 * Mint a token. The host does this in their own backend; this exists so the
 * studio can show a working preview without asking someone to write signing
 * code before they can see whether the embed is configured right.
 */
export function mintEmbedToken(embedId: string, secret: string, claims: Omit<EmbedClaims, 'embedId' | 'exp'> & { ttlSeconds?: number }): string {
  const ttl = Math.min(claims.ttlSeconds ?? 900, MAX_TOKEN_LIFETIME_SECONDS)
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: embedId }))
  const payload = b64url(
    JSON.stringify({
      embedId,
      iat: now,
      exp: now + ttl,
      ...(claims.filters ? { filters: claims.filters } : {}),
      ...(claims.rls ? { rls: claims.rls } : {}),
    }),
  )
  return `${header}.${payload}.${sign(`${header}.${payload}`, secret)}`
}

function decodeSegment(segment: string | undefined, what: string): unknown {
  if (!segment) throw errors.unauthorized(`embed token has no ${what}`)
  try {
    return JSON.parse(fromB64url(segment).toString('utf8'))
  } catch {
    throw errors.unauthorized(`embed token ${what} is not readable`)
  }
}

export interface VerifiedEmbed {
  embed: EmbedRow
  claims: EmbedClaims
}

/**
 * Verify a token and load its embed. Order matters: the header's `kid` picks
 * the key, the signature is checked against it, and only then is anything in
 * the payload believed. Every failure is a 401 with the same shape, so the
 * token cannot be used to probe which embeds exist.
 */
export async function verifyEmbedToken(token: string): Promise<VerifiedEmbed> {
  const parts = token.split('.')
  if (parts.length !== 3) throw errors.unauthorized('embed token is malformed')
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]

  const header = decodeSegment(headerPart, 'header') as { alg?: string; kid?: string }
  if (header.alg !== 'HS256') throw errors.unauthorized('embed tokens must be signed with HS256')
  if (!header.kid) throw errors.unauthorized('embed token has no kid')

  const [embed] = await db.select().from(dashboardEmbeds).where(eq(dashboardEmbeds.id, header.kid)).limit(1)
  // Same answer for "no such embed" and "bad signature": a token must not be a
  // way to enumerate which embeds a workspace has.
  if (!embed) throw errors.unauthorized('embed token is not valid')
  if (embed.revokedAt) throw errors.unauthorized('this embed has been revoked')

  const secret = await getSigningKey(embed.id)
  if (!secret) throw errors.unauthorized('embed token is not valid')

  const expected = Buffer.from(sign(`${headerPart}.${payloadPart}`, secret))
  const actual = Buffer.from(signaturePart)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw errors.unauthorized('embed token is not valid')
  }

  const parsed = claimsSchema.safeParse(decodeSegment(payloadPart, 'payload'))
  if (!parsed.success) throw errors.unauthorized('embed token claims are not valid')
  const claims = parsed.data

  // A signed token for a DIFFERENT embed must not ride in on this one's key.
  if (claims.embedId !== embed.id) throw errors.unauthorized('embed token is not valid')

  const now = Math.floor(Date.now() / 1000)
  if (claims.exp <= now) throw errors.unauthorized('embed token has expired')
  if (claims.exp - now > MAX_TOKEN_LIFETIME_SECONDS) {
    // A long-lived token is a credential someone will paste into a page and
    // forget. Refuse it at verification, not only at mint, because we do not
    // mint the ones that matter.
    throw errors.unauthorized(`embed tokens may not outlive ${MAX_TOKEN_LIFETIME_SECONDS}s`)
  }

  return { embed, claims }
}

/**
 * The filter values an embedded panel actually runs with.
 *
 * Precedence is fixed and one-directional: what the viewer picked, then what
 * the token pinned, then what the embed's own options pin. Later wins, so an
 * embed can always be narrowed and never widened — which is what makes it safe
 * to put in someone else's customer's browser.
 */
export function effectiveEmbedFilters(
  embed: EmbedRow,
  claims: EmbedClaims,
  viewer: Record<string, FilterValue>,
): { filters: Record<string, FilterValue>; locked: string[] } {
  const options = embedOptionsSchema.parse(embed.options ?? {})
  const pinned = { ...(claims.filters ?? {}), ...(options.lockedFilters ?? {}) }
  return { filters: { ...viewer, ...pinned }, locked: Object.keys(pinned) }
}

export async function loadEmbed(workspaceId: string, id: string): Promise<EmbedRow> {
  const [row] = await db
    .select()
    .from(dashboardEmbeds)
    .where(and(eq(dashboardEmbeds.id, id), eq(dashboardEmbeds.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('embed', id)
  return row
}
