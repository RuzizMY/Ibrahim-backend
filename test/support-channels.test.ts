import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 Phase 3 — support channel adapters: channel CRUD + source
 * compatibility, the token webhook door, SupportEvent normalization,
 * conversation threading, webhook replay dedup, email subject-tag threading,
 * and the connector delete guard. No provider is contacted: inbound paths are
 * pure ingest, and outbound tests only assert the pre-send validation errors.
 */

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
    payload: { email: `sc${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function createTelegramSource(slug: string): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug,
        name: slug,
        type: 'telegram',
        config: { chatId: '100', parseMode: 'none', webhookUrl: '' },
        secrets: { botToken: 'bot-token' },
      },
    }),
  )
  expect(res.statusCode).toBe(201)
  return res.json().id
}

async function createWhatsAppSource(slug: string): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug,
        name: slug,
        type: 'whatsapp',
        config: {},
        secrets: { accessToken: 'wa-token', phoneNumberId: '123456', appSecret: 'app-secret' },
      },
    }),
  )
  expect(res.statusCode).toBe(201)
  return res.json().id
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

/**
 * The one outbound test that actually contacts a provider. It uses a slack
 * connector because its endpoint is a `webhookUrl` SECRET — entirely
 * caller-supplied — so the mock binds a port of its own rather than the shared
 * TELEGRAM_API_BASE another test file already owns.
 */
describe('support channels — outbound delivery strips commit references', () => {
  const PORT = 59988
  const PROJECT = '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234'
  const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
  let slackMock: Server
  let delivered: string[] = []
  let caseId = ''
  let channelId = ''

  beforeAll(async () => {
    slackMock = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        delivered.push(body)
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      })
    })
    await new Promise<void>((r) => slackMock.listen(PORT, '127.0.0.1', () => r()))

    const source = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `sc-slack-out-${run}`,
          name: 'slack out',
          type: 'slack',
          config: {},
          secrets: { webhookUrl: `http://127.0.0.1:${PORT}/hook` },
        },
      }),
    )
    expect(source.statusCode, source.body).toBe(201)

    const channel = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Slack out', kind: 'slack', sourceId: source.json().id },
      }),
    )
    expect(channel.statusCode, channel.body).toBe(201)
    channelId = channel.json().id

    const created = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'checkout regression' } }),
    )
    caseId = created.json().id
  })

  afterAll(async () => {
    await new Promise<void>((r) => slackMock.close(() => r()))
  })

  it('a reply written through a workflow or the API never carries the token to the provider', async () => {
    delivered = []
    // The message route refuses an outbound token outright, so this exercises the
    // OTHER door: deliverReply itself, which is what the `support` workflow action
    // calls with a body no HTTP validation ever saw.
    const { deliverReply, loadChannel } = await import('../src/modules/support/channels.js')
    const { loadCase } = await import('../src/modules/support/service.js')
    const channel = await loadChannel(owner.workspaceId, channelId)
    const caseRow = await loadCase(owner.workspaceId, caseId)

    await deliverReply(owner.workspaceId, channel, caseRow, `fixed in [[commit:${PROJECT}:${SHA}]] — thanks`)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).not.toContain(SHA)
    expect(delivered[0]).not.toContain('[[commit:')
    expect(delivered[0]).toContain('fixed in')
    expect(delivered[0]).toContain('thanks')
  })

  it('refuses an outbound reply carrying a commit token at the API', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: `shipped [[commit:${PROJECT}:${SHA}]]`, direction: 'outbound', channelId },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('commit_token_outbound')
  })
})

describe('support channels — CRUD', () => {
  it('creates a channel and exposes its webhook door', async () => {
    const sourceId = await createTelegramSource(`sc-tg-${run}`)
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Telegram support', kind: 'telegram', sourceId },
      }),
    )
    expect(res.statusCode).toBe(201)
    const channel = res.json()
    expect(channel.kind).toBe('telegram')
    expect(channel.webhookUrl).toContain('/api/v1/hooks/support/sch_')
    expect(channel.enabled).toBe(true)
  })

  it('refuses a connector type that cannot carry the kind', async () => {
    const sourceId = await createTelegramSource(`sc-tg2-${run}`)
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Email over telegram', kind: 'email', sourceId },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('blocks deleting a connector a channel depends on', async () => {
    const sourceId = await createTelegramSource(`sc-tg3-${run}`)
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Guarded', kind: 'telegram', sourceId },
      }),
    )
    expect(created.statusCode).toBe(201)
    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/data-sources/${sourceId}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('source_in_use')
  })
})

describe('support channels — telegram webhook ingest', () => {
  let webhookToken = ''
  let channelId = ''

  const tgUpdate = (messageId: number, chatId: number, text: string) => ({
    update_id: messageId,
    message: {
      message_id: messageId,
      from: { id: 7001, is_bot: false, first_name: 'Ana', last_name: 'Lim', username: 'analim' },
      chat: { id: chatId, type: 'private' },
      date: 1700000000,
      text,
    },
  })

  beforeAll(async () => {
    const sourceId = await createTelegramSource(`sc-tg4-${run}`)
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'TG ingest', kind: 'telegram', sourceId },
      }),
    )
    const channel = res.json()
    channelId = channel.id
    webhookToken = channel.webhookUrl.split('/hooks/support/')[1]
  })

  it('an unknown token 404s without leaking anything', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/hooks/support/sch_does-not-exist',
      payload: tgUpdate(1, 555, 'hello'),
    })
    expect(res.statusCode).toBe(404)
  })

  it('a first message opens a case, matches a customer and stores the inbound message', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: tgUpdate(11, 555, 'My checkout is broken'),
    })
    expect(res.statusCode).toBe(202)
    const body = res.json()
    expect(body.created).toBe(true)
    expect(body.caseKey).toMatch(/^SUP-\d+$/)

    const caseRes = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${body.caseId}` }))
    const caseJson = caseRes.json()
    expect(caseJson.channel).toBe('telegram')
    expect(caseJson.title).toBe('My checkout is broken')
    expect(caseJson.customerId).toBeTruthy()

    const messages = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${body.caseId}/messages` }))
    const items = messages.json().items
    expect(items).toHaveLength(1)
    expect(items[0].direction).toBe('inbound')
    expect(items[0].authorType).toBe('customer')
    expect(items[0].channel).toBe('telegram')
    expect(items[0].channelId).toBe(channelId)
    expect(items[0].authorName).toBe('Ana Lim')

    const convs = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${body.caseId}/conversations` }))
    expect(convs.json().items).toHaveLength(1)
    expect(convs.json().items[0].channelKind).toBe('telegram')
  })

  it('a webhook replay is absorbed, not duplicated', async () => {
    const replay = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: tgUpdate(11, 555, 'My checkout is broken'),
    })
    expect(replay.statusCode).toBe(202)
    expect(replay.json().ignored).toBe(true)
  })

  it('a second message in the same chat threads onto the same case', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: tgUpdate(12, 555, 'Still broken after refresh'),
    })
    expect(res.statusCode).toBe(202)
    const body = res.json()
    expect(body.created).toBe(false)

    const messages = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${body.caseId}/messages` }))
    expect(messages.json().items).toHaveLength(2)
  })

  it('bot messages are ignored — no loop', async () => {
    const update = tgUpdate(13, 555, 'automated echo')
    update.message.from.is_bot = true
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: update,
    })
    expect(res.statusCode).toBe(202)
    expect(res.json().ignored).toBe(true)
  })

  it('a disabled channel ignores deliveries', async () => {
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/channels/${channelId}`, payload: { enabled: false } }),
    )
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: tgUpdate(14, 555, 'anyone there?'),
    })
    expect(res.statusCode).toBe(202)
    expect(res.json().reason).toBe('channel disabled')
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/channels/${channelId}`, payload: { enabled: true } }),
    )
  })
})

describe('support channels — email threading', () => {
  let webhookToken = ''

  beforeAll(async () => {
    const src = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `sc-smtp-${run}`,
          name: 'support smtp',
          type: 'email_smtp',
          config: { host: '127.0.0.1', port: '59981', fromEmail: 'support@example.com', toEmail: '' },
          secrets: { password: 'pw' },
        },
      }),
    )
    expect(src.statusCode).toBe(201)
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Email support', kind: 'email', sourceId: src.json().id },
      }),
    )
    webhookToken = res.json().webhookUrl.split('/hooks/support/')[1]
  })

  it('a new email opens a case titled by subject', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: {
        from: 'Bob Tan <bob@example.com>',
        subject: 'Cannot log in',
        text: 'I reset my password and still cannot log in.',
        messageId: `<m1-${run}@mail.example.com>`,
      },
    })
    expect(res.statusCode).toBe(202)
    const body = res.json()
    expect(body.created).toBe(true)

    const caseRes = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${body.caseId}` }))
    expect(caseRes.json().title).toBe('Cannot log in')
    expect(caseRes.json().channel).toBe('email')
  })

  it('a reply carrying the [SUP-n] tag threads onto the existing case', async () => {
    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: {
        from: 'Cara <cara@example.com>',
        subject: 'Report export fails',
        text: 'The CSV export button errors.',
        messageId: `<m2-${run}@mail.example.com>`,
      },
    })
    const { caseId, caseKey } = first.json()

    const reply = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${webhookToken}`,
      payload: {
        from: 'Cara <cara@example.com>',
        subject: `Re: Report export fails [${caseKey}]`,
        text: 'Also fails in another browser.',
        messageId: `<m3-${run}@mail.example.com>`,
      },
    })
    expect(reply.statusCode).toBe(202)
    expect(reply.json().created).toBe(false)
    expect(reply.json().caseId).toBe(caseId)

    const messages = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/messages` }))
    expect(messages.json().items).toHaveLength(2)
  })
})

describe('support channels — outbound reply validation', () => {
  it('an outbound reply on a channel with no conversation is a clean 400', async () => {
    const sourceId = await createTelegramSource(`sc-tg5-${run}`)
    const channel = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'No convo', kind: 'telegram', sourceId },
      }),
    )
    const caseRes = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Manual case' } }),
    )
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseRes.json().id}/messages`,
        payload: { body: 'hello?', direction: 'outbound', channelId: channel.json().id },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('no_conversation')
  })

  it('channelId on an internal note is rejected', async () => {
    const sourceId = await createTelegramSource(`sc-tg6-${run}`)
    const channel = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Internal misuse', kind: 'telegram', sourceId },
      }),
    )
    const caseRes = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Another case' } }),
    )
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseRes.json().id}/messages`,
        payload: { body: 'note', direction: 'internal', channelId: channel.json().id },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_channel_use')
  })

  it('read-only whatsapp channels ingest inbound messages but block outbound sends', async () => {
    const sourceId = await createWhatsAppSource(`sc-wa-read-${run}`)
    const channel = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: {
          name: 'WhatsApp read only',
          kind: 'whatsapp',
          sourceId,
          config: { readOnly: 'true', verifyToken: 'verify-me' },
        },
      }),
    )
    expect(channel.statusCode, channel.body).toBe(201)
    const token = channel.json().webhookUrl.split('/hooks/support/')[1]

    const inbound = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${token}`,
      payload: {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ profile: { name: 'Nora' }, wa_id: '60123456789' }],
                  messages: [{ id: 'wamid.readonly.1', from: '60123456789', type: 'text', text: { body: 'Need help' } }],
                },
              },
            ],
          },
        ],
      },
    })
    expect(inbound.statusCode, inbound.body).toBe(202)
    expect(inbound.json().caseId).toBeTruthy()

    const reply = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${inbound.json().caseId}/messages`,
        payload: { body: 'We received this', direction: 'outbound', channelId: channel.json().id },
      }),
    )
    expect(reply.statusCode).toBe(400)
    expect(reply.json().error.code).toBe('channel_read_only')

    const testSend = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/channels/${channel.json().id}/test`, payload: { message: 'ping' } }),
    )
    expect(testSend.statusCode).toBe(400)
    expect(testSend.json().error.code).toBe('channel_read_only')
  })
})

describe('support channels — slack handshake', () => {
  it('answers the url_verification challenge', async () => {
    const src = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `sc-slack-${run}`,
          name: 'slack',
          type: 'slack',
          config: {},
          secrets: { botToken: 'xoxb-test' },
        },
      }),
    )
    expect(src.statusCode).toBe(201)
    const channel = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/channels',
        payload: { name: 'Slack support', kind: 'slack', sourceId: src.json().id },
      }),
    )
    const token = channel.json().webhookUrl.split('/hooks/support/')[1]
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/support/${token}`,
      payload: { type: 'url_verification', challenge: 'abc123' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().challenge).toBe('abc123')
  })
})
