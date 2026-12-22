import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { ALL_TOOLS, ASSISTANT_TOOLS } from '../src/modules/assistant/tools.js'

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `mcp-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, workspaceId: body.workspaces[0].id }
}

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

let owner: Actor
let apiToken: string

/** Every page of `tools/list`, as the sorted names a client would end up holding. */
async function listAllToolNames(headers: Record<string, string>): Promise<string[]> {
  const names: string[] = []
  let cursor: string | undefined
  for (let i = 0; i < 20; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers,
      payload: { jsonrpc: '2.0', id: 'all', method: 'tools/list', params: cursor ? { cursor } : {} },
    })
    expect(res.statusCode).toBe(200)
    const result = res.json().result
    for (const tool of result.tools) names.push(tool.name)
    cursor = result.nextCursor
    if (!cursor) break
  }
  return names.sort()
}

const sortedNames = (tools: Array<{ name: string }>): string[] => tools.map((tool) => tool.name).sort()

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  const token = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/api-tokens',
      payload: { name: 'mcp-token', scopes: ['read:*', 'write:assistant'] },
    }),
  )
  expect(token.statusCode).toBe(201)
  apiToken = token.json().token
})

afterAll(async () => {
  await app.close()
  await closeDb()
})

describe('remote MCP endpoint', () => {
  it('advertises OAuth metadata with S256 PKCE support', async () => {
    const authz = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })
    expect(authz.statusCode).toBe(200)
    expect(authz.json()).toMatchObject({
      issuer: 'http://localhost:3000',
      authorization_endpoint: 'http://localhost:3000/oauth/authorize',
      token_endpoint: 'http://localhost:3000/oauth/token',
      code_challenge_methods_supported: ['S256'],
    })

    const oidc = await app.inject({ method: 'GET', url: '/.well-known/openid-configuration' })
    expect(oidc.statusCode).toBe(200)
    expect(oidc.json().code_challenge_methods_supported).toContain('S256')

    const resource = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/api/v1/mcp' })
    expect(resource.statusCode).toBe(200)
    expect(resource.json().authorization_servers).toContain('http://localhost:3000')
  })

  it('requires normal workspace authentication', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    expect(res.statusCode).toBe(401)
  })

  it('answers initialize with protocol capabilities', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/mcp',
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ibrahim-service' },
      },
    })
  })

  it('lists role-available assistant tools using MCP tool shape', async () => {
    let cursor: string | undefined
    const names = new Set<string>()
    for (let i = 0; i < 5; i++) {
      const res = await app.inject(
        asActor(owner, {
          method: 'POST',
          url: '/api/v1/mcp',
          payload: { jsonrpc: '2.0', id: 'tools', method: 'tools/list', params: cursor ? { cursor } : {} },
        }),
      )
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.id).toBe('tools')
      expect(body.result.tools.length).toBeGreaterThan(0)
      expect(body.result.tools[0]).toEqual(
        expect.objectContaining({
          name: expect.any(String),
          description: expect.any(String),
          inputSchema: expect.objectContaining({ type: 'object' }),
          annotations: expect.objectContaining({ readOnlyHint: expect.any(Boolean) }),
        }),
      )
      for (const tool of body.result.tools) names.add(tool.name)
      cursor = body.result.nextCursor
      if (!cursor) break
    }
    expect(names.has('listModels')).toBe(true)
    expect(names.has('createDashboard')).toBe(true)
  })

  it('exposes every tool the assistant registry holds, with nothing missing or extra', async () => {
    const session = await listAllToolNames({ cookie: owner.cookie, 'x-workspace-id': owner.workspaceId })
    expect(session).toEqual(sortedNames(ALL_TOOLS))

    const token = await listAllToolNames({ authorization: `Bearer ${apiToken}` })
    expect(token).toEqual(sortedNames(ALL_TOOLS))
  })

  it('offers a token without write:assistant the read tools only', async () => {
    const created = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/api-tokens',
        payload: { name: 'mcp-read-token', scopes: ['read:*'] },
      }),
    )
    expect(created.statusCode).toBe(201)
    const names = await listAllToolNames({ authorization: `Bearer ${created.json().token}` })
    expect(names).toEqual(sortedNames(ASSISTANT_TOOLS))
  })

  it('can infer workspace from a bearer API token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { jsonrpc: '2.0', id: 'token-tools', method: 'tools/list', params: {} },
    })
    expect(res.statusCode).toBe(200)
    const names = new Set(res.json().result.tools.map((tool: { name: string }) => tool.name))
    expect(names.has('listModels')).toBe(true)
  })

  it('issues OAuth access tokens for ChatGPT-style MCP clients', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const redirectUri = 'http://localhost:9999/callback'
    const authorize = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/oauth/authorize',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          response_type: 'code',
          client_id: 'ibrahim-mcp-dev',
          redirect_uri: redirectUri,
          state: 'state-1',
          scope: 'read:* write:assistant',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource: 'http://localhost:3000/api/v1/mcp',
          workspace_id: owner.workspaceId,
          consent: 'approve',
        }).toString(),
      }),
    )
    expect(authorize.statusCode).toBe(302)
    const location = new URL(authorize.headers.location as string)
    expect(location.origin + location.pathname).toBe(redirectUri)
    expect(location.searchParams.get('state')).toBe('state-1')
    const code = location.searchParams.get('code')
    expect(code).toEqual(expect.any(String))

    const token = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'ibrahim-mcp-dev',
        client_secret: 'dev-mcp-secret-change-me',
        redirect_uri: redirectUri,
        code: code!,
        code_verifier: verifier,
      }).toString(),
    })
    expect(token.statusCode).toBe(200)
    const accessToken = token.json().access_token
    expect(accessToken).toMatch(/^ibr_/)

    const tools = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { jsonrpc: '2.0', id: 'oauth-tools', method: 'tools/list', params: {} },
    })
    expect(tools.statusCode).toBe(200)
    expect(tools.json().result.tools.length).toBeGreaterThan(0)
  })

  it('allows ChatGPT callback-id redirect URLs without pre-registering every one', async () => {
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const redirectUri = 'https://chatgpt.com/connector/oauth/callback_abc123'
    const authorize = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/oauth/authorize',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          response_type: 'code',
          client_id: 'ibrahim-mcp-dev',
          redirect_uri: redirectUri,
          state: 'state-2',
          scope: 'read:*',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          workspace_id: owner.workspaceId,
          consent: 'approve',
        }).toString(),
      }),
    )
    expect(authorize.statusCode).toBe(302)
    const location = new URL(authorize.headers.location as string)
    expect(location.origin + location.pathname).toBe(redirectUri)
    expect(location.searchParams.get('code')).toEqual(expect.any(String))
  })

  it('calls a platform tool and returns MCP text content', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/mcp',
        payload: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'listModels', arguments: { limit: 2 } },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'text', text: expect.any(String) }],
        isError: false,
      },
    })
  })

  it('returns JSON-RPC invalid params for malformed tool calls', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/mcp',
        payload: { jsonrpc: '2.0', id: 'bad', method: 'tools/call', params: { arguments: {} } },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 'bad',
      error: { code: -32602, message: 'Invalid params' },
    })
  })

  it('turns write tool calls into pending assistant action requests', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/mcp',
        payload: {
          jsonrpc: '2.0',
          id: 'write',
          method: 'tools/call',
          params: { name: 'createDashboard', arguments: { name: `MCP dashboard ${run}` } },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.result.isError).toBe(false)
    const proposal = JSON.parse(body.result.content[0].text)
    expect(proposal.status).toBe('requires_approval')
    expect(proposal.actionRequestId).toEqual(expect.any(String))

    const pending = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/action-requests/${proposal.actionRequestId}` }),
    )
    expect(pending.statusCode).toBe(200)
    expect(pending.json()).toMatchObject({
      id: proposal.actionRequestId,
      tool: 'createDashboard',
      status: 'pending',
      risk: 'write',
    })
  })
})
