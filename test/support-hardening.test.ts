import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { createHmac } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import {
  supportCaseEvents,
  supportCaseEvidence,
  supportCases,
  supportChannels,
  supportSettings,
} from '../src/db/schema/support.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { redactDeep, redactString } from '../src/modules/support/redact.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { purgeSupportWorkspace } from '../src/modules/support/settings.js'
import { verifyChannelWebhook } from '../src/modules/support/webhook-verify.js'
import { caseContext } from '../src/modules/support/ai.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 Phase 8 — hardening, scale and compliance.
 *
 * These are the properties a multi-tenant support product is judged on when it
 * goes wrong, not when it goes right: tenant isolation, webhook authenticity and
 * replay, evidence that never carries secrets into a database or a model prompt,
 * an append-only timeline, and retention that deletes exactly what was asked for
 * and nothing else.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
  userId: string
}
let owner: Actor
let stranger: Actor

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions) => as(owner, opts)

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `sh${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id, userId: me.json().user.id }
}

async function createCase(actor: Actor, payload: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject(
    as(actor, { method: 'POST', url: '/api/v1/support/cases', payload: { title: 'a case', ...payload } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

/** A channel with an email connector, so the signing path has a secret to use. */
async function createChannel(kind: string, secrets: Record<string, string> = {}): Promise<{ id: string; token: string }> {
  let sourceId: string | null = null
  if (Object.keys(secrets).length > 0) {
    const type = kind === 'email' ? 'resend' : kind
    const source = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          name: `${kind}-${run}-${Math.random().toString(36).slice(2, 7)}`,
          slug: `${kind}-${run}-${Math.random().toString(36).slice(2, 7)}`,
          type,
          config: type === 'resend' ? { fromEmail: 'support@example.com' } : {},
          secrets,
        },
      }),
    )
    expect(source.statusCode, source.body).toBe(201)
    sourceId = source.json().id
  }
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/support/channels',
      payload: { name: `${kind} ${run}`, kind, ...(sourceId ? { sourceId } : {}) },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  const [row] = await db
    .select({ token: supportChannels.webhookToken })
    .from(supportChannels)
    .where(eq(supportChannels.id, res.json().id))
    .limit(1)
  return { id: res.json().id, token: row!.token }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  stranger = await register('stranger')
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('tenant isolation', () => {
  it('answers 404, not 403, for every support resource owned by another workspace', async () => {
    const caseId = await createCase(owner, { title: 'private' })
    const customer = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/support/customers', payload: { name: 'Acme' } }),
    )
    const task = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/tasks`, payload: { title: 't' } }),
    )
    const policy = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/support/sla-policies', payload: { name: 'p' } }),
    )
    const channel = await createChannel('telegram')

    // every read the stranger can name, through their own workspace header
    const probes: Array<[string, string]> = [
      ['GET', `/api/v1/support/cases/${caseId}`],
      ['GET', `/api/v1/support/cases/${caseId}/messages`],
      ['GET', `/api/v1/support/cases/${caseId}/timeline`],
      ['GET', `/api/v1/support/cases/${caseId}/tasks`],
      ['GET', `/api/v1/support/cases/${caseId}/links`],
      ['GET', `/api/v1/support/cases/${caseId}/evidence`],
      ['GET', `/api/v1/support/cases/${caseId}/correlations`],
      ['GET', `/api/v1/support/cases/${caseId}/technical-timeline`],
      ['GET', `/api/v1/support/cases/${caseId}/workflow-runs`],
      ['GET', `/api/v1/support/customers/${customer.json().id}`],
    ]
    for (const [method, url] of probes) {
      const res = await app.inject(as(stranger, { method: method as 'GET', url }))
      expect(res.statusCode, `${method} ${url}`).toBe(404)
    }

    // and every write
    const writes: Array<[string, string, Record<string, unknown>]> = [
      ['PATCH', `/api/v1/support/cases/${caseId}`, { status: 'closed' }],
      ['POST', `/api/v1/support/cases/${caseId}/messages`, { body: 'hello' }],
      ['PATCH', `/api/v1/support/case-tasks/${task.json().id}`, { status: 'done' }],
      ['PATCH', `/api/v1/support/sla-policies/${policy.json().id}`, { name: 'renamed' }],
      ['PATCH', `/api/v1/support/channels/${channel.id}`, { enabled: false }],
    ]
    for (const [method, url, payload] of writes) {
      const res = await app.inject(as(stranger, { method: method as 'PATCH', url, payload }))
      expect(res.statusCode, `${method} ${url}`).toBe(404)
    }

    // the owner's case is untouched by all of that
    const still = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))
    expect(still.json().status).toBe('new')
  })

  it('keeps a workspace header the caller is not a member of out of every support read', async () => {
    const caseId = await createCase(owner)
    // stranger's cookie + owner's workspace id: membership is what decides, not the header
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/support/cases/${caseId}`,
      headers: { cookie: stranger.cookie, 'x-workspace-id': owner.workspaceId },
    })
    expect(res.statusCode).toBe(404)
  })
})

describe('webhook authenticity', () => {
  const body = JSON.stringify({ message: { message_id: 1, chat: { id: 99 }, from: { id: 7 }, text: 'hi' } })

  it('verifies a Slack signature and refuses a forged or stale one', () => {
    const secret = 'slack-signing-secret'
    const now = 1_700_000_000_000
    const timestamp = String(Math.floor(now / 1000))
    const raw = Buffer.from(body)
    const good = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`

    const req = (headers: Record<string, string>) => ({ headers }) as never

    expect(
      verifyChannelWebhook({
        kind: 'slack',
        req: req({ 'x-slack-signature': good, 'x-slack-request-timestamp': timestamp }),
        raw,
        secrets: { signingSecret: secret },
        webhookToken: 'tok',
        now,
      }),
    ).toEqual({ status: 'verified' })

    // a body the signature does not cover
    expect(
      verifyChannelWebhook({
        kind: 'slack',
        req: req({ 'x-slack-signature': good, 'x-slack-request-timestamp': timestamp }),
        raw: Buffer.from(body.replace('hi', 'ho')),
        secrets: { signingSecret: secret },
        webhookToken: 'tok',
        now,
      }).status,
    ).toBe('failed')

    // a genuine, correctly signed delivery replayed an hour later
    expect(
      verifyChannelWebhook({
        kind: 'slack',
        req: req({ 'x-slack-signature': good, 'x-slack-request-timestamp': timestamp }),
        raw,
        secrets: { signingSecret: secret },
        webhookToken: 'tok',
        now: now + 3_600_000,
      }).status,
    ).toBe('failed')
  })

  it('reports a channel with no signing secret as unverifiable, never as verified', () => {
    const outcome = verifyChannelWebhook({
      kind: 'whatsapp',
      req: { headers: {} } as never,
      raw: Buffer.from(body),
      secrets: {},
      webhookToken: 'tok',
    })
    expect(outcome.status).toBe('unverifiable')
  })

  it('refuses a delivery whose signature does not match the bytes', async () => {
    const channel = await createChannel('telegram', { botToken: 'x', webhookSecretToken: 'the-secret' })
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${channel.token}`,
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
      payload: body,
    })
    expect(res.statusCode).toBe(401)
  })

  it('accepts a correctly authenticated delivery, and absorbs its replay', async () => {
    const channel = await createChannel('telegram', { botToken: 'x', webhookSecretToken: 'the-secret' })
    const headers = { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'the-secret' }

    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${channel.token}`,
      headers,
      payload: body,
    })
    expect(first.statusCode, first.body).toBe(202)
    expect(first.json().caseId).toBeTruthy()

    // byte-identical replay: refused before any work happens
    const replay = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${channel.token}`,
      headers,
      payload: body,
    })
    expect(replay.statusCode).toBe(202)
    expect(replay.json().ignored).toBe(true)
    expect(replay.json().reason).toBe('replayed delivery')

    // exactly one case exists for that conversation
    const cases = await app.inject(asOwner({ method: 'GET', url: '/api/v1/support/cases?q=hi' }))
    expect(cases.json().items.filter((c: { title: string }) => c.title === 'hi')).toHaveLength(1)
  })

  it('enforces signatures workspace-wide once the setting is on', async () => {
    const channel = await createChannel('slack')
    await app.inject(
      asOwner({ method: 'PATCH', url: '/api/v1/support/settings', payload: { requireWebhookSignature: true } }),
    )
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${channel.token}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ type: 'event_callback', event: { type: 'message', text: 'x', channel: 'C1', ts: '1' } }),
    })
    expect(res.statusCode).toBe(401)
    await app.inject(
      asOwner({ method: 'PATCH', url: '/api/v1/support/settings', payload: { requireWebhookSignature: false } }),
    )
  })

  it('surfaces which channels cannot be verified', async () => {
    await createChannel('slack')
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/support/channels' }))
    const slack = res.json().items.find((c: { kind: string }) => c.kind === 'slack')
    expect(slack.signatureVerified).toBe(false)
    expect(slack.signingSecretKey).toBe('signingSecret')
  })
})

describe('redaction', () => {
  it('strips credentials from strings, keys and nested payloads', () => {
    expect(redactString('Authorization: Bearer sk-abcdef123456789')).not.toContain('sk-abcdef')
    expect(redactString('token=supersecretvalue&page=2')).not.toContain('supersecretvalue')
    expect(redactString('use ibr_aaaaaaaabbbbbbbb to call')).not.toContain('ibr_aaaaaaaabbbbbbbb')
    expect(redactString('card 4111 1111 1111 1111 declined')).not.toContain('4111 1111 1111 1111')

    const deep = redactDeep({
      headers: { Authorization: 'Bearer abc123456789', 'x-api-key': 'k-123456', accept: 'json' },
      body: { password: 'hunter2', note: 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcd' },
    }) as any
    expect(deep.headers.Authorization).toBe('[REDACTED]')
    expect(deep.headers['x-api-key']).toBe('[REDACTED]')
    expect(deep.headers.accept).toBe('json')
    expect(deep.body.password).toBe('[REDACTED]')
    expect(deep.body.note).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('keeps secrets out of the stored evidence row and out of the AI prompt', async () => {
    const caseId = await createCase(owner, { title: 'leaky report' })
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/evidence`,
        payload: {
          kind: 'browser_report',
          summary: 'captured',
          payload: {
            errors: [{ message: 'auth failed for Bearer sk-live-DEADBEEF12345678' }],
            network: [
              {
                method: 'POST',
                url: 'https://api.test/pay?token=THE-REAL-TOKEN-VALUE',
                status: 500,
                headers: { authorization: 'Bearer sk-live-DEADBEEF12345678' },
              },
            ],
          },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    // the API response is the stored row, so this covers both at once
    expect(res.body).not.toContain('sk-live-DEADBEEF12345678')
    expect(res.body).not.toContain('THE-REAL-TOKEN-VALUE')

    const [row] = await db.select().from(supportCases).where(eq(supportCases.id, caseId)).limit(1)
    const context = await caseContext(owner.workspaceId, row!)
    expect(context).not.toContain('sk-live-DEADBEEF12345678')
    expect(context).not.toContain('THE-REAL-TOKEN-VALUE')
  })
})

describe('evidence size', () => {
  it('refuses a diagnostic payload past the body limit before parsing it', async () => {
    const token = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/api-tokens',
        payload: { name: `ingest-${run}`, scopes: ['ingest:support'] },
      }),
    )
    expect(token.statusCode, token.body).toBe(201)
    const bearer = token.json().token

    const huge = 'x'.repeat(9 * 1024 * 1024)
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/support/diagnostics/browser',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ description: huge, user: {} }),
    })
    // 413 from the body limit, never a 201 that stored 9 MB in a jsonb column
    expect(res.statusCode).toBe(413)
  })

  it('keeps a large evidence document out of the transactional row', async () => {
    const caseId = await createCase(owner, { title: 'chatty page' })
    const consoleLines = Array.from({ length: 400 }, (_, i) => ({
      level: 'log',
      text: `line ${i} ${'y'.repeat(900)}`,
    }))
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/evidence`,
        payload: { kind: 'browser_report', summary: 'big', payload: { console: consoleLines, errors: [], network: [] } },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)

    const [row] = await db
      .select()
      .from(supportCaseEvidence)
      .where(and(eq(supportCaseEvidence.id, res.json().id), eq(supportCaseEvidence.workspaceId, owner.workspaceId)))
      .limit(1)
    // either spilled to object storage, or truncated with a reason — never the
    // whole multi-hundred-kilobyte document sitting in the row
    const inline = Buffer.byteLength(JSON.stringify(row!.payload), 'utf8')
    expect(inline).toBeLessThan(256 * 1024)
    const excerpt = row!.payload as { counts?: { console?: number }; payloadTruncated?: string }
    expect(excerpt.counts?.console).toBe(400)
    expect(row!.payloadKey !== null || excerpt.payloadTruncated).toBeTruthy()
  })
})

describe('timeline immutability', () => {
  it('exposes no route that edits or deletes a case event', async () => {
    const caseId = await createCase(owner, { title: 'audited' })
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${caseId}`, payload: { status: 'investigating' } }),
    )
    const timeline = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
    const event = timeline.json().items[0]
    expect(event).toBeTruthy()

    for (const method of ['PATCH', 'PUT', 'DELETE'] as const) {
      const res = await app.inject(
        asOwner({ method, url: `/api/v1/support/case-events/${event.id}`, payload: { message: 'rewritten' } }),
      )
      expect(res.statusCode, method).toBe(404)
    }

    // and the record still says what it said
    const after = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
    expect(after.json().items[0].message).toBe(event.message)
  })

  it('keeps the timeline when a case is edited back and forth', async () => {
    const caseId = await createCase(owner, { title: 'churn' })
    for (const status of ['investigating', 'waiting_customer', 'investigating']) {
      await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${caseId}`, payload: { status } }))
    }
    const events = await db
      .select()
      .from(supportCaseEvents)
      .where(and(eq(supportCaseEvents.caseId, caseId), eq(supportCaseEvents.workspaceId, owner.workspaceId)))
    // created + three status changes: nothing was overwritten in place
    expect(events.filter((e) => e.type === 'case.status_changed')).toHaveLength(3)
  })
})

describe('retention', () => {
  it('deletes only what the window covers, and never an open case', async () => {
    const old = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString()

    const closedId = await createCase(owner, { title: 'long closed' })
    await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${closedId}`, payload: { status: 'closed' } }))
    await db.update(supportCases).set({ closedAt: old }).where(eq(supportCases.id, closedId))

    const openId = await createCase(owner, { title: 'still open but ancient' })
    await db.update(supportCases).set({ createdAt: old, updatedAt: old }).where(eq(supportCases.id, openId))

    const recentClosed = await createCase(owner, { title: 'closed yesterday' })
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${recentClosed}`, payload: { status: 'closed' } }),
    )

    const report = await purgeSupportWorkspace(owner.workspaceId, {
      evidenceRetentionDays: 0,
      closedCaseRetentionDays: 30,
    })
    expect(report.cases).toBeGreaterThanOrEqual(1)

    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${closedId}` }))).statusCode).toBe(404)
    // an open case is live work however old, and a recently closed one is inside the window
    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${openId}` }))).statusCode).toBe(200)
    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${recentClosed}` }))).statusCode).toBe(200)
  })

  it('does nothing at all when no window is set', async () => {
    const caseId = await createCase(owner, { title: 'keep me' })
    await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${caseId}`, payload: { status: 'closed' } }))
    await db
      .update(supportCases)
      .set({ closedAt: new Date(Date.now() - 3650 * 24 * 3600 * 1000).toISOString() })
      .where(eq(supportCases.id, caseId))

    const report = await purgeSupportWorkspace(owner.workspaceId, {
      evidenceRetentionDays: 0,
      closedCaseRetentionDays: 0,
    })
    expect(report.cases).toBe(0)
    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))).statusCode).toBe(200)
  })

  it('sweeps evidence on its own window without touching the case', async () => {
    const caseId = await createCase(owner, { title: 'keeps its history' })
    const evidence = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/evidence`,
        payload: { kind: 'note', summary: 'old evidence', payload: {} },
      }),
    )
    await db
      .update(supportCaseEvidence)
      .set({ createdAt: new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString() })
      .where(eq(supportCaseEvidence.id, evidence.json().id))

    await purgeSupportWorkspace(owner.workspaceId, { evidenceRetentionDays: 30, closedCaseRetentionDays: 0 })

    const left = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/evidence` }))
    expect(left.json().items).toHaveLength(0)
    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))).statusCode).toBe(200)
  })

  it('only visits workspaces that opted in', async () => {
    const rows = await db
      .select()
      .from(supportSettings)
      .where(eq(supportSettings.workspaceId, stranger.workspaceId))
    // the stranger never touched settings, so no row exists to sweep from
    expect(rows).toHaveLength(0)
  })
})

describe('authorization', () => {
  it('keeps retention policy admin-only', async () => {
    // a second member joined as an editor cannot widen or narrow a retention window
    const invite = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `sh${run}-stranger@example.com`, role: 'editor' },
      }),
    )
    expect([200, 201]).toContain(invite.statusCode)

    const res = await app.inject(
      as(stranger, {
        method: 'PATCH',
        url: '/api/v1/support/settings',
        payload: { closedCaseRetentionDays: 1 },
        headers: { 'x-workspace-id': owner.workspaceId },
      }),
    )
    expect(res.statusCode).toBe(403)

    // and reading it is fine — an editor should know what the policy is
    const read = await app.inject(
      as(stranger, {
        method: 'GET',
        url: '/api/v1/support/settings',
        headers: { 'x-workspace-id': owner.workspaceId },
      }),
    )
    expect(read.statusCode).toBe(200)
  })
})
