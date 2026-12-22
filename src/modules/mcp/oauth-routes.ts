import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { config, webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { apiTokens, workspaceMembers, workspaces } from '../../db/schema/auth.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { hashToken, newApiToken } from '../../plugins/auth.js'

const CODE_TTL_SECONDS = 5 * 60
const OAUTH_SCOPES = ['read:*', 'write:assistant'] as const

type OAuthScope = (typeof OAUTH_SCOPES)[number]

const origin = () => config.PUBLIC_URL.replace(/\/$/, '')
const mcpResource = () => `${origin()}/api/v1/mcp`
const authServer = () => origin()
const metadataUrl = () => `${origin()}/.well-known/oauth-protected-resource`
const publicPathPrefix = () => {
  try {
    const path = new URL(origin()).pathname.replace(/\/$/, '')
    return path === '/' ? '' : path
  } catch {
    return ''
  }
}
const publicPath = (path: string) => `${publicPathPrefix()}${path}`

const oauthError = (error: string, description: string, statusCode = 400) => ({
  error,
  error_description: description,
  statusCode,
})

function fixedEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function parseScopes(raw: string | undefined): OAuthScope[] {
  const requested = (raw ?? 'read:*').split(/\s+/).filter(Boolean)
  const scopes = requested.filter((scope): scope is OAuthScope => (OAUTH_SCOPES as readonly string[]).includes(scope))
  return scopes.length > 0 ? [...new Set(scopes)] : ['read:*']
}

function verifyPkce(verifier: string, challenge: string): boolean {
  const expected = createHash('sha256').update(verifier).digest('base64url')
  return fixedEqual(expected, challenge)
}

function isAllowedRedirectUri(uri: string): boolean {
  if (config.MCP_OAUTH_REDIRECT_URIS.includes(uri)) return true
  try {
    const url = new URL(uri)
    return url.protocol === 'https:' && url.hostname === 'chatgpt.com' && url.pathname.startsWith('/connector/oauth/')
  } catch {
    return false
  }
}

function form(body: unknown): URLSearchParams {
  if (body instanceof URLSearchParams) return body
  if (typeof body === 'string') return new URLSearchParams(body)
  if (body && typeof body === 'object') {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === 'string') params.set(key, value)
    }
    return params
  }
  return new URLSearchParams()
}

async function firstWorkspaceFor(userId: string, requested?: string | null): Promise<{ id: string; name: string }> {
  const conds = [eq(workspaceMembers.userId, userId)]
  if (requested) conds.push(eq(workspaceMembers.workspaceId, requested))
  const [row] = await db
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(...conds))
    .limit(1)
  if (!row) throw errors.notFound('workspace')
  return row
}

function redirectWithError(redirectUri: string, state: string | null, error: string, description: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error)
  url.searchParams.set('error_description', description)
  if (state) url.searchParams.set('state', state)
  return url.toString()
}

function approvePage(args: {
  clientId: string
  redirectUri: string
  state: string | null
  scope: string
  codeChallenge: string
  resource: string
  workspaceId: string
  workspaceName: string
}) {
  const hidden = Object.entries({
    response_type: 'code',
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    state: args.state ?? '',
    scope: args.scope,
    code_challenge: args.codeChallenge,
    code_challenge_method: 'S256',
    resource: args.resource,
    workspace_id: args.workspaceId,
    consent: 'approve',
  })
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v).replace(/"/g, '&quot;')}" />`)
    .join('\n')
  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Authorize Ibrahim MCP</title></head>
  <body style="font-family: system-ui, sans-serif; max-width: 560px; margin: 48px auto; line-height: 1.5;">
    <h1>Authorize Ibrahim MCP</h1>
    <p>Allow this connector to use Ibrahim assistant tools in <strong>${args.workspaceName}</strong>.</p>
    <p>Requested scopes: <code>${args.scope}</code></p>
    <p>Write tools create approval requests. They do not change anything until approved in Ibrahim.</p>
    <form method="post" action="${publicPath('/oauth/authorize')}">${hidden}<button type="submit" style="padding: 8px 14px;">Allow</button></form>
  </body>
</html>`
}

export async function mcpOAuthRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)))
  })

  const protectedResourceMetadata = async () => ({
    resource: mcpResource(),
    authorization_servers: [authServer()],
    scopes_supported: OAUTH_SCOPES,
    resource_documentation: `${webUrl()}/docs#mcp-connections`,
  })

  const authorizationServerMetadata = async () => ({
    issuer: authServer(),
    authorization_endpoint: `${origin()}/oauth/authorize`,
    token_endpoint: `${origin()}/oauth/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: OAUTH_SCOPES,
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  })

  const get = (path: string, handler: () => Promise<Record<string, unknown>>) => {
    app.get(path, handler)
    const prefixed = publicPath(path)
    if (prefixed !== path) app.get(prefixed, handler)
  }

  get('/.well-known/oauth-protected-resource', protectedResourceMetadata)
  get('/.well-known/oauth-protected-resource/api/v1/mcp', protectedResourceMetadata)
  get('/.well-known/oauth-authorization-server', authorizationServerMetadata)
  get('/.well-known/openid-configuration', authorizationServerMetadata)

  const authorizeGet = async (req: FastifyRequest, reply: FastifyReply) => {
    const query = req.query as Record<string, string | undefined>
    const redirectUri = query.redirect_uri ?? ''
    const state = query.state ?? null
    if (!req.auth) {
      const back = `${origin()}${req.url}`
      return reply.redirect(`${webUrl()}/login?redirect=${encodeURIComponent(back)}`)
    }
    if (query.response_type !== 'code') throw errors.badRequest('invalid_request', 'response_type must be code')
    if (query.client_id !== config.MCP_OAUTH_CLIENT_ID) {
      return reply.redirect(redirectWithError(redirectUri, state, 'unauthorized_client', 'Unknown OAuth client'))
    }
    if (!isAllowedRedirectUri(redirectUri)) {
      throw errors.badRequest('invalid_redirect_uri', 'redirect_uri is not allowed')
    }
    if (query.code_challenge_method !== 'S256' || !query.code_challenge) {
      return reply.redirect(redirectWithError(redirectUri, state, 'invalid_request', 'S256 PKCE is required'))
    }
    const workspace = await firstWorkspaceFor(req.auth.userId, query.workspace_id)
    const scope = parseScopes(query.scope).join(' ')
    return reply.type('text/html').send(
      approvePage({
        clientId: query.client_id,
        redirectUri,
        state,
        scope,
        codeChallenge: query.code_challenge,
        resource: query.resource || mcpResource(),
        workspaceId: workspace.id,
        workspaceName: workspace.name,
      }),
    )
  }
  app.get('/oauth/authorize', authorizeGet)
  if (publicPath('/oauth/authorize') !== '/oauth/authorize') app.get(publicPath('/oauth/authorize'), authorizeGet)

  const authorizePost = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.auth) throw errors.unauthorized()
    const body = req.body as Record<string, string | undefined>
    const redirectUri = body.redirect_uri ?? ''
    const state = body.state || null
    if (body.consent !== 'approve') {
      return reply.redirect(redirectWithError(redirectUri, state, 'access_denied', 'The user denied access'))
    }
    if (body.client_id !== config.MCP_OAUTH_CLIENT_ID) {
      return reply.redirect(redirectWithError(redirectUri, state, 'unauthorized_client', 'Unknown OAuth client'))
    }
    if (!isAllowedRedirectUri(redirectUri)) {
      throw errors.badRequest('invalid_redirect_uri', 'redirect_uri is not allowed')
    }
    const workspace = await firstWorkspaceFor(req.auth.userId, body.workspace_id)
    const code = randomBytes(32).toString('base64url')
    await app.redis.set(
      `mcp:oauth:code:${code}`,
      JSON.stringify({
        userId: req.auth.userId,
        workspaceId: workspace.id,
        clientId: body.client_id,
        redirectUri,
        scope: parseScopes(body.scope),
        codeChallenge: body.code_challenge,
        resource: body.resource || mcpResource(),
      }),
      'EX',
      CODE_TTL_SECONDS,
    )
    const url = new URL(redirectUri)
    url.searchParams.set('code', code)
    url.searchParams.set('iss', authServer())
    if (state) url.searchParams.set('state', state)
    return reply.redirect(url.toString())
  }
  app.post('/oauth/authorize', authorizePost)
  if (publicPath('/oauth/authorize') !== '/oauth/authorize') app.post(publicPath('/oauth/authorize'), authorizePost)

  const tokenPost = async (req: FastifyRequest, reply: FastifyReply) => {
    const params = form(req.body)
    const auth = req.headers.authorization
    let clientId = params.get('client_id') ?? ''
    let clientSecret = params.get('client_secret') ?? ''
    if (auth?.startsWith('Basic ')) {
      const [id, secret] = Buffer.from(auth.slice('Basic '.length), 'base64').toString('utf8').split(':')
      clientId = decodeURIComponent(id ?? '')
      clientSecret = decodeURIComponent(secret ?? '')
    }
    if (clientId !== config.MCP_OAUTH_CLIENT_ID || !fixedEqual(clientSecret, config.MCP_OAUTH_CLIENT_SECRET)) {
      return reply.status(401).send(oauthError('invalid_client', 'Invalid OAuth client credentials', 401))
    }
    if (params.get('grant_type') !== 'authorization_code') {
      return reply.status(400).send(oauthError('unsupported_grant_type', 'Only authorization_code is supported'))
    }
    const code = params.get('code') ?? ''
    const raw = await app.redis.get(`mcp:oauth:code:${code}`)
    if (!raw) return reply.status(400).send(oauthError('invalid_grant', 'Authorization code is invalid or expired'))
    await app.redis.del(`mcp:oauth:code:${code}`)
    const stored = JSON.parse(raw) as {
      userId: string
      workspaceId: string
      clientId: string
      redirectUri: string
      scope: OAuthScope[]
      codeChallenge: string
      resource: string
    }
    if (stored.clientId !== clientId || stored.redirectUri !== params.get('redirect_uri')) {
      return reply.status(400).send(oauthError('invalid_grant', 'Authorization code was issued to another client'))
    }
    if (!verifyPkce(params.get('code_verifier') ?? '', stored.codeChallenge)) {
      return reply.status(400).send(oauthError('invalid_grant', 'PKCE verification failed'))
    }

    const token = newApiToken()
    const [row] = await db
      .insert(apiTokens)
      .values({
        workspaceId: stored.workspaceId,
        userId: stored.userId,
        name: 'ChatGPT MCP',
        tokenHash: hashToken(token),
        scopes: stored.scope,
        expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      })
      .returning({ id: apiTokens.id })
    await writeAudit({
      workspaceId: stored.workspaceId,
      actorId: stored.userId,
      action: 'mcp.oauth.token',
      resourceType: 'api_token',
      resourceId: row?.id,
      metadata: { clientId, scopes: stored.scope, resource: stored.resource },
      ip: req.ip,
    })
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_in: 30 * 24 * 3600,
      scope: stored.scope.join(' '),
    }
  }
  app.post('/oauth/token', tokenPost)
  if (publicPath('/oauth/token') !== '/oauth/token') app.post(publicPath('/oauth/token'), tokenPost)
}
