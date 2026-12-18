import { isIP } from 'node:net'
import { eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { projects } from '../../db/schema/pipelines.js'
import { AppError } from '../../lib/errors.js'
import type { ExistingWebhook, GitProviderDriver } from './providers.js'
import { githubAppWebhookUrl } from './github-app.js'
import { driverForConnection, loadConnection, type GitConnectionRow, type ProjectRow } from './service.js'

/**
 * The repo webhook as a thing somebody can SEE and retry.
 *
 * Both create paths install the hook best-effort and discard the failure, which
 * is right for them (a project must not fail to exist because a provider said
 * no) and left nobody able to learn why a push builds nothing. This is the
 * other half: read what the provider has, try again on request, and turn the
 * provider's answer into the thing to go and fix.
 */

export const projectWebhookUrl = (provider: string, token: string): string =>
  `${config.PUBLIC_URL}/api/v1/hooks/git/${provider}/${token}`

export interface PublicUrlCheck {
  /** false = a hosted provider cannot deliver here, so installing is pointless */
  ok: boolean
  origin: string
  reason: string | null
}

const privateV4 = (host: string): boolean => {
  const [a, b] = host.split('.').map(Number) as [number, number]
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

/**
 * Whether the provider can reach us at all — judged from the URL alone, with no
 * request made. A self-hosted provider (`baseUrl` set) may well sit on the same
 * private network, so only a hosted one is refused.
 */
export function publicUrlCheck(publicUrl: string, selfHostedProvider: boolean): PublicUrlCheck {
  let host = ''
  try {
    host = new URL(publicUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return { ok: false, origin: publicUrl, reason: `PUBLIC_URL is not a URL: "${publicUrl}"` }
  }
  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    (isIP(host) === 4 && privateV4(host)) ||
    (isIP(host) === 6 && /^(fc|fd|fe80)/.test(host))
  if (!local || selfHostedProvider) return { ok: true, origin: publicUrl, reason: null }
  return {
    ok: false,
    origin: publicUrl,
    reason: `This server's PUBLIC_URL is ${publicUrl}, which the git provider cannot reach from the internet. Set PUBLIC_URL to the API's public https address and restart.`,
  }
}

const providerMessage = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; errors?: Array<{ message?: unknown }>; error?: { message?: unknown } }
    const parts = [parsed.message, ...(parsed.errors ?? []).map((e) => e?.message), parsed.error?.message]
    return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' — ')
  } catch {
    return body.trim()
  }
}

/** The provider's refusal, as what to do about it. Never the token, never a header. */
export function explainWebhookError(provider: string, err: unknown): string {
  if (!(err instanceof AppError) || err.code !== 'git_provider_error') {
    return `Could not reach ${provider}: ${(err as Error)?.message ?? 'unknown error'}`
  }
  const status = Number(err.details?.status)
  const said = providerMessage(String(err.details?.body ?? ''))
  const tail = said ? ` (${provider} said: ${said.slice(0, 200)})` : ''
  if (status === 401) return `The stored token was rejected — it expired or was revoked. Reconnect ${provider} in Settings → Git.${tail}`
  if (status === 403 && /saml|sso/i.test(said)) {
    return `The token is not authorized for this organization's single sign-on. Authorize it for the organization, then try again.${tail}`
  }
  if (status === 403) {
    return `The token may not manage webhooks on this repository. It needs webhook write permission (GitHub: admin:repo_hook or "Webhooks: read and write").${tail}`
  }
  if (status === 404) {
    return `${provider} answered "not found". Either the repository was renamed or removed, or the token's account is not an admin of it — managing webhooks needs admin access.${tail}`
  }
  if (status === 422 && /reachable|not supported|localhost|invalid url/i.test(said)) {
    return `${provider} refused the webhook address because it cannot reach it. Check PUBLIC_URL on this server.${tail}`
  }
  return `${provider} answered ${Number.isFinite(status) ? status : 'an error'}.${tail}`
}

export interface WebhookStatus {
  url: string
  /** null = the provider would not say, which is not the same as "missing" */
  installed: boolean | null
  hookId: string | null
  active: boolean | null
  lastDelivery: ExistingWebhook['lastDelivery']
  publicUrl: PublicUrlCheck
  /** why it is not installed, or why we could not find out */
  reason: string | null
}

async function persistHookId(project: ProjectRow, hookId: string | null): Promise<void> {
  if (project.providerWebhookId === hookId) return
  await db.update(projects).set({ providerWebhookId: hookId }).where(eq(projects.id, project.id))
}

/** What the provider has right now. Reads only — the stored id is corrected, nothing is created. */
export async function readWebhookStatus(
  project: ProjectRow,
  conn: GitConnectionRow,
  driver: GitProviderDriver,
): Promise<WebhookStatus> {
  const publicUrl = publicUrlCheck(config.PUBLIC_URL, Boolean(conn.baseUrl))
  // the GitHub App's own webhook covers every repository it is installed on
  if (conn.authType === 'app') {
    return { url: githubAppWebhookUrl(), installed: true, hookId: null, active: true, lastDelivery: null, publicUrl, reason: publicUrl.reason }
  }
  const url = projectWebhookUrl(conn.provider, project.webhookToken)
  const base = { url, publicUrl, hookId: null, active: null, lastDelivery: null }
  try {
    const hook = await driver.findWebhook(project.repo, url)
    await persistHookId(project, hook?.id ?? null)
    if (!hook) return { ...base, installed: false, reason: publicUrl.reason }
    return { ...base, installed: true, hookId: hook.id, active: hook.active, lastDelivery: hook.lastDelivery, reason: null }
  } catch (err) {
    return { ...base, installed: null, reason: explainWebhookError(conn.provider, err) }
  }
}

/**
 * Install the hook, or adopt the one already there. Never throws for a provider
 * refusal: the caller is a button, and the refusal is its answer.
 */
export async function installProjectWebhook(
  project: ProjectRow,
  conn: GitConnectionRow,
  driver: GitProviderDriver,
): Promise<WebhookStatus> {
  const current = await readWebhookStatus(project, conn, driver)
  // already there, unreadable (creating blind could add a duplicate), or
  // undeliverable — none of these is improved by a create call
  if (current.installed !== false || !current.publicUrl.ok) return current
  try {
    const hook = await driver.createWebhook(project.repo, current.url, project.webhookToken)
    await persistHookId(project, hook.id)
    return { ...current, installed: true, hookId: hook.id, active: true, reason: null }
  } catch (err) {
    return { ...current, reason: explainWebhookError(conn.provider, err) }
  }
}

export async function webhookStatusFor(project: ProjectRow, install: boolean): Promise<WebhookStatus> {
  const conn = await loadConnection(project.workspaceId, project.gitConnectionId)
  const driver = await driverForConnection(conn)
  return install ? installProjectWebhook(project, conn, driver) : readWebhookStatus(project, conn, driver)
}

/**
 * Whether a classic token's scopes cover webhooks. null = the provider does not
 * report scopes for this kind of token (fine-grained PAT, GitLab, Bitbucket), so
 * the only honest answer is to try.
 */
export function canManageHooks(provider: string, scopes: string[]): boolean | null {
  if (provider !== 'github' || scopes.length === 0) return null
  return scopes.some((s) => s === 'repo' || s === 'admin:repo_hook' || s === 'write:repo_hook')
}
