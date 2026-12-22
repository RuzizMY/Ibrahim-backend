import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { supportCases } from '../src/db/schema/support.js'
import { workflowRuns } from '../src/db/schema/workflows.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { signWidgetUser } from '../src/modules/support/widgets.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * The widget doors end to end. The property under test is the one the feature
 * rests on: the ingest token is public, so nothing here may be decided by a user
 * id somebody typed — only by one the embedder's server signed.
 */

let app: FastifyInstance
const run = Date.now()
let cookie: string
let workspaceId: string
let ingestToken: string
let workflowId: string
let widgetId: string
let secret: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

const sdk = (path: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/support/diagnostics/${path}`,
    headers: { authorization: `Bearer ${ingestToken}` },
    payload,
  })

const signed = (userId: string, extra: Record<string, unknown> = {}) => ({
  widgetId,
  user: { id: userId, email: `${userId}-${run}@example.com`, name: userId },
  userHash: signWidgetUser(secret, userId),
  ...extra,
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `wg${run}@example.com`, password: 'correct-horse-battery', name: 'owner' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  const token = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/api-tokens', payload: { name: `sdk-${run}`, scopes: ['ingest:support'] } }),
  )
  expect(token.statusCode, token.body).toBe(201)
  ingestToken = token.json().token

  const wf = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/workflows',
      payload: {
        name: `wg-${run}`,
        trigger: { type: 'webhook' },
        source: { type: 'none' },
        tasks: [
          { id: 'noop', name: 'noop', needs: [], run: { kind: 'script', language: 'nodejs', code: 'return 1' }, onFailure: 'fail' },
        ],
      },
    }),
  )
  expect(wf.statusCode, wf.body).toBe(201)
  workflowId = wf.json().id

  const widget = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/support/widgets',
      payload: {
        name: `portal ${run}`,
        suggestions: [
          {
            id: 'update-policy',
            label: 'Update policy',
            workflowId,
            fields: [
              { name: 'input1', label: 'User' },
              { name: 'input2', label: 'New value' },
            ],
          },
        ],
      },
    }),
  )
  expect(widget.statusCode, widget.body).toBe(201)
  widgetId = widget.json().id
  secret = widget.json().identitySecret
  expect(secret).toMatch(/^swg_/)
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('support widget', () => {
  it('shows the secret once and never again', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/support/widgets' }))
    expect(list.statusCode).toBe(200)
    expect(list.body).not.toContain(secret)
    expect(list.body).not.toContain('identitySecret')
  })

  it('refuses a workflow from nowhere', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/widgets',
        payload: { name: 'x', suggestions: [{ label: 'x', workflowId: '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234' }] },
      }),
    )
    expect(res.statusCode).toBe(404)
  })

  it('tells a claimed id from a signed one', async () => {
    const claimed = await sdk('widget/config', { widgetId, user: { id: 'alice' } })
    expect(claimed.statusCode, claimed.body).toBe(200)
    expect(claimed.json()).toMatchObject({ verified: false, suggestions: [] })

    const forged = await sdk('widget/config', { widgetId, user: { id: 'alice' }, userHash: signWidgetUser(secret, 'bob') })
    expect(forged.json().verified).toBe(false)

    const real = await sdk('widget/config', signed('alice'))
    expect(real.json().verified).toBe(true)
    expect(real.json().suggestions).toHaveLength(1)
    // the form, never the workflow behind it
    expect(real.body).not.toContain(workflowId)
  })

  it('will not list cases or start a workflow on a claim', async () => {
    for (const path of ['widget/cases', 'widget/run']) {
      const res = await sdk(path, { widgetId, user: { id: 'alice' }, suggestionId: 'update-policy', input: {} })
      expect(res.statusCode, `${path}: ${res.body}`).toBe(401)
    }
  })

  it('opens a case, starts the workflow with the form as ctx.input, and lists it back', async () => {
    const res = await sdk('widget/run', signed('alice', { suggestionId: 'update-policy', input: { input1: 'u-7', input2: 'P-14' } }))
    expect(res.statusCode, res.body).toBe(201)
    const { caseId, caseKey, runId } = res.json()
    expect(caseKey).toMatch(/^SUP-\d+$/)
    expect(runId).toBeTruthy()

    const [row] = await db.select().from(supportCases).where(eq(supportCases.id, caseId)).limit(1)
    expect(row).toMatchObject({ reporterExternalId: 'alice', type: 'service_request', channel: 'browser_sdk', title: 'Update policy' })
    expect(row!.description).toBe('User: u-7\nNew value: P-14')

    const [wfRun] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1)
    expect(wfRun).toMatchObject({ workflowId, workspaceId })

    const mine = await sdk('widget/cases', signed('alice'))
    expect(mine.statusCode, mine.body).toBe(200)
    expect(mine.json().items).toHaveLength(1)
    expect(mine.json().items[0]).toMatchObject({
      key: caseKey,
      suggestion: { id: 'update-policy', available: true, input: { input1: 'u-7', input2: 'P-14' } },
    })
    // the customer-safe serializer: nothing internal rides along
    expect(mine.body).not.toContain('assigneeId')
    expect(mine.body).not.toContain(workflowId)

    // somebody else, properly signed, sees none of it
    const theirs = await sdk('widget/cases', signed('bob'))
    expect(theirs.json().items).toEqual([])

    // replicate: the copy names what it was copied from
    const copy = await sdk(
      'widget/run',
      signed('alice', { suggestionId: 'update-policy', input: { input1: 'u-7', input2: 'P-15' }, replicateOf: caseId }),
    )
    expect(copy.statusCode, copy.body).toBe(201)
    const [copied] = await db.select().from(supportCases).where(eq(supportCases.id, copy.json().caseId)).limit(1)
    expect((copied!.metadata as { widget: { replicatedFrom: string } }).widget.replicatedFrom).toBe(caseKey)
  })

  it('refuses a form the suggestion does not describe, and opens no case for it', async () => {
    const before = (await sdk('widget/cases', signed('carol'))).json().items.length
    const missing = await sdk('widget/run', signed('carol', { suggestionId: 'update-policy', input: { input1: 'u-7' } }))
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.code).toBe('input_required')
    const extra = await sdk(
      'widget/run',
      signed('carol', { suggestionId: 'update-policy', input: { input1: 'a', input2: 'b', input9: 'c' } }),
    )
    expect(extra.json().error.code).toBe('input_unknown')
    expect((await sdk('widget/cases', signed('carol'))).json().items).toHaveLength(before)
  })

  it('refuses a paused workflow before a case exists', async () => {
    await app.inject(asOwner({ method: 'POST', url: `/api/v1/workflows/${workflowId}/disable` }))
    const res = await sdk('widget/run', signed('dave', { suggestionId: 'update-policy', input: { input1: 'a', input2: 'b' } }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('suggestion_unavailable')
    expect((await sdk('widget/cases', signed('dave'))).json().items).toEqual([])
    await app.inject(asOwner({ method: 'POST', url: `/api/v1/workflows/${workflowId}/enable` }))
  })

  it('files a plain report either way, and lists it only when the id was signed', async () => {
    const unsigned = await sdk('browser', { description: 'broken', widgetId, user: { id: 'erin' } })
    expect(unsigned.statusCode, unsigned.body).toBe(201)
    const withHash = await sdk('browser', { description: 'still broken', ...signed('erin') })
    expect(withHash.statusCode, withHash.body).toBe(201)

    const mine = await sdk('widget/cases', signed('erin'))
    expect(mine.json().items.map((c: { key: string }) => c.key)).toEqual([withHash.json().caseKey])
    expect(mine.json().items[0].suggestion).toBeNull()
  })

  it('stops verifying the old signature after a rotation', async () => {
    const old = signed('alice')
    const rotated = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/widgets/${widgetId}/rotate-secret` }))
    expect(rotated.statusCode, rotated.body).toBe(200)
    expect((await sdk('widget/cases', old)).statusCode).toBe(401)
    secret = rotated.json().identitySecret
    expect((await sdk('widget/cases', signed('alice'))).statusCode).toBe(200)
  })
})
