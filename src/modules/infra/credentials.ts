import { createPublicKey, randomBytes, verify as edVerify } from 'node:crypto'
import type { Redis } from 'ioredis'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraNodeCredentials } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'

/**
 * PLAN_2 P1 §2.3 — node client credentials for the WSS agent channel.
 *
 * The plan calls for mTLS. This implementation does mutual authentication at the
 * application layer instead: the agent holds an Ed25519 private key generated on the
 * host and proves possession by signing a server nonce at every WS handshake.
 *
 * Why not TLS-layer mTLS: the plane is normally deployed behind a TLS-terminating
 * proxy (nginx / ALB), where client certificates survive only as proxy-specific
 * forwarded headers — trusting those means trusting a header, which is weaker than
 * this. The property that matters is the same and is met: a stolen agent token is
 * not sufficient to open the channel, and nothing replayable crosses the wire.
 *
 * What is NOT provided, stated plainly: there is no channel binding, so this does not
 * defend against an attacker who already terminates TLS between agent and plane.
 * Server authenticity is the WSS certificate's job — agents must pin it (`IBRAHIM_CA_FILE`).
 */

export type NodeCredentialRow = typeof infraNodeCredentials.$inferSelect

const NONCE_KEY = (nodeId: string) => `infra:agent-nonce:${nodeId}`

/** SPKI PEM check up front so a malformed key is rejected at registration, not at handshake. */
function assertEd25519PublicKey(pem: string): void {
  let key
  try {
    key = createPublicKey(pem)
  } catch {
    throw errors.badRequest('invalid_public_key', 'publicKey must be a PEM-encoded SPKI public key')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw errors.badRequest('invalid_public_key', 'publicKey must be an Ed25519 key')
  }
}

/**
 * Register a fresh credential and revoke every prior one for the node. Called at
 * enrolment and on agent-initiated rotation — a node has at most one live credential,
 * so a compromised key stops working the moment the agent rotates.
 */
export async function issueNodeCredential(
  workspaceId: string,
  nodeId: string,
  publicKey: string,
): Promise<NodeCredentialRow> {
  assertEd25519PublicKey(publicKey)
  const now = new Date()
  const expiresAt = new Date(now.getTime() + config.INFRA_CREDENTIAL_TTL_SECONDS * 1000)
  await db
    .update(infraNodeCredentials)
    .set({ revokedAt: now.toISOString() })
    .where(and(eq(infraNodeCredentials.nodeId, nodeId), isNull(infraNodeCredentials.revokedAt)))
  const [row] = await db
    .insert(infraNodeCredentials)
    .values({ workspaceId, nodeId, publicKey, issuedAt: now.toISOString(), expiresAt: expiresAt.toISOString() })
    .returning()
  if (!row) throw errors.internal('credential insert failed')
  return row
}

export async function activeCredential(nodeId: string): Promise<NodeCredentialRow | null> {
  const [row] = await db
    .select()
    .from(infraNodeCredentials)
    .where(and(eq(infraNodeCredentials.nodeId, nodeId), isNull(infraNodeCredentials.revokedAt)))
    .orderBy(desc(infraNodeCredentials.issuedAt))
    .limit(1)
  return row ?? null
}

/** Admin-triggered revocation — the node must re-enrol with a fresh join token. */
export async function revokeNodeCredentials(nodeId: string): Promise<number> {
  const rows = await db
    .update(infraNodeCredentials)
    .set({ revokedAt: new Date().toISOString() })
    .where(and(eq(infraNodeCredentials.nodeId, nodeId), isNull(infraNodeCredentials.revokedAt)))
    .returning({ id: infraNodeCredentials.id })
  return rows.length
}

/**
 * `mode: 'string'` columns read back in Postgres text form ("2026-07-28 18:05:17.713+08"),
 * which Go's RFC 3339 parser rejects — the agent then never saw its credential as due
 * and every one lapsed at the TTL. Anything an agent parses goes out as ISO 8601.
 */
export const isoTimestamp = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value ? isoTimestamp(value) : null)

export const serializeCredential = (row: NodeCredentialRow) => ({
  id: row.id,
  nodeId: row.nodeId,
  issuedAt: isoTimestamp(row.issuedAt),
  expiresAt: isoTimestamp(row.expiresAt),
  revokedAt: isoOrNull(row.revokedAt),
  lastUsedAt: isoOrNull(row.lastUsedAt),
})

// ---- handshake ------------------------------------------------------------------------

export interface Nonce {
  nonce: string
  expiresAt: string
}

/** Single-use, short-TTL nonce in Redis — consumed on verify so a proof cannot be replayed. */
export async function issueNonce(redis: Redis, nodeId: string): Promise<Nonce> {
  const nonce = randomBytes(32).toString('base64url')
  await redis.set(NONCE_KEY(nodeId), nonce, 'EX', config.INFRA_HANDSHAKE_TTL_SECONDS)
  return { nonce, expiresAt: new Date(Date.now() + config.INFRA_HANDSHAKE_TTL_SECONDS * 1000).toISOString() }
}

export type HandshakeFailure = 'no_credential' | 'credential_expired' | 'nonce_expired' | 'bad_signature'

export interface HandshakeResult {
  ok: boolean
  reason?: HandshakeFailure
  credential?: NodeCredentialRow
}

/**
 * Verify `signature` (base64url Ed25519 over the raw nonce) against the node's live
 * credential. Every failure is audited — an expired credential presenting itself is a
 * security event, not a routine reconnect (P1 acceptance criterion).
 */
export async function verifyHandshake(
  redis: Redis,
  workspaceId: string,
  nodeId: string,
  signature: string,
  ip?: string,
): Promise<HandshakeResult> {
  const fail = async (reason: HandshakeFailure): Promise<HandshakeResult> => {
    await writeAudit({
      workspaceId,
      actorId: null,
      action: 'node.agent_auth_refused',
      resourceType: 'node',
      resourceId: nodeId,
      metadata: { reason },
      ip,
    }).catch(() => {})
    return { ok: false, reason }
  }

  const credential = await activeCredential(nodeId)
  if (!credential) return fail('no_credential')
  if (Date.parse(credential.expiresAt) < Date.now()) return fail('credential_expired')

  const nonce = await redis.getdel(NONCE_KEY(nodeId))
  if (!nonce) return fail('nonce_expired')

  let verified = false
  try {
    verified = edVerify(
      null,
      Buffer.from(nonce, 'utf8'),
      createPublicKey(credential.publicKey),
      Buffer.from(signature, 'base64url'),
    )
  } catch {
    verified = false
  }
  if (!verified) return fail('bad_signature')

  await db
    .update(infraNodeCredentials)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(infraNodeCredentials.id, credential.id))
  return { ok: true, credential }
}

// ---- self-test (DATADOG_IMPLT_2 O5) --------------------------------------------------------------

/** What the agent signs to prove its credential: the node id and a fresh timestamp. */
export const selftestMessage = (nodeId: string, ts: string): string => `ibrahim-selftest:${nodeId}:${ts}`

const SELFTEST_SKEW_MS = 120_000

export type SelftestFailure = 'stale' | 'no_credential' | 'bad_signature'

/**
 * The check a freshly downloaded agent binary runs before it may replace the one that works:
 * the state file's token authenticated the request, and this proves the private key beside it
 * still matches the node's live credential. Read-only and harmless to replay, so a timestamp
 * window is enough — it spends no nonce the running agent's socket handshake might need.
 *
 * An EXPIRED (but unrevoked) credential passes. The question here is "is this the node's key",
 * not "may it open a socket", and expiry is no barrier to the agent token in any case —
 * POST /infra/agent/credential replaces the credential on the token alone. Refusing it made
 * every host whose credential had lapsed impossible to upgrade, including onto the build that
 * renews it; the upgraded agent rotates on its first heartbeat. Revoked keys still fail.
 */
export async function verifySelftestProof(
  nodeId: string,
  ts: string,
  signature: string,
): Promise<{ ok: true; credential: NodeCredentialRow } | { ok: false; reason: SelftestFailure }> {
  if (Math.abs(Date.now() - Date.parse(ts)) > SELFTEST_SKEW_MS) return { ok: false, reason: 'stale' }
  const credential = await activeCredential(nodeId)
  if (!credential) return { ok: false, reason: 'no_credential' }
  try {
    const ok = edVerify(
      null,
      Buffer.from(selftestMessage(nodeId, ts), 'utf8'),
      createPublicKey(credential.publicKey),
      Buffer.from(signature, 'base64url'),
    )
    return ok ? { ok: true, credential } : { ok: false, reason: 'bad_signature' }
  } catch {
    return { ok: false, reason: 'bad_signature' }
  }
}
