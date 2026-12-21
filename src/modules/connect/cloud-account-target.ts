import { and, eq, sql } from 'drizzle-orm'
import { config as appConfig } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { writeAudit } from '../../lib/audit.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError } from '../../lib/errors.js'
import { requiredLevel } from '../../lib/modules.js'
import { invalidateAccountCache } from '../cloudflare/client.js'
import { canUse, getAccess, moduleLevelOf } from '../teams/access.js'
import { moduleRestricted } from '../teams/gate.js'
import type { ConnectChoice } from './data-source-target.js'
import { storeTokens, type ConnectRegistration, type OAuthTokens } from './oauth.js'
import type { ConnectProvider } from './providers.js'

/**
 * `target: 'cloud_account'` — turns a finished connect into the SAME `cloud_accounts`
 * row the credential form creates (Cloudflare §4.6, DigitalOcean §4.8), so /cloudflare,
 * /cloud, app domains and the assistant read it unchanged. The token is stored as `token` + `oauth` (connect/oauth.ts) and
 * `loadAccountSecrets` hands it out, refreshed, under the form's own key `apiToken`.
 */

interface CfAccount {
  id: string
  name: string
}

const MAX_PAGES = 4

/** The Cloudflare accounts this sign-in reaches — read from Cloudflare, never from the browser. */
async function listCloudflareAccounts(t: OAuthTokens): Promise<CfAccount[]> {
  const base = `${appConfig.CLOUDFLARE_API_BASE.replace(/\/+$/, '')}/client/v4/accounts`
  const out: CfAccount[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${base}?per_page=50&page=${page}`
    const res = await breakerFetch(
      `connect:${hostOf(url)}`,
      url,
      { headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } },
      15_000,
      { failureThreshold: 5, cooldownMs: 30_000 },
    )
    const body = (await res.json().catch(() => null)) as {
      success?: boolean
      result?: Array<{ id?: unknown; name?: unknown }>
      result_info?: { total_pages?: number }
    } | null
    if (!res.ok || body?.success === false) {
      throw new AppError('connect_unexpected_answer', `Cloudflare would not list your accounts (HTTP ${res.status})`, 424)
    }
    for (const a of Array.isArray(body?.result) ? body.result : []) {
      const id = String(a?.id ?? '')
      if (/^[0-9a-f]{32}$/i.test(id)) out.push({ id, name: String(a?.name ?? '').trim() || `account ${id.slice(0, 8)}` })
    }
    if (page >= (body?.result_info?.total_pages ?? 1)) break
  }
  return out
}

const toChoices = (accounts: CfAccount[]): ConnectChoice[] =>
  accounts.map((a) => ({ id: a.id, label: a.name, detail: `Account ${a.id}` }))

/**
 * The DigitalOcean team this grant is for. One team per grant (picked on DigitalOcean's
 * consent screen), read from the API with the new token, never from the browser or the
 * token answer's `info`, which the docs show but do not promise.
 */
async function readDigitalOceanTeam(t: OAuthTokens): Promise<{ uuid: string; name: string; email: string }> {
  const url = `${appConfig.DO_API_BASE.replace(/\/+$/, '')}/v2/account`
  const res = await breakerFetch(
    `connect:${hostOf(url)}`,
    url,
    { headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } },
    15_000,
    { failureThreshold: 5, cooldownMs: 30_000 },
  )
  const body = (await res.json().catch(() => null)) as {
    account?: { uuid?: unknown; email?: unknown; team?: { uuid?: unknown; name?: unknown } | null }
  } | null
  if (!res.ok || !body?.account) {
    throw new AppError('connect_unexpected_answer', `DigitalOcean would not read your account (HTTP ${res.status})`, 424)
  }
  const a = body.account
  // an account without a team (older personal accounts) is identified by its own uuid
  const uuid = String(a.team?.uuid ?? a.uuid ?? '')
  if (!/^[0-9a-f-]{8,64}$/i.test(uuid)) throw new AppError('connect_unexpected_answer', 'DigitalOcean answered without a team or account id', 424)
  const email = String(a.email ?? '')
  const name = String(a.team?.name ?? '').trim() || email || `team ${uuid.slice(0, 8)}`
  return { uuid, name, email }
}

export async function listCloudAccountChoices(tokens: OAuthTokens): Promise<ConnectChoice[]> {
  return toChoices(await listCloudflareAccounts(tokens))
}

/** What one provider's sign-in resolves to: the row's identity key, its config and how it is named. */
interface Picked {
  /** config key that identifies the provider-side account, and its value */
  idKey: string
  id: string
  name: string
  config: Record<string, string>
  status: string
  audit: Record<string, unknown>
}

/**
 * The connect routes sit outside every module gate, so a workspace that restricts
 * Cloud would otherwise let any editor add an account through here. Same level the
 * gate asks of `POST /cloud-accounts`.
 */
export async function requireCloudModule(workspaceId: string, userId: string): Promise<void> {
  const need = requiredLevel('cloud', 'POST', '/api/v1/cloud-accounts')
  if (!need) return
  const access = await getAccess(workspaceId, userId)
  if (!canUse(access, 'cloud', need)) throw moduleRestricted('cloud', need, moduleLevelOf(access, 'cloud'))
}

export async function completeCloudAccountConnect(input: {
  provider: ConnectProvider
  reg: ConnectRegistration
  tokens: OAuthTokens
  workspaceId: string
  userId: string
  ip: string
  choice?: string
}): Promise<{ accountId: string; created: boolean } | { choices: ConnectChoice[] }> {
  const { provider: p, reg, tokens, workspaceId, userId } = input
  if (p.id !== 'cloudflare' && p.id !== 'digitalocean') {
    throw new AppError('connect_target_missing', `No cloud account shape for ${p.label}`, 500)
  }
  await requireCloudModule(workspaceId, userId)
  if (!tokens.refreshToken) {
    // it would work until the access token expires and then stop, with nothing on screen saying why
    throw new AppError(
      'connect_no_refresh_token',
      p.id === 'cloudflare'
        ? 'Cloudflare gave no refresh token. Add the Refresh Token grant type to the OAuth client.'
        : `${p.label} gave no refresh token, so the connection would stop working when the access token expires.`,
      424,
    )
  }

  let picked: Picked
  if (p.id === 'digitalocean') {
    const team = await readDigitalOceanTeam(tokens)
    picked = {
      idKey: 'teamUuid',
      id: team.uuid,
      name: team.name,
      config: { teamUuid: team.uuid, teamName: team.name, connectedVia: 'oauth' },
      status: `team ${team.name}`,
      audit: { doTeamUuid: team.uuid },
    }
  } else {
    const accounts = await listCloudflareAccounts(tokens)
    if (accounts.length === 0) throw new AppError('connect_no_account', 'This sign-in was not given any Cloudflare account', 424)
    const cf = input.choice ? accounts.find((a) => a.id === input.choice) : accounts.length === 1 ? accounts[0] : undefined
    if (input.choice && !cf) throw new AppError('connect_bad_choice', 'That Cloudflare account is not one this sign-in can reach', 400)
    if (!cf) return { choices: toChoices(accounts) }
    picked = {
      idKey: 'accountId',
      id: cf.id,
      name: cf.name,
      config: { accountId: cf.id, accountName: cf.name, connectedVia: 'oauth' },
      status: `account ${cf.name}`,
      audit: { cfAccountId: cf.id },
    }
  }

  // `connectedVia` is part of the identity: an account added with a pasted token keeps
  // that token's own permissions instead of being taken over by this sign-in
  const config = picked.config
  const health = { status: 'connected' as const, statusMessage: picked.status, lastCheckedAt: new Date().toISOString() }

  const [existing] = await db
    .select({ id: cloudAccounts.id })
    .from(cloudAccounts)
    .where(
      and(
        eq(cloudAccounts.workspaceId, workspaceId),
        eq(cloudAccounts.provider, p.id),
        sql`${cloudAccounts.config}->>${picked.idKey} = ${picked.id}`,
        sql`${cloudAccounts.config}->>'connectedVia' = 'oauth'`,
      ),
    )
    .limit(1)

  let accountId: string
  if (existing) {
    accountId = existing.id
    await db.update(cloudAccounts).set({ config, ...health }).where(eq(cloudAccounts.id, accountId))
  } else {
    const [row] = await db
      .insert(cloudAccounts)
      .values({ workspaceId, name: `${p.label} · ${picked.name}`.slice(0, 120), provider: p.id, config, createdBy: userId, ...health })
      .returning({ id: cloudAccounts.id })
    accountId = row!.id
  }
  await storeTokens({ workspaceId, ownerType: 'cloud', ownerId: accountId }, p, reg.host, tokens)
  // cached reads and capability probes were made with the previous grant
  if (p.id === 'cloudflare') await invalidateAccountCache(accountId)
  await writeAudit({
    workspaceId,
    actorId: userId,
    action: existing ? 'cloud_account.reconnect' : 'cloud_account.create',
    resourceType: 'cloud_account',
    resourceId: accountId,
    metadata: { provider: p.id, via: 'connect', ...picked.audit, scopes: tokens.scopes },
    ip: input.ip,
  })
  return { accountId, created: !existing }
}
