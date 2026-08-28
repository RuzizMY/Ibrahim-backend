import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_6 A4 acceptance (§16). Postgres + Redis required.
 *
 * The claim under test is the §16 "done when": promoting staging variables to
 * production shows a diff, demands the environment's name typed back, and NEVER
 * puts a secret value in an API response — not on read, and not through the
 * promotion that copies it.
 */

const run = Date.now()

let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
let productionId: string
let stagingId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

const varsUrl = (envId: string) => `/api/v1/applications/${appId}/environments/${envId}/vars`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()

  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-envowner@example.com`, password: 'correct-horse-battery', name: 'envowner' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `env-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)

  const service = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: {
        name: `env-svc-${run}`,
        targetId: target.json().id,
        strategy: 'rolling',
        deployConfig: { deployScript: 'echo deploy' },
      },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)

  const created = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/applications',
      payload: {
        name: `Env App ${run}`,
        serviceId: service.json().id,
        environments: ['staging', 'production'],
      },
    }),
  )
  expect(created.statusCode, created.body).toBe(201)
  appId = created.json().id
  const envs = created.json().environments as { id: string; slot: string }[]
  productionId = envs.find((e) => e.slot === 'production')!.id
  stagingId = envs.find((e) => e.slot === 'staging')!.id
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('variables', () => {
  it('stores plain values readably and secret values write-only', async () => {
    const put = await app.inject(
      asOwner({
        method: 'PUT',
        url: varsUrl(stagingId),
        payload: {
          vars: [
            { key: 'LOG_LEVEL', value: 'debug' },
            { key: 'DATABASE_URL', value: 'postgres://staging/db', isSecret: true },
          ],
        },
      }),
    )
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().updated).toBe(2)

    const list = await app.inject(asOwner({ method: 'GET', url: varsUrl(stagingId) }))
    expect(list.statusCode).toBe(200)
    const items = list.json().items as { key: string; value: string | null; isSecret: boolean; set: boolean }[]
    expect(items.find((v) => v.key === 'LOG_LEVEL')).toMatchObject({ value: 'debug', isSecret: false })
    const secret = items.find((v) => v.key === 'DATABASE_URL')!
    expect(secret).toMatchObject({ isSecret: true, set: true, value: null })
    // the whole payload, not just the field: a secret must not surface anywhere
    expect(list.body).not.toContain('postgres://staging/db')
  })

  it('refuses a key that is not a legal variable name', async () => {
    const res = await app.inject(
      asOwner({ method: 'PUT', url: varsUrl(stagingId), payload: { vars: [{ key: '2FA', value: 'x' }] } }),
    )
    expect(res.statusCode).toBe(400)
  })
})

describe('promotion (§16)', () => {
  it('diffs staging against production before anything is copied', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `${varsUrl(productionId)}/diff?fromEnvironmentId=${stagingId}` }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.from.slot).toBe('staging')
    expect(body.to.slot).toBe('production')
    expect(body.counts.added).toBe(2)
    // the diff carries the comparison, never the secret it compared
    expect(res.body).not.toContain('postgres://staging/db')
    const secret = (body.entries as { key: string; isSecret: boolean; fromValue: string | null }[]).find(
      (e) => e.key === 'DATABASE_URL',
    )!
    expect(secret).toMatchObject({ isSecret: true, fromValue: null })
  })

  it('refuses to write production without the environment name typed back', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/environments/${productionId}/copy-from`,
        payload: { fromEnvironmentId: stagingId },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('confirmation_required')
  })

  it('copies both kinds of variable once production is confirmed', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/environments/${productionId}/copy-from`,
        payload: { fromEnvironmentId: stagingId, confirmEnvironment: 'Production' },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().added.sort()).toEqual(['DATABASE_URL', 'LOG_LEVEL'])

    const list = await app.inject(asOwner({ method: 'GET', url: varsUrl(productionId) }))
    const items = list.json().items as { key: string; isSecret: boolean; value: string | null }[]
    expect(items.find((v) => v.key === 'DATABASE_URL')).toMatchObject({ isSecret: true, value: null })
    expect(items.find((v) => v.key === 'LOG_LEVEL')).toMatchObject({ value: 'debug' })
    // the copy went vault → vault: the value never appeared on the wire
    expect(list.body).not.toContain('postgres://staging/db')
  })

  it('reports the two environments as identical after the promotion', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `${varsUrl(productionId)}/diff?fromEnvironmentId=${stagingId}` }),
    )
    expect(res.json().counts).toMatchObject({ added: 0, changed: 0, removed: 0, unchanged: 2 })
  })

  it('sees a changed secret as changed without revealing either value', async () => {
    const put = await app.inject(
      asOwner({
        method: 'PUT',
        url: varsUrl(stagingId),
        payload: { vars: [{ key: 'DATABASE_URL', value: 'postgres://staging/db2', isSecret: true }] },
      }),
    )
    expect(put.statusCode, put.body).toBe(200)

    const res = await app.inject(
      asOwner({ method: 'GET', url: `${varsUrl(productionId)}/diff?fromEnvironmentId=${stagingId}` }),
    )
    expect(res.json().counts.changed).toBe(1)
    expect(res.body).not.toContain('postgres://staging/db2')
  })

  it('deletes a variable, and only from the environment it was asked for', async () => {
    const del = await app.inject(
      asOwner({ method: 'DELETE', url: `${varsUrl(stagingId)}/LOG_LEVEL` }),
    )
    expect(del.statusCode).toBe(204)

    const staging = await app.inject(asOwner({ method: 'GET', url: varsUrl(stagingId) }))
    expect((staging.json().items as { key: string }[]).map((v) => v.key)).not.toContain('LOG_LEVEL')
    const production = await app.inject(asOwner({ method: 'GET', url: varsUrl(productionId) }))
    expect((production.json().items as { key: string }[]).map((v) => v.key)).toContain('LOG_LEVEL')
  })

  it('refuses to delete from production without confirmation', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: `${varsUrl(productionId)}/LOG_LEVEL` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('confirmation_required')
  })
})
