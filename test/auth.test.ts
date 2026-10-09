import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'

/**
 * Plan 01 acceptance tests — requires local postgres + redis (like plan 00's
 * idempotency test). Uses unique emails per run instead of DB cleanup.
 */

let app: FastifyInstance
const run = Date.now()
const email = (who: string) => `t${run}-${who}@example.com`
const PASSWORD = 'correct-horse-battery'

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: email(who), password: PASSWORD, name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

const asUser = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, ...(opts.headers ?? {}) },
})

let owner: Actor
let viewer: Actor
let editor: Actor

beforeAll(async () => {
  app = await buildApp()
  // scope-guard test routes (§4.3) — plan-01 modules expose no token-scoped
  // endpoints yet, so exercise the guard machinery directly
  app.get('/scoped/alerts', { preHandler: [app.requireAuth, app.requireScope('read:alerts')] }, async () => ({ ok: true }))
  app.get('/scoped/pipelines', { preHandler: [app.requireAuth, app.requireScope('run:pipelines')] }, async () => ({ ok: true }))
  await app.ready()

  owner = await register('owner')
  viewer = await register('viewer')
  editor = await register('editor')
  for (const [actor, role] of [
    [viewer, 'viewer'],
    [editor, 'editor'],
  ] as const) {
    const res = await app.inject(
      asUser(owner, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: email(role), role },
      }),
    )
    expect(res.statusCode).toBe(201)
    void actor
  }
})

afterAll(async () => {
  await app.close()
  await closeDb()
})

describe('register → login → me (§4.1)', () => {
  it('me returns user + personal workspace with role owner', async () => {
    const res = await app.inject(asUser(owner, { method: 'GET', url: '/api/v1/auth/me' }))
    const body = res.json()
    expect(body.user.email).toBe(email('owner'))
    expect(body.workspaces.some((w: any) => w.id === owner.workspaceId && w.role === 'owner')).toBe(true)
  })

  it('login sets a session cookie and writes an audit row', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: email('owner'), password: PASSWORD },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['set-cookie']).toContain('ibrahim_sid=')
  })

  it('wrong password → 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: email('owner'), password: 'wrong-password' },
    })
    expect(res.statusCode).toBe(401)
  })

  it('logout kills the session', async () => {
    const { cookie } = await register('logout')
    const out = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } })
    expect(out.statusCode).toBe(200)
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    expect(me.statusCode).toBe(401)
  })
})

describe('RBAC (§4.2)', () => {
  it('viewer gets 403 insufficient_role on member management', async () => {
    const res = await app.inject(
      asUser(viewer, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: email('editor'), role: 'viewer' },
      }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('insufficient_role')
  })

  it('editor gets 403 on token routes (reveal-class)', async () => {
    const res = await app.inject(
      asUser(editor, {
        method: 'POST',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { name: 'nope', scopes: ['read:*'] },
      }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('admin cannot change roles to/from owner; only owner can', async () => {
    const promote = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${editor.userId}`,
        payload: { role: 'admin' },
      }),
    )
    expect(promote.statusCode).toBe(200)

    const adminGrantsOwner = await app.inject(
      asUser(editor, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
        payload: { role: 'owner' },
      }),
    )
    expect(adminGrantsOwner.statusCode).toBe(403)

    // restore editor for later assertions
    const demote = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${editor.userId}`,
        payload: { role: 'editor' },
      }),
    )
    expect(demote.statusCode).toBe(200)
  })

  it('last owner cannot demote or leave', async () => {
    const demote = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${owner.userId}`,
        payload: { role: 'admin' },
      }),
    )
    expect(demote.statusCode).toBe(409)
    expect(demote.json().error.code).toBe('last_owner')

    const leave = await app.inject(
      asUser(owner, {
        method: 'DELETE',
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${owner.userId}`,
      }),
    )
    expect(leave.statusCode).toBe(409)
  })

  it('cross-workspace access → 404, not 403 (§22.9)', async () => {
    const res = await app.inject(
      asUser(owner, {
        method: 'GET',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': viewer.workspaceId },
      }),
    )
    expect(res.statusCode).toBe(404)
  })
})

describe('API tokens (§4.1/4.3)', () => {
  let tokenId: string
  let plaintext: string

  it('create shows plaintext once; GET lists metadata only', async () => {
    const created = await app.inject(
      asUser(owner, {
        method: 'POST',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { name: 'ci', scopes: ['read:alerts'] },
      }),
    )
    expect(created.statusCode).toBe(201)
    const body = created.json()
    expect(body.token).toMatch(/^ibr_/)
    tokenId = body.id
    plaintext = body.token

    const list = await app.inject(
      asUser(owner, {
        method: 'GET',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': owner.workspaceId },
      }),
    )
    const items = list.json().items
    const item = items.find((t: any) => t.id === tokenId)
    expect(item).toBeDefined()
    expect(item.token).toBeUndefined()
    expect(item.tokenHash).toBeUndefined()
  })

  it('token auth works with matching scope; wrong scope → 403', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/scoped/alerts',
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(ok.statusCode).toBe(200)

    const wrong = await app.inject({
      method: 'GET',
      url: '/scoped/pipelines',
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(wrong.statusCode).toBe(403)
  })

  it('editing scopes applies to the same token on its next call', async () => {
    const edited = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/api-tokens/${tokenId}`,
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { name: 'ci-renamed', scopes: ['run:pipelines'] },
      }),
    )
    expect(edited.statusCode).toBe(200)
    expect(edited.json()).toMatchObject({ id: tokenId, name: 'ci-renamed', scopes: ['run:pipelines'] })
    expect(edited.json().token).toBeUndefined()

    const lost = await app.inject({
      method: 'GET',
      url: '/scoped/alerts',
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(lost.statusCode).toBe(403)
    const gained = await app.inject({
      method: 'GET',
      url: '/scoped/pipelines',
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(gained.statusCode).toBe(200)

    const unknown = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/api-tokens/${tokenId}`,
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { scopes: ['admin:everything'] },
      }),
    )
    expect(unknown.statusCode).toBe(400)

    // a token cannot widen itself — management stays session-only
    const self = await app.inject({
      method: 'PATCH',
      url: `/api/v1/api-tokens/${tokenId}`,
      headers: { authorization: `Bearer ${plaintext}`, 'x-workspace-id': owner.workspaceId },
      payload: { scopes: ['read:*'] },
    })
    expect(self.statusCode).toBe(403)

    const restored = await app.inject(
      asUser(owner, {
        method: 'PATCH',
        url: `/api/v1/api-tokens/${tokenId}`,
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { scopes: ['read:alerts'] },
      }),
    )
    expect(restored.statusCode).toBe(200)
  })

  it('revoked token → 401', async () => {
    const revoked = await app.inject(
      asUser(owner, {
        method: 'DELETE',
        url: `/api/v1/api-tokens/${tokenId}`,
        headers: { 'x-workspace-id': owner.workspaceId },
      }),
    )
    expect(revoked.statusCode).toBe(204)

    const res = await app.inject({
      method: 'GET',
      url: '/scoped/alerts',
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(res.statusCode).toBe(401)
  })

  it('expired token → 401', async () => {
    const created = await app.inject(
      asUser(owner, {
        method: 'POST',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { name: 'expired', scopes: ['read:*'], expiresAt: new Date(run - 60_000).toISOString() },
      }),
    )
    const res = await app.inject({
      method: 'GET',
      url: '/scoped/alerts',
      headers: { authorization: `Bearer ${created.json().token}` },
    })
    expect(res.statusCode).toBe(401)
  })

  it('invalid scope name rejected', async () => {
    const res = await app.inject(
      asUser(owner, {
        method: 'POST',
        url: '/api/v1/api-tokens',
        headers: { 'x-workspace-id': owner.workspaceId },
        payload: { name: 'bad', scopes: ['admin:everything'] },
      }),
    )
    expect(res.statusCode).toBe(400)
  })
})

describe('audit log (§4.5, §22.10)', () => {
  it('rows written for login, role change, token create/revoke', async () => {
    const rows = await db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId)))
    const actions = new Set(rows.map((r) => r.action))
    for (const expected of ['auth.login', 'member.role_change', 'token.create', 'token.revoke']) {
      expect(actions.has(expected), `missing audit action ${expected}`).toBe(true)
    }
  })
})
