import { and, eq, sql } from 'drizzle-orm'
import { config as appConfig } from '../../config.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { applySecretWrites, createDataSource, isSlugConflict } from '../data-sources/service.js'
import { storeTokens, type ConnectRegistration, type OAuthTokens } from './oauth.js'
import type { ConnectProvider } from './providers.js'

/**
 * `target: 'data_source'` — turns a finished connect into the SAME connector row
 * its form creates (`dataSources`, secrets in the vault under the row), so every
 * sender, alert channel, workflow action and support reply reads it unchanged.
 *
 * One shape per connector type, because what a provider's token answer carries
 * and what the connector stores are different per provider. Connecting the same
 * thing again (for Slack: the same team and channel) refreshes that row's secrets
 * instead of adding a second connector.
 */

interface Shaped {
  /** what makes two connects "the same connector" — matched against config */
  identity: Record<string, string>
  name: string
  slugBase: string
  config: Record<string, string>
  /** connector secrets the form also writes (Slack's bot token) */
  secrets: Record<string, string>
  /**
   * true = the token is written as `token` + `oauth` (connect/oauth.ts) instead of a
   * form secret, so it is refreshed through the registration if the provider gave
   * it an expiry, and read as stored otherwise
   */
  refreshing?: boolean
}

/** More than one thing the sign-in could connect — the person picks (a Jira site). */
export interface ConnectChoice {
  id: string
  label: string
  detail: string | null
}

type ShapeResult = Shaped | { choices: ConnectChoice[] }

const isChoices = (r: ShapeResult): r is { choices: ConnectChoice[] } => 'choices' in r

async function shapeSlack(t: OAuthTokens): Promise<Shaped> {
  const raw = t.raw as {
    token_type?: string
    team?: { id?: string; name?: string }
    incoming_webhook?: { channel?: string; channel_id?: string; url?: string }
    bot_user_id?: string
  }
  const teamId = raw.team?.id
  const hook = raw.incoming_webhook
  if (raw.token_type !== 'bot' || !teamId) {
    throw new AppError('connect_unexpected_answer', 'Slack did not return a bot token for a team', 424)
  }
  if (!hook?.channel_id || !hook.url) {
    // only happens when the app was registered without the incoming-webhook scope
    throw new AppError('connect_no_channel', 'Slack did not say which channel to post in. Add the incoming-webhook scope to the Slack app.', 424)
  }
  const channelName = (hook.channel ?? hook.channel_id).replace(/^#/, '')
  const teamName = raw.team?.name ?? teamId
  return {
    identity: { teamId, channel: hook.channel_id },
    name: `Slack · #${channelName} (${teamName})`,
    slugBase: `slack-${channelName}`,
    config: {
      channel: hook.channel_id,
      channelName,
      teamId,
      teamName,
      ...(raw.bot_user_id ? { botUserId: raw.bot_user_id } : {}),
      connectedVia: 'oauth',
    },
    secrets: { botToken: t.accessToken, webhookUrl: hook.url },
  }
}

interface AtlassianSite {
  id: string
  url: string
  name: string
  scopes?: string[]
}

/**
 * Jira Cloud: one sign-in reaches every site the person can see, so the site is
 * read from Atlassian (accessible-resources) — never taken from the browser. One
 * site connects straight away; several come back as choices, and the choice must
 * be one of the ids this list returned.
 */
async function shapeJira(t: OAuthTokens, choice?: string, listOnly = false): Promise<ShapeResult> {
  const url = `${appConfig.ATLASSIAN_API_BASE.replace(/\/+$/, '')}/oauth/token/accessible-resources`
  const res = await breakerFetch(
    `connect:${hostOf(url)}`,
    url,
    { headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } },
    15_000,
    { failureThreshold: 5, cooldownMs: 30_000 },
  )
  if (!res.ok) throw new AppError('connect_unexpected_answer', `Atlassian would not list your sites (HTTP ${res.status})`, 424)
  const all = ((await res.json().catch(() => [])) as AtlassianSite[]).filter(
    (r) => r && typeof r.id === 'string' && typeof r.url === 'string' && (r.scopes ?? []).some((sc) => sc.includes('jira')),
  )
  if (all.length === 0) throw new AppError('connect_no_site', 'This Atlassian account cannot reach any Jira Cloud site with the scopes granted', 424)
  if (listOnly) return { choices: all.map((r) => ({ id: r.id, label: r.name, detail: r.url })) }
  const site = choice ? all.find((r) => r.id === choice) : all.length === 1 ? all[0] : undefined
  if (choice && !site) throw new AppError('connect_bad_choice', 'That Jira site is not one this sign-in can reach', 400)
  if (!site) return { choices: all.map((r) => ({ id: r.id, label: r.name, detail: r.url })) }

  const siteUrl = site.url.replace(/\/+$/, '')
  return {
    identity: { cloudId: site.id },
    name: `Jira · ${site.name}`,
    slugBase: `jira-${site.name}`,
    config: { deployment: 'cloud', siteUrl, cloudId: site.id, siteName: site.name, connectedVia: 'oauth' },
    secrets: {},
    refreshing: true,
  }
}

/**
 * Notion: the token is the integration's bot in ONE Notion workspace, reaching
 * only the pages the person picked on Notion's consent screen — so the Notion
 * workspace is the connector's identity, and there is nothing to choose here.
 */
async function shapeNotion(t: OAuthTokens): Promise<Shaped> {
  const raw = t.raw as { workspace_id?: string; workspace_name?: string | null; bot_id?: string }
  if (!raw.workspace_id || !raw.bot_id) {
    throw new AppError('connect_unexpected_answer', 'Notion did not name the workspace or the integration bot', 424)
  }
  const workspaceName = raw.workspace_name?.trim() || 'Notion workspace'
  return {
    identity: { notionWorkspaceId: raw.workspace_id },
    name: `Notion · ${workspaceName}`,
    slugBase: `notion-${workspaceName}`,
    config: { notionWorkspaceId: raw.workspace_id, workspaceName, botId: raw.bot_id, connectedVia: 'oauth' },
    secrets: {},
    refreshing: true,
  }
}

/**
 * ClickUp: one sign-in reaches every workspace the person ticked on ClickUp's
 * screen, and a connector works in one, so several come back as choices — read
 * from ClickUp, never from the browser. `connectedVia` is part of the identity:
 * a connector somebody made with a personal token for the same workspace keeps
 * acting as that person instead of being taken over by this sign-in.
 */
async function shapeClickUp(t: OAuthTokens, choice?: string, listOnly = false): Promise<ShapeResult> {
  const url = `${appConfig.CLICKUP_API_BASE.replace(/\/+$/, '')}/team`
  const res = await breakerFetch(
    `connect:${hostOf(url)}`,
    url,
    { headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } },
    15_000,
    { failureThreshold: 5, cooldownMs: 30_000 },
  )
  if (!res.ok) throw new AppError('connect_unexpected_answer', `ClickUp would not list your workspaces (HTTP ${res.status})`, 424)
  const body = (await res.json().catch(() => null)) as { teams?: Array<{ id?: unknown; name?: unknown }> } | null
  const teams = (Array.isArray(body?.teams) ? body.teams : [])
    .map((w) => ({ id: String(w?.id ?? ''), name: String(w?.name ?? '').trim() }))
    .filter((w) => /^\d{1,30}$/.test(w.id))
    .map((w) => ({ id: w.id, name: w.name || `workspace ${w.id}` }))
  if (teams.length === 0) throw new AppError('connect_no_workspace', 'This sign-in was not given any ClickUp workspace', 424)
  const choices = () => ({ choices: teams.map((w) => ({ id: w.id, label: w.name, detail: `Workspace ${w.id}` })) })
  if (listOnly) return choices()
  const team = choice ? teams.find((w) => w.id === choice) : teams.length === 1 ? teams[0] : undefined
  if (choice && !team) throw new AppError('connect_bad_choice', 'That ClickUp workspace is not one this sign-in can reach', 400)
  if (!team) return choices()
  return {
    identity: { teamId: team.id, connectedVia: 'oauth' },
    name: `ClickUp · ${team.name}`,
    slugBase: `clickup-${team.name}`,
    config: { teamId: team.id, workspaceName: team.name, connectedVia: 'oauth' },
    secrets: {},
    refreshing: true,
  }
}

const SHAPERS: Record<string, (t: OAuthTokens, choice?: string, listOnly?: boolean) => Promise<ShapeResult>> = {
  slack: shapeSlack,
  jira: shapeJira,
  notion: shapeNotion,
  clickup: shapeClickUp,
}

/** What a parked sign-in could connect — a read, never a write. Null = nothing to choose between. */
export async function listConnectChoices(p: ConnectProvider, tokens: OAuthTokens): Promise<ConnectChoice[] | null> {
  const shape = p.connectorType ? SHAPERS[p.connectorType] : undefined
  if (!shape) return null
  const r = await shape(tokens, undefined, true)
  return isChoices(r) ? r.choices : null
}

async function uniqueSlug(workspaceId: string, base: string): Promise<string> {
  const root = slugify(base) || 'connector'
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? root : `${root}-${i + 1}`
    const [hit] = await db
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(and(eq(dataSources.workspaceId, workspaceId), eq(dataSources.slug, candidate)))
      .limit(1)
    if (!hit) return candidate
  }
  return `${root}-${Date.now().toString(36)}`
}

export async function completeDataSourceConnect(input: {
  provider: ConnectProvider
  reg: ConnectRegistration
  tokens: OAuthTokens
  workspaceId: string
  userId: string
  ip: string
  /** the person's pick, when an earlier call answered with choices */
  choice?: string
}): Promise<{ sourceId: string; created: boolean } | { choices: ConnectChoice[] }> {
  const { provider: p, reg, tokens, workspaceId, userId } = input
  const type = p.connectorType
  const shape = type ? SHAPERS[type] : undefined
  if (!type || !shape) throw new AppError('connect_target_missing', `No connector shape for ${p.label}`, 500)
  const result = await shape(tokens, input.choice)
  if (isChoices(result)) return result
  const s = result
  const keepTokens = async (sourceId: string) => {
    if (s.refreshing) await storeTokens({ workspaceId, ownerType: 'data_source', ownerId: sourceId }, p, reg.host, tokens)
  }

  const conds = [eq(dataSources.workspaceId, workspaceId), eq(dataSources.type, type)]
  for (const [k, v] of Object.entries(s.identity)) conds.push(sql`${dataSources.config}->>${k} = ${v}`)
  const [existing] = await db.select({ id: dataSources.id }).from(dataSources).where(and(...conds)).limit(1)

  if (existing) {
    await applySecretWrites(workspaceId, existing.id, s.secrets)
    await db
      .update(dataSources)
      .set({ config: sql`${dataSources.config} || ${JSON.stringify(s.config)}::jsonb`, status: 'unknown', statusMessage: null })
      .where(eq(dataSources.id, existing.id))
    await keepTokens(existing.id)
    await writeAudit({
      workspaceId,
      actorId: userId,
      action: 'connector.reconnect',
      resourceType: 'data_source',
      resourceId: existing.id,
      metadata: { type, via: 'connect', ...s.identity },
      ip: input.ip,
    })
    return { sourceId: existing.id, created: false }
  }

  // two connects racing for the same slug: the loser takes the next one
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const row = await createDataSource({
        workspaceId,
        actorId: userId,
        ip: input.ip,
        slug: await uniqueSlug(workspaceId, s.slugBase),
        name: s.name,
        type,
        config: s.config,
        secrets: s.secrets,
      })
      await keepTokens(row.id)
      return { sourceId: row.id, created: true }
    } catch (err) {
      if (!(isSlugConflict(err) || (err instanceof AppError && err.code === 'slug_taken'))) throw err
    }
  }
  throw new AppError('slug_taken', 'Could not pick a free name for the connector', 409)
}
