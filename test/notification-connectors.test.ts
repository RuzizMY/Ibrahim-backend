import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'
import { parseRecipients } from '../src/modules/data-sources/senders.js'

/**
 * Notification connectors (SMTP / Resend / Telegram): strict config validation,
 * vault-backed credentials, and the send-test endpoint. Delivery paths point at
 * an unreachable local port — no outbound mail is sent from tests.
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
    payload: { email: `n${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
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

describe('notification connectors', () => {
  it('parseRecipients splits comma/semicolon lists', () => {
    expect(parseRecipients('a@x.com, b@y.com; c@z.com')).toEqual(['a@x.com', 'b@y.com', 'c@z.com'])
    expect(parseRecipients(undefined)).toEqual([])
  })

  it('rejects an smtp config missing fromEmail', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `smtp-bad-${run}`,
          name: 'smtp bad',
          type: 'email_smtp',
          config: { host: 'localhost', port: '587' },
          secrets: { password: 'pw' },
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_config')
  })

  it('rejects unknown secret keys for resend', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `resend-bad-${run}`,
          name: 'resend bad',
          type: 'resend',
          config: { fromEmail: 'alerts@example.com' },
          secrets: { botToken: 'nope' },
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_secret_keys')
  })

  it('creates an smtp channel with masked secrets and sends a test message', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `smtp-${run}`,
          name: 'smtp alerts',
          type: 'email_smtp',
          // port 1 is closed — verify/send fail fast without leaving the host
          config: { host: '127.0.0.1', port: '1', username: 'mailer', fromEmail: 'alerts@example.com', toEmail: 'ops@example.com' },
          secrets: { password: 'mail-pw' },
        },
      }),
    )
    expect(created.statusCode).toBe(201)
    const source = created.json()
    expect(source.category).toBe('notification')
    expect(source.secrets.password).toEqual({ set: true, secretId: expect.any(String) })
    expect(source.config.password).toBeUndefined()

    const sent = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/data-sources/${source.id}/test-message`, payload: {} }),
    )
    expect(sent.statusCode).toBe(200)
    // unreachable SMTP host: a delivery failure is a result, not a 5xx
    expect(sent.json().ok).toBe(false)
    expect(typeof sent.json().message).toBe('string')
  })

  it('refuses test-message on a non-notification connector', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `bearer-${run}`,
          name: 'bearer api',
          type: 'bearer',
          config: { baseUrl: 'https://example.com' },
          secrets: { token: 'tok' },
        },
      }),
    )
    expect(created.statusCode).toBe(201)
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/data-sources/${created.json().id}/test-message`, payload: {} }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('smtp /test ping reports failure instead of throwing', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources/test',
        payload: {
          type: 'email_smtp',
          config: { host: '127.0.0.1', port: '1', fromEmail: 'alerts@example.com' },
          secrets: { password: 'pw' },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(false)
  })
})
