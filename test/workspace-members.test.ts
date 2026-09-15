import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'

/**
 * Admin-created accounts (a starting password on add) and admin password
 * resets, including the cross-workspace rule: a reset is allowed only when the
 * actor administers every workspace the target belongs to.
 */

let app: FastifyInstance
const run = Date.now()
const email = (who: string) => `m${run}-${who}@example.com`
const PASSWORD = 'correct-horse-battery'

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

async function me(cookie: string) {
  return app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
}

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: email(who), password: PASSWORD, name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const body = (await me(cookie)).json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

async function login(who: string, password: string) {
  return app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: email(who), password } })
}

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, ...(opts.headers ?? {}) },
})

const membersUrl = (a: Actor) => `/api/v1/workspaces/${a.workspaceId}/members`

let owner: Actor
let admin: Actor
let outsider: Actor // owns a workspace of their own, added to owner's as editor
let createdId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  admin = await register('admin')
  outsider = await register('outsider')
  for (const [who, role] of [
    ['admin', 'admin'],
    ['outsider', 'editor'],
  ] as const) {
    const res = await app.inject(as(owner, { method: 'POST', url: membersUrl(owner), payload: { email: email(who), role } }))
    expect(res.statusCode).toBe(201)
  }
})

afterAll(async () => {
  await app.close()
  await closeDb()
})

describe('add member with a starting password', () => {
  it('an unknown email without a password is user_not_found', async () => {
    const res = await app.inject(as(owner, { method: 'POST', url: membersUrl(owner), payload: { email: email('new'), role: 'viewer' } }))
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('user_not_found')
  })

  it('a password without a name is refused', async () => {
    const res = await app.inject(
      as(owner, { method: 'POST', url: membersUrl(owner), payload: { email: email('new'), role: 'viewer', password: PASSWORD } }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('creates the account, which signs in and sees only this workspace', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: membersUrl(owner),
        payload: { email: email('new'), role: 'viewer', name: 'New Person', password: 'starting-pass-1' },
      }),
    )
    expect(res.statusCode).toBe(201)
    expect(res.json().accountCreated).toBe(true)
    createdId = res.json().userId

    const signin = await login('new', 'starting-pass-1')
    expect(signin.statusCode).toBe(200)
    const body = (await me(signin.headers['set-cookie'] as string)).json()
    expect(body.workspaces.map((w: { id: string }) => w.id)).toEqual([owner.workspaceId])
  })

  it('never sets a password on an existing account', async () => {
    const other = await register('existing')
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: membersUrl(owner),
        payload: { email: email('existing'), role: 'viewer', name: 'x', password: 'hijacked-pass-1' },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('account_exists')
    expect((await login('existing', 'hijacked-pass-1')).statusCode).toBe(401)
    expect((await login('existing', PASSWORD)).statusCode).toBe(200)
    void other
  })
})

describe('password reset', () => {
  it('the member list says who can be reset and why not', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: membersUrl(owner) }))
    const byId = new Map(res.json().items.map((m: { userId: string }) => [m.userId, m]))
    expect((byId.get(createdId) as any).passwordReset).toEqual({ allowed: true, reason: null })
    expect((byId.get(outsider.userId) as any).passwordReset.allowed).toBe(false)
    expect((byId.get(owner.userId) as any).passwordReset.allowed).toBe(false)
  })

  it('refuses a member who belongs to a workspace the actor does not administer', async () => {
    const res = await app.inject(
      as(owner, { method: 'POST', url: `${membersUrl(owner)}/${outsider.userId}/password`, payload: { password: 'taken-over-1' } }),
    )
    expect(res.statusCode).toBe(403)
    expect((await login('outsider', 'taken-over-1')).statusCode).toBe(401)
  })

  it("an admin cannot reset the owner's password, nor their own", async () => {
    const onOwner = await app.inject(
      as(admin, { method: 'POST', url: `${membersUrl(owner)}/${owner.userId}/password`, payload: { password: 'taken-over-1' } }),
    )
    expect(onOwner.statusCode).toBe(403)
    const onSelf = await app.inject(
      as(admin, { method: 'POST', url: `${membersUrl(owner)}/${admin.userId}/password`, payload: { password: 'taken-over-1' } }),
    )
    expect(onSelf.statusCode).toBe(403)
  })

  it('an admin resets a member, the old password stops working and their sessions end', async () => {
    const signin = await login('new', 'starting-pass-1')
    const theirCookie = signin.headers['set-cookie'] as string
    expect((await me(theirCookie)).statusCode).toBe(200)

    const res = await app.inject(
      as(admin, { method: 'POST', url: `${membersUrl(owner)}/${createdId}/password`, payload: { password: 'fresh-pass-22' } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().signedOut).toBe(true)

    expect((await me(theirCookie)).statusCode).toBe(401)
    expect((await login('new', 'starting-pass-1')).statusCode).toBe(401)
    expect((await login('new', 'fresh-pass-22')).statusCode).toBe(200)
    // the actor's own session is untouched
    expect((await me(admin.cookie)).statusCode).toBe(200)
  })
})
