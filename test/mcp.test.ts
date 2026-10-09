import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'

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
