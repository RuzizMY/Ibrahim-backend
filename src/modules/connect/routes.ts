import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { gitConnections } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { awsConnectRoutes } from './aws-routes.js'
import { completeCloudAccountConnect, listCloudAccountChoices, requireCloudModule } from './cloud-account-target.js'
import { completeDataSourceConnect, listConnectChoices } from './data-source-target.js'
import { completeGitConnect } from './git-target.js'
import {
  authorizeUrl,
  connectSelfSetup,
  exchangeCode,
  loadRegistration,
  newState,
  pkcePair,
  readMeta,
  type OAuthTokens,
  removeRegistration,
  requestedScopes,
  requireRegistration,
  saveRegistration,
} from './oauth.js'
import { CONNECT_PROVIDERS, connectCallbackUrl, connectProvider, type ConnectProvider } from './providers.js'

/**
 * docs/CONNECT_APPS.md §4 — "Connect with X" for every plain-OAuth provider.
 *
 *  - `GET    /connect/providers`             which providers can connect here, and how to register one
 *  - `PUT    /connect/:provider/app`         owner: register this deployment's OAuth application (self-hosted)
 *  - `DELETE /connect/:provider/app`         owner: forget it (refused while connections depend on it)
 *  - `POST   /connect/:provider/start`       editor: where to send the browser (state + PKCE in Redis)
 *  - `GET    /connect/:provider/callback`    provider → us: check state, exchange the code, store the credential
 *
 * `start` is a POST, not the GET the first draft of §4 sketched: the browser
 * navigation carries no X-Workspace-Id, so the workspace has to be fixed by an
 * API call first and travel in `state`. The callback is a browser navigation
 * from the provider: the user and workspace come from `state`, which must match
 * the session now holding the cookie, and it always ends in a redirect.
 */

const STATE_TTL = 600
const stateKey = (s: string) => `connect:state:${s}`
/**
 * A sign-in that reached more than one thing (Jira: several sites) parks here
 * while the person picks. It holds the tokens, so it is short-lived, single-use,
 * bound to the user, and the choice is re-checked against the provider.
 */
const PICK_TTL = 600
const pickKey = (s: string) => `connect:pick:${s}`

interface PendingPick {
  provider: string
  userId: string
  workspaceId: string
  returnTo?: string
  tokens: OAuthTokens
}

const pickBodySchema = z.object({ choice: z.string().min(1).max(200) }).strict()

interface PendingState {
  provider: string
  userId: string
  workspaceId: string
  returnTo?: string
  verifier: string | null
}

const providerParam = z.object({ provider: z.string().max(40) })

const startBodySchema = z
  .object({
    // a path inside the web app — never an origin, so the redirect cannot leave it
    returnTo: z
      .string()
      .max(300)
      .regex(/^\/(?!\/)[^\s\\]*$/, 'returnTo must be a path')
      .optional(),
  })
  .strict()

const registerBodySchema = z
  .object({
    clientId: z.string().trim().min(1).max(500),
    /** may be left out to keep the stored one (same client id) — Cloudflare shows a secret only once */
    clientSecret: z.string().trim().min(1).max(2000).optional(),
    /** `scopesConfigurable` providers: the scope ids selected on the registered client */
    scopes: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,99}$/i, 'not a scope id'))
      .max(60)
      .optional(),
    /** self-managed GitLab only: https://gitlab.example.com */
    host: z
      .string()
      .trim()
      .url()
      .max(300)
      .refine((u) => /^https?:\/\//i.test(u), 'host must be an http(s) URL')
      .refine((u) => !new URL(u).search && !new URL(u).hash, 'host must not carry a query or fragment')
      .optional(),
  })
  .strict()

const callbackQuerySchema = z.object({
  code: z.string().max(2000).optional(),
  state: z.string().max(100).optional(),
  error: z.string().max(100).optional(),
})

function withParams(path: string, params: Record<string, string>): string {
  const sep = path.includes('?') ? '&' : '?'
  return `${webUrl()}${path}${sep}${new URLSearchParams(params).toString()}`
}

const sessionUser = (req: FastifyRequest): string | null => (req.auth?.kind === 'session' ? req.auth.userId : null)

const errorCode = (err: unknown): string => (err instanceof AppError ? err.code : 'connect_failed')

function requireProvider(raw: unknown): ConnectProvider {
  const { provider } = providerParam.parse(raw)
  const p = connectProvider(provider)
  if (!p) throw errors.notFound('connect provider', provider)
  return p
}

/** Credentials whose refresh depends on this provider's registration. */
async function connectionsUsing(p: ConnectProvider): Promise<number> {
  // a token that never refreshes does not need the registration after the connect
  if (!p.refreshes) return 0
  if (p.target === 'data_source') {
    if (!p.connectorType) return 0
    const rows = await db.select({ id: dataSources.id }).from(dataSources).where(eq(dataSources.type, p.connectorType))
    let n = 0
    for (const row of rows) {
      const meta = await readMeta('data_source', row.id)
      // a token with no refresh token never goes back to the registration
      if (meta?.provider === p.id && meta.refreshToken) n++
    }
    return n
  }
  if (p.target === 'cloud_account') {
    const rows = await db.select({ id: cloudAccounts.id }).from(cloudAccounts).where(eq(cloudAccounts.provider, p.id))
    let n = 0
    for (const row of rows) {
      const meta = await readMeta('cloud', row.id)
      if (meta?.provider === p.id && meta.refreshToken) n++
    }
    return n
  }
  if (p.id !== 'gitlab' && p.id !== 'bitbucket') return 0
  const gitProvider = p.id
  const rows = await db
    .select({ id: gitConnections.id })
    .from(gitConnections)
    .where(and(eq(gitConnections.provider, gitProvider), eq(gitConnections.authType, 'oauth')))
  let n = 0
  for (const row of rows) {
    const meta = await readMeta('pipeline', row.id)
    if (meta?.provider === p.id && meta.refreshToken) n++
  }
  return n
}

export async function connectRoutes(app: FastifyInstance): Promise<void> {
  // core plugin (no module gate): a provider's target decides which module it serves,
  // and both writes here are refused to anything but a signed-in session anyway
  const readGate = [app.requireRole('viewer')]
  const connectGate = [app.requireRole('editor')]
  const ownerGate = [app.requireRole('owner')]

  // AWS is not OAuth: its own routes, registered first so `/connect/aws/*` is never read as a provider id
  await awsConnectRoutes(app)

  app.get('/connect/providers', { preHandler: readGate }, async () => {
    const items = await Promise.all(
      Object.values(CONNECT_PROVIDERS).map(async (p) => {
        const reg = await loadRegistration(p.id)
        const host = reg?.host ?? p.defaultHost()
        return {
          id: p.id,
          label: p.label,
          target: p.target,
          configured: Boolean(reg),
          source: reg?.source ?? null,
          host,
          hostConfigurable: p.hostConfigurable,
          clientId: reg?.clientId ?? null,
          selfSetup: connectSelfSetup(p.id),
          callbackUrl: connectCallbackUrl(p.id),
          registerUrl: p.registerUrl(host),
          registerHint: p.registerHint,
          scopes: requestedScopes(p, reg),
          scopesConfigurable: p.scopesConfigurable ?? false,
          connectorType: p.connectorType ?? null,
        }
      }),
    )
    return { items }
  })

  app.put('/connect/:provider/app', { preHandler: ownerGate }, async (req) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Registering an application needs a signed-in owner, not a token')
    const p = requireProvider(req.params)
    if (!connectSelfSetup(p.id)) {
      throw errors.badRequest('connect_self_setup_off', `This deployment does not register its own ${p.label} application`)
    }
    const body = registerBodySchema.parse(req.body ?? {})
    if (body.host && !p.hostConfigurable) {
      throw errors.badRequest('connect_host_fixed', `${p.label} has one host; leave it out`)
    }
    const host = (body.host ?? p.defaultHost()).replace(/\/+$/, '')
    if (body.scopes && !p.scopesConfigurable) {
      throw errors.badRequest('connect_scopes_fixed', `${p.label} has a fixed scope list; leave it out`)
    }
    const current = await loadRegistration(p.id, true)
    const clientSecret = body.clientSecret ?? (current?.clientId === body.clientId ? current.clientSecret : undefined)
    if (!clientSecret) throw errors.badRequest('connect_secret_required', `The ${p.label} client secret is required`)
    const scopes = body.scopes ?? (current?.clientId === body.clientId ? current.scopes : undefined)
    // a secret rotation is fine; another application or host strands every refresh token
    if (current && (current.clientId !== body.clientId || current.host !== host)) {
      const n = await connectionsUsing(p)
      if (n > 0) {
        throw errors.conflict('connect_app_in_use', `${n} connection(s) were made with the current ${p.label} application; remove them first`, {
          connections: n,
        })
      }
    }
    await saveRegistration({
      provider: p.id,
      clientId: body.clientId,
      clientSecret,
      host,
      ...(scopes?.length ? { scopes } : {}),
      createdAt: new Date().toISOString(),
      createdBy: req.auth.userId,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth.userId,
      action: current ? 'connect_app.update' : 'connect_app.register',
      resourceType: 'connect_app',
      resourceId: p.id,
      metadata: { provider: p.id, host, clientId: body.clientId, ...(scopes?.length ? { scopes } : {}) },
      ip: req.ip,
    })
    return { provider: p.id, configured: true, host, clientId: body.clientId }
  })

  app.delete('/connect/:provider/app', { preHandler: ownerGate }, async (req, reply) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Removing an application needs a signed-in owner, not a token')
    const p = requireProvider(req.params)
    const reg = await loadRegistration(p.id, true)
    if (!reg) throw errors.notFound('connect application', p.id)
    if (reg.source !== 'vault') {
      throw errors.badRequest('connect_app_from_env', 'This application comes from the server environment; remove it there')
    }
    const n = await connectionsUsing(p)
    if (n > 0) {
      throw errors.conflict('connect_app_in_use', `${n} connection(s) still use this ${p.label} application; remove them first`, { connections: n })
    }
    await removeRegistration(p.id)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth.userId,
      action: 'connect_app.remove',
      resourceType: 'connect_app',
      resourceId: p.id,
      metadata: { provider: p.id, host: reg.host },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  app.post('/connect/:provider/start', { preHandler: connectGate }, async (req) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Connecting is done in a browser by a signed-in member')
    const p = requireProvider(req.params)
    const reg = await requireRegistration(p.id)
    if (p.target === 'cloud_account') await requireCloudModule(req.workspaceId!, req.auth.userId)
    const body = startBodySchema.parse(req.body ?? {})
    const state = newState()
    const pkce = p.pkce ? pkcePair() : null
    const pending: PendingState = {
      provider: p.id,
      userId: req.auth.userId,
      workspaceId: req.workspaceId!,
      returnTo: body.returnTo,
      verifier: pkce?.verifier ?? null,
    }
    await app.redis.set(stateKey(state), JSON.stringify(pending), 'EX', STATE_TTL)
    return { url: authorizeUrl(p, reg, state, pkce?.challenge ?? null) }
  })

  app.get('/connect/:provider/callback', async (req, reply) => {
    const p = requireProvider(req.params)
    const q = callbackQuerySchema.parse(req.query)
    const settings = '/settings?tab=integrations'
    if (!q.state) return reply.redirect(withParams(settings, { connect_error: 'connect_state_expired', provider: p.id }))

    // single use: taken before anything else can fail
    const raw = await app.redis.getdel(stateKey(q.state))
    let pending: PendingState | null = null
    try {
      pending = raw ? (JSON.parse(raw) as PendingState) : null
    } catch {
      pending = null
    }
    if (!pending || pending.provider !== p.id) {
      return reply.redirect(withParams(settings, { connect_error: 'connect_state_expired', provider: p.id }))
    }
    const back = pending.returnTo ?? settings
    const fail = (code: string) => reply.redirect(withParams(back, { connect_error: code, provider: p.id }))

    const userId = sessionUser(req)
    if (!userId || userId !== pending.userId) return fail('connect_wrong_user')
    // the person said no on the provider's consent screen
    if (q.error) {
      return fail(
        q.error === 'access_denied' ? 'connect_denied' : q.error === 'invalid_scope' ? 'connect_scope_refused' : 'connect_provider_error',
      )
    }
    if (!q.code) return fail('connect_missing_code')

    try {
      await requireMemberRole(pending.workspaceId, userId, 'editor')
      const reg = await requireRegistration(p.id)
      const tokens = await exchangeCode(p, reg, q.code, pending.verifier)
      const ctx = { provider: p, tokens, workspaceId: pending.workspaceId, userId, ip: req.ip }
      if (p.target !== 'git') {
        const done =
          p.target === 'cloud_account' ? await completeCloudAccountConnect({ ...ctx, reg }) : await completeDataSourceConnect({ ...ctx, reg })
        if ('choices' in done) {
          const pick = newState()
          const parked: PendingPick = { provider: p.id, userId, workspaceId: pending.workspaceId, returnTo: pending.returnTo, tokens }
          await app.redis.set(pickKey(pick), JSON.stringify(parked), 'EX', PICK_TTL)
          return reply.redirect(withParams(back, { connect: 'choose', provider: p.id, pick }))
        }
        return reply.redirect(
          withParams(back, {
            connect: done.created ? 'connected' : 'reconnected',
            provider: p.id,
            ...('accountId' in done ? { account: done.accountId } : { source: done.sourceId }),
          }),
        )
      }
      const done = await completeGitConnect({ ...ctx, reg })
      return reply.redirect(
        withParams(back, { connect: done.created ? 'connected' : 'reconnected', provider: p.id, connection: done.connectionId }),
      )
    } catch (err) {
      req.log.warn({ err, provider: p.id }, 'connect callback failed')
      return fail(errorCode(err))
    }
  })

  /** What the parked sign-in can connect. Reading does not use the pick up. */
  app.get('/connect/:provider/pick/:pick', { preHandler: connectGate }, async (req) => {
    const p = requireProvider(req.params)
    const parked = await readPick(req, p)
    // listed again from the provider, never from what Redis remembers
    const choices = p.target === 'cloud_account' ? await listCloudAccountChoices(parked.tokens) : await listConnectChoices(p, parked.tokens)
    if (!choices) throw errors.badRequest('connect_nothing_to_pick', 'Nothing to pick for this provider')
    return { provider: p.id, choices, returnTo: parked.returnTo ?? null }
  })

  /**
   * Connect the picked item. Gone after a success; a choice the provider does not
   * list is refused and the pick stays, so a mistake does not cost a sign-in.
   * Two racing successes land on the same connector (it is matched by identity).
   */
  app.post('/connect/:provider/pick/:pick', { preHandler: connectGate }, async (req) => {
    const p = requireProvider(req.params)
    const { choice } = pickBodySchema.parse(req.body ?? {})
    const parked = await readPick(req, p)
    await requireMemberRole(parked.workspaceId, parked.userId, 'editor')
    const reg = await requireRegistration(p.id)
    const input = {
      provider: p,
      reg,
      tokens: parked.tokens,
      workspaceId: parked.workspaceId,
      userId: parked.userId,
      ip: req.ip,
      choice,
    }
    const done = p.target === 'cloud_account' ? await completeCloudAccountConnect(input) : await completeDataSourceConnect(input)
    if ('choices' in done) throw errors.badRequest('connect_bad_choice', 'Pick one of the listed items')
    await app.redis.del(pickKey((req.params as { pick: string }).pick))
    return {
      provider: p.id,
      sourceId: 'sourceId' in done ? done.sourceId : null,
      accountId: 'accountId' in done ? done.accountId : null,
      created: done.created,
    }
  })

  async function readPick(req: FastifyRequest, p: ConnectProvider): Promise<PendingPick> {
    if (req.auth?.kind !== 'session') throw errors.forbidden('Picking is done in a browser by the person who signed in')
    const { pick } = z.object({ pick: z.string().max(100) }).parse(req.params)
    const raw = await app.redis.get(pickKey(pick))
    let parked: PendingPick | null = null
    try {
      parked = raw ? (JSON.parse(raw) as PendingPick) : null
    } catch {
      parked = null
    }
    // a pick that belongs to somebody else reads exactly like an expired one
    if (!parked || parked.provider !== p.id || parked.userId !== req.auth.userId || parked.workspaceId !== req.workspaceId) {
      throw errors.badRequest('connect_state_expired', 'That sign-in took too long or was already used. Start again.')
    }
    if (p.target === 'git') throw errors.badRequest('connect_nothing_to_pick', 'Nothing to pick for this provider')
    return parked
  }
}
