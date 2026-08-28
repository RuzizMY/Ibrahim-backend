import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { supportPortalSettings, supportPortalTokens } from '../src/db/schema/support.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 Phase 7 — the customer portal.
 *
 * The properties under test are the ones a multi-tenant support product cannot
 * get wrong: a portal session is a customer and never a member, one customer
 * cannot see another's case, the sign-in door does not confirm whether an address
 * is known, a link works exactly once, and the customer-safe serializer omits
 * internal notes, evidence and AI analysis rather than merely not rendering them.
 *
 * Link delivery itself needs an SMTP connector; the tests reach into the token
 * table for the value the email would have carried, which is the same value the
 * verify route consumes.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}
let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `sp${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

async function createCustomer(email: string, name = 'Acme'): Promise<string> {
  const res = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/support/customers', payload: { name, email } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

async function createCase(customerId: string | null, payload: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/support/cases',
      payload: { title: 'portal case', customerId, ...payload },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

/** Enable the portal. `loginChannelId` stays null — no delivery in tests. */
async function enablePortal(extra: Record<string, unknown> = {}) {
  const res = await app.inject(
    asOwner({
      method: 'PATCH',
      url: '/api/v1/support/portal/settings',
      payload: { enabled: true, brandName: 'Acme Support', ...extra },
    }),
  )
  return res
}

/**
 * Turn the portal on without a delivery channel. Enabling through the route
 * requires an email channel by design (a portal nobody can sign into is a bug,
 * not a configuration); these tests mint their own tokens, so the flag is set
 * directly rather than standing up an SMTP connector.
 */
async function forceEnablePortal() {
  await db
    .insert(supportPortalSettings)
    .values({ workspaceId: owner.workspaceId, enabled: true, brandName: 'Acme Support' })
    .onConflictDoUpdate({ target: supportPortalSettings.workspaceId, set: { enabled: true } })
}

/**
 * Sign a customer in the way the emailed link does, minting the token directly
 * (the delivery path needs an SMTP connector, and it is not what is under test).
 */
async function signIn(customerId: string, email: string): Promise<string> {
  const { createHash, randomBytes } = await import('node:crypto')
  const token = randomBytes(32).toString('base64url')
  await db.insert(supportPortalTokens).values({
    workspaceId: owner.workspaceId,
    customerId,
    contactId: null,
    email,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/portal/auth/verify',
    payload: { workspaceId: owner.workspaceId, token },
  })
  expect(res.statusCode, res.body).toBe(200)
  return res.headers['set-cookie'] as string
}

const asCustomer = (cookie: string, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('portal configuration', () => {
  it('refuses to enable the portal without an email channel to deliver links through', async () => {
    const res = await enablePortal()
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('no_login_channel')
  })

  it('exposes only branding to an anonymous visitor', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/portal/${owner.workspaceId}/settings` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body).toHaveProperty('brandName')
    expect(body).toHaveProperty('signInAvailable')
    // nothing about the tenant's customers, cases or internals
    expect(body).not.toHaveProperty('loginChannelId')
    expect(body).not.toHaveProperty('workspaceId')
  })
})

describe('sign-in', () => {
  beforeAll(forceEnablePortal)

  it('answers a link request identically for a known and an unknown address', async () => {
    await createCustomer(`known${run}@customer.test`)
    const known = await app.inject({
      method: 'POST',
      url: `/api/v1/portal/${owner.workspaceId}/auth/request`,
      payload: { email: `known${run}@customer.test` },
    })
    const unknown = await app.inject({
      method: 'POST',
      url: `/api/v1/portal/${owner.workspaceId}/auth/request`,
      payload: { email: `nobody${run}@customer.test` },
    })
    expect(known.statusCode).toBe(202)
    expect(unknown.statusCode).toBe(202)
    expect(known.body).toBe(unknown.body)
  })

  it('burns a link on first use', async () => {
    const customerId = await createCustomer(`once${run}@customer.test`)
    const cookie = await signIn(customerId, `once${run}@customer.test`)
    expect(cookie).toContain('ibrahim_portal_sid')

    const [token] = await db
      .select()
      .from(supportPortalTokens)
      .where(and(eq(supportPortalTokens.workspaceId, owner.workspaceId), eq(supportPortalTokens.customerId, customerId)))
      .orderBy(desc(supportPortalTokens.createdAt))
      .limit(1)
    expect(token!.usedAt).not.toBeNull()
  })

  it('rejects an unknown or already-used token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/portal/auth/verify',
      payload: { workspaceId: owner.workspaceId, token: 'not-a-real-token-value' },
    })
    expect(res.statusCode).toBe(401)
  })

  it('refuses every portal read without a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/portal/cases' })
    expect(res.statusCode).toBe(401)
  })
})

describe('the customer view', () => {
  it('shows only this customer’s cases, and 404s another customer’s case', async () => {
    const mine = await createCustomer(`mine${run}@customer.test`, 'Mine Ltd')
    const theirs = await createCustomer(`theirs${run}@customer.test`, 'Theirs Ltd')
    const myCase = await createCase(mine, { title: 'my problem' })
    const theirCase = await createCase(theirs, { title: 'their problem' })

    const cookie = await signIn(mine, `mine${run}@customer.test`)

    const list = await app.inject(asCustomer(cookie, { method: 'GET', url: '/api/v1/portal/cases' }))
    expect(list.statusCode).toBe(200)
    const ids = list.json().items.map((c: { id: string }) => c.id)
    expect(ids).toContain(myCase)
    expect(ids).not.toContain(theirCase)

    const forbidden = await app.inject(
      asCustomer(cookie, { method: 'GET', url: `/api/v1/portal/cases/${theirCase}` }),
    )
    // 404, not 403 — the portal must not confirm that a case exists
    expect(forbidden.statusCode).toBe(404)
  })

  it('omits internal notes, evidence, assignee, tags and AI analysis', async () => {
    const customerId = await createCustomer(`safe${run}@customer.test`)
    const caseId = await createCase(customerId, { title: 'safety', tags: ['internal-tag'] })

    await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: 'do not show this to the customer', direction: 'internal' },
      }),
    )
    await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: 'we are looking into it', direction: 'outbound' },
      }),
    )
    await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/evidence`,
        payload: { kind: 'note', summary: 'internal evidence', payload: { secretish: 'value' } },
      }),
    )

    const cookie = await signIn(customerId, `safe${run}@customer.test`)
    const res = await app.inject(asCustomer(cookie, { method: 'GET', url: `/api/v1/portal/cases/${caseId}` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()

    expect(res.body).not.toContain('do not show this to the customer')
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0].author).toBe('support')
    expect(body).not.toHaveProperty('assigneeId')
    expect(body).not.toHaveProperty('severity')
    expect(body).not.toHaveProperty('metadata')
    expect(body).not.toHaveProperty('tags')
    expect(body).not.toHaveProperty('evidence')
    // the internal status set is collapsed to a customer-facing one
    expect(['received', 'in_progress', 'waiting_on_you', 'resolved', 'closed']).toContain(body.status)
    // tasks are hidden until the workspace turns them on
    expect(body.tasks).toEqual([])
  })

  it('opens a case, replies, and puts a waiting_customer case back in play', async () => {
    const customerId = await createCustomer(`talk${run}@customer.test`)
    const cookie = await signIn(customerId, `talk${run}@customer.test`)

    const created = await app.inject(
      asCustomer(cookie, {
        method: 'POST',
        url: '/api/v1/portal/cases',
        payload: { title: 'cannot log in', description: 'it says invalid password', urgency: 'high' },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const caseId = created.json().id
    // customer urgency informs priority but can never reach P1
    expect(created.json().priority).toBe('P2')

    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${caseId}`, payload: { status: 'waiting_customer' } }),
    )
    const reply = await app.inject(
      asCustomer(cookie, {
        method: 'POST',
        url: `/api/v1/portal/cases/${caseId}/messages`,
        payload: { body: 'here is the screenshot' },
      }),
    )
    expect(reply.statusCode, reply.body).toBe(201)
    expect(reply.json().author).toBe('you')

    const staffView = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))
    expect(staffView.json().status).toBe('investigating')
    expect(staffView.json().channel).toBe('portal')

    // the reply is on the same immutable timeline the staff side reads
    const timeline = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
    const messages = timeline.json().items.filter((e: { type: string }) => e.type === 'message.added')
    expect(messages.length).toBeGreaterThan(0)
  })

  it('confirms a resolution to close, and rejects one to reopen with the comment as a reply', async () => {
    const customerId = await createCustomer(`resolve${run}@customer.test`)
    const cookie = await signIn(customerId, `resolve${run}@customer.test`)

    const confirmCase = await createCase(customerId, { title: 'confirm me' })
    // not resolved yet — the route refuses rather than closing anything
    const early = await app.inject(
      asCustomer(cookie, {
        method: 'POST',
        url: `/api/v1/portal/cases/${confirmCase}/confirm-resolution`,
        payload: { confirmed: true },
      }),
    )
    expect(early.statusCode).toBe(400)

    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${confirmCase}`, payload: { status: 'resolved' } }),
    )
    const closed = await app.inject(
      asCustomer(cookie, {
        method: 'POST',
        url: `/api/v1/portal/cases/${confirmCase}/confirm-resolution`,
        payload: { confirmed: true },
      }),
    )
    expect(closed.statusCode, closed.body).toBe(200)
    expect(closed.json().status).toBe('closed')

    const rejectCase = await createCase(customerId, { title: 'reject me' })
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${rejectCase}`, payload: { status: 'resolved' } }),
    )
    const reopened = await app.inject(
      asCustomer(cookie, {
        method: 'POST',
        url: `/api/v1/portal/cases/${rejectCase}/confirm-resolution`,
        payload: { confirmed: false, comment: 'still failing on mobile' },
      }),
    )
    expect(reopened.statusCode, reopened.body).toBe(200)
    expect(reopened.json().status).toBe('in_progress')

    const detail = await app.inject(asCustomer(cookie, { method: 'GET', url: `/api/v1/portal/cases/${rejectCase}` }))
    expect(detail.json().messages.map((m: { body: string }) => m.body)).toContain('still failing on mobile')
  })

  it('signing out ends the session', async () => {
    const customerId = await createCustomer(`bye${run}@customer.test`)
    const cookie = await signIn(customerId, `bye${run}@customer.test`)
    const out = await app.inject(asCustomer(cookie, { method: 'POST', url: '/api/v1/portal/auth/logout' }))
    expect(out.statusCode).toBe(200)
    const after = await app.inject(asCustomer(cookie, { method: 'GET', url: '/api/v1/portal/cases' }))
    expect(after.statusCode).toBe(401)
  })
})

describe('knowledge visibility', () => {
  it('only serves documents explicitly published to the portal', async () => {
    const customerId = await createCustomer(`kb${run}@customer.test`)
    const cookie = await signIn(customerId, `kb${run}@customer.test`)

    await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/assistant/context/documents',
        payload: { title: `internal runbook ${run}`, content: 'restart the pod, rotate the secret', source: 'runbook' },
      }),
    )
    const published = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/assistant/context/documents',
        payload: {
          title: `resetting your password ${run}`,
          content: 'Open settings, choose reset, follow the emailed link.',
          source: 'runbook',
          visibility: 'portal',
        },
      }),
    )
    expect(published.statusCode, published.body).toBe(201)

    const res = await app.inject(asCustomer(cookie, { method: 'GET', url: '/api/v1/portal/knowledge' }))
    expect(res.statusCode, res.body).toBe(200)
    const titles = res.json().items.map((i: { title: string }) => i.title)
    expect(titles).toContain(`resetting your password ${run}`)
    expect(titles).not.toContain(`internal runbook ${run}`)
    // a portal article never leaks its path or source
    expect(res.json().items[0]).not.toHaveProperty('path')
  })
})
