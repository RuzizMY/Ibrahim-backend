import { createHash } from 'node:crypto'
import { SignJWT, importPKCS8 } from 'jose'
import { AppError, errors } from '../../lib/errors.js'
import { loadSource, loadSourceSecrets } from './service.js'

/**
 * Google service-account auth, and the one place a Google API call is made.
 *
 * The credential is a service-account key on a `google_drive` connector, in the
 * vault — the same store every other connector's secret lives in, so there is
 * no second credential home and no OAuth redirect to babysit. What that buys is
 * the property a scheduled dashboard actually needs: a token can be minted at
 * 3am with nobody to consent, because consent was the file being SHARED with
 * the service account's address, once, by a human.
 *
 * It also bounds the blast radius by construction. A service account starts
 * with access to NOTHING; it sees exactly the files somebody shared with it,
 * which is a narrower grant than `drive.readonly` on a person's whole Drive.
 */

export interface GoogleServiceAccount {
  clientEmail: string
  privateKey: string
  tokenUri: string
  projectId?: string
}

/** Read-only, and both halves are needed: a native Sheet is read through the Sheets API. */
export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/spreadsheets.readonly',
]

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const GOOGLE_TIMEOUT_MS = 20_000

/**
 * The pasted JSON key, validated. Only the three fields we use are read — a key
 * file carries more, and none of the rest is ours to care about.
 */
export function parseServiceAccount(raw: string): GoogleServiceAccount {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw errors.badRequest(
      'invalid_service_account',
      'the service account key must be the JSON file Google issued, pasted whole',
    )
  }
  const obj = parsed as Record<string, unknown>
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw errors.badRequest('invalid_service_account', 'the service account key is not a JSON object')
  }
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email : ''
  const privateKey = typeof obj.private_key === 'string' ? obj.private_key : ''
  if (!clientEmail || !privateKey) {
    throw errors.badRequest(
      'invalid_service_account',
      'the key needs "client_email" and "private_key" — an OAuth client secret is a different file',
    )
  }
  if (!privateKey.includes('BEGIN PRIVATE KEY')) {
    throw errors.badRequest('invalid_service_account', '"private_key" is not a PKCS#8 PEM key')
  }
  return {
    clientEmail,
    // A key pasted through a form often arrives with its newlines escaped.
    privateKey: privateKey.includes('\\n') ? privateKey.replace(/\\n/g, '\n') : privateKey,
    tokenUri: typeof obj.token_uri === 'string' && obj.token_uri.startsWith('https://') ? obj.token_uri : DEFAULT_TOKEN_URI,
    ...(typeof obj.project_id === 'string' ? { projectId: obj.project_id } : {}),
  }
}

interface TokenEntry {
  token: string
  expiresAt: number
}

const tokens = new Map<string, TokenEntry>()

const tokenCacheKey = (sa: GoogleServiceAccount, scopes: string[]): string =>
  createHash('sha256').update(`${sa.clientEmail}\n${scopes.join(' ')}`).digest('hex')

/** Test seam, and what a rotated key means: forget every minted token. */
export function clearGoogleTokens(): void {
  tokens.clear()
}

/**
 * A bearer token for the service account, cached until a minute before it
 * expires. The assertion is a self-signed JWT — no user, no refresh token, no
 * redirect: the whole flow is one POST.
 */
export async function mintAccessToken(
  sa: GoogleServiceAccount,
  scopes: string[] = GOOGLE_DRIVE_SCOPES,
): Promise<string> {
  const key = tokenCacheKey(sa, scopes)
  const cached = tokens.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.token

  let assertion: string
  try {
    const privateKey = await importPKCS8(sa.privateKey, 'RS256')
    const now = Math.floor(Date.now() / 1000)
    assertion = await new SignJWT({ scope: scopes.join(' ') })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(sa.clientEmail)
      .setSubject(sa.clientEmail)
      .setAudience(sa.tokenUri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey)
  } catch (err) {
    throw errors.badRequest('invalid_service_account', `the key could not sign a token: ${(err as Error).message}`)
  }

  const res = await fetch(sa.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
  })
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  }
  if (!res.ok || !body.access_token) {
    // Google's own words are the useful ones here ("invalid_grant" almost always
    // means the key was deleted or the clock is wrong).
    throw new AppError(
      'google_auth_failed',
      `Google refused the service account: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`,
      res.status === 400 || res.status === 401 ? 400 : 502,
    )
  }
  const ttl = Math.max(60, (body.expires_in ?? 3600) - 60)
  tokens.set(key, { token: body.access_token, expiresAt: Date.now() + ttl * 1000 })
  return body.access_token
}

/** A workspace's connector, minted into a token. 404 across a workspace boundary. */
export async function googleDriveToken(workspaceId: string, connectorId: string): Promise<string> {
  const row = await loadSource(workspaceId, connectorId)
  if (row.type !== 'google_drive') {
    throw errors.badRequest('wrong_source_type', `"${row.name}" is a ${row.type} connector, not Google Drive`)
  }
  const secrets = await loadSourceSecrets(row.id)
  if (!secrets.serviceAccountJson) {
    throw new AppError(
      'google_not_configured',
      `the "${row.name}" connector has no service account key — add one under Data Sources`,
      400,
    )
  }
  return mintAccessToken(parseServiceAccount(secrets.serviceAccountJson))
}

/**
 * A Google API GET. The HOST is a constant here and every caller-supplied value
 * arrives as a path segment we validate or a query parameter we encode, which
 * is the same answer object storage gives: no host a caller wrote ever reaches
 * a socket.
 */
export async function googleGet<T>(url: string, token: string, what: string): Promise<T> {
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    redirect: 'follow',
  })
  if (!res.ok) throw googleError(res.status, await res.text().catch(() => ''), what)
  return (await res.json()) as T
}

/** The bytes of a Drive file. Separate from `googleGet` because nothing here is JSON. */
export async function googleGetBytes(url: string, token: string, what: string): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    redirect: 'follow',
  })
  if (!res.ok) throw googleError(res.status, await res.text().catch(() => ''), what)
  return Buffer.from(await res.arrayBuffer())
}

/**
 * Google's 403 and 404 mean the same thing to whoever is looking at the screen
 * — "the service account cannot see it" — and both have one fix, so both say
 * it. Guessing which is which would only hide the sharing step.
 */
function googleError(status: number, body: string, what: string): AppError {
  const detail = extractGoogleMessage(body)
  if (status === 401) return new AppError('google_auth_failed', `Google rejected the service account credential`, 400)
  if (status === 403 || status === 404) {
    return new AppError(
      'google_not_shared',
      `${what} is not visible to this service account — share it with the connector's client_email address` +
        (detail ? ` (Google said: ${detail})` : ''),
      404,
    )
  }
  if (status === 429) return new AppError('google_rate_limited', `Google is rate limiting this workspace`, 429)
  return new AppError('google_unavailable', `Google returned HTTP ${status}${detail ? `: ${detail}` : ''}`, 502)
}

function extractGoogleMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string }
    if (typeof parsed.error === 'string') return parsed.error
    return parsed.error?.message ?? ''
  } catch {
    return ''
  }
}
