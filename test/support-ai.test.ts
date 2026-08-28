import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'
import { runSupportAiOp } from '../src/modules/support/workflow-actions.js'

/**
 * PLAN_10 Phase 4 — AI on support cases through the assistant.
 *
 * An in-process mock stands in for Ollama; each test enqueues the exact replies
 * the "model" will give, so the one-shot JSON protocol (including its corrective
 * retry), the scoped investigation turn and the metadata stamping are all
 * asserted without a real model.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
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
    payload: { email: `sai${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

// ---- mock model -----------------------------------------------------------------

let ollamaServer: Server
let ollamaBase = ''
/** each chat call shifts one reply; empty queue answers with a plain sentence */
const replies: string[] = []
let chatCalls = 0

const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
  })

function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    void readBody(req).then(() => {
      const json = (payload: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url?.startsWith('/api/tags')) return json({ models: [{ name: 'llama3.1:8b' }] })
      chatCalls += 1
      const content = replies.shift() ?? 'nothing more to say.'
      return json({
        message: { role: 'assistant', content },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 9,
        eval_count: 3,
      })
    })
  })
  return new Promise((resolve) => {
    ollamaServer.listen(0, '127.0.0.1', () => {
      ollamaBase = `http://127.0.0.1:${(ollamaServer.address() as { port: number }).port}`
      ;(config as { OLLAMA_API_BASE: string }).OLLAMA_API_BASE = ollamaBase
      resolve()
    })
  })
}

// ---- fixtures -------------------------------------------------------------------

let caseId = ''
let customerId = ''

const TRIAGE_JSON = JSON.stringify({
  type: 'bug',
  priority: 'P2',
  severity: 'high',
  suspectedComponent: 'checkout-service',
  sentiment: 'frustrated',
  confidence: 0.9,
  reasons: ['HTTP 500 on POST /api/checkout in the evidence'],
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  await startOllamaMock()

  const model = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        slug: `sai-chat-${run}`,
        name: 'Local chat model',
        source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
      },
    }),
  )
  expect(model.statusCode).toBe(201)
  const settings = await app.inject(
    asOwner({
      method: 'PUT',
      url: '/api/v1/assistant/settings',
      payload: { defaultModelId: model.json().id, maxContextChunks: 0, maxToolCallsPerTurn: 3 },
    }),
  )
  expect(settings.statusCode).toBe(200)

  const customer = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/support/customers',
      payload: { name: 'Acme', email: `acme${run}@example.com` },
    }),
  )
  customerId = customer.json().id

  const caseRes = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/support/cases',
      payload: { title: 'Checkout fails with HTTP 500', customerId, description: 'Customer cannot pay.' },
    }),
  )
  expect(caseRes.statusCode).toBe(201)
  caseId = caseRes.json().id
})

beforeEach(() => {
  replies.length = 0
  chatCalls = 0
})

afterAll(async () => {
  ollamaServer?.close()
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const timelineTypes = async (): Promise<string[]> => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
  return res.json().items.map((e: { type: string }) => e.type)
}

const getCase = async () => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))
  return res.json()
}

describe('PLAN_10 Phase 4 — AI triage', () => {
  it('classifies with reasons and confidence, stamps metadata.ai and the timeline', async () => {
    replies.push('```json\n' + TRIAGE_JSON + '\n```') // fenced on purpose — parser must strip it
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect(res.statusCode).toBe(200)
    const { triage } = res.json()
    expect(triage.priority).toBe('P2')
    expect(triage.type).toBe('bug')
    expect(triage.confidence).toBe(0.9)
    expect(triage.reasons.length).toBeGreaterThan(0)

    const row = await getCase()
    expect(row.metadata.ai.triage.priority).toBe('P2')

    const timeline = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
    const types = timeline.json().items.map((e: { type: string }) => e.type)
    expect(types).toContain('case.ai_triaged')
  })

  it('retries once when the first reply is not parseable JSON', async () => {
    replies.push('Sorry, here is my analysis in prose.', TRIAGE_JSON)
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect(res.statusCode).toBe(200)
    expect(chatCalls).toBe(2)
  })

  it('fails clean when the retry is also unparseable', async () => {
    replies.push('still prose', 'and again prose')
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('ai_output_invalid')
  })
})

describe('PLAN_10 Phase 4 — AI summary', () => {
  it('separates facts, inferences and recommendations', async () => {
    replies.push(
      JSON.stringify({
        summary: 'Checkout is failing for Acme.',
        facts: ['POST /api/checkout returns 500'],
        inferences: ['Likely a payment-service regression'],
        recommendations: ['Check the last deployment'],
      }),
    )
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/ai-summary` }))
    expect(res.statusCode).toBe(200)
    const { summary } = res.json()
    expect(summary.facts).toHaveLength(1)
    expect(summary.inferences).toHaveLength(1)
    expect(summary.recommendations).toHaveLength(1)
    const row = await getCase()
    expect(row.metadata.ai.summary.summary).toContain('Acme')
  })
})

describe('PLAN_10 Phase 4 — correlation', () => {
  let otherId = ''

  beforeAll(async () => {
    const other = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/support/cases',
        payload: { title: 'Checkout error 500 on payment', customerId },
      }),
    )
    otherId = other.json().id
  })

  it('ranks deterministic candidates and drops hallucinated case ids', async () => {
    replies.push(
      JSON.stringify({
        related: [
          { caseId: otherId, relation: 'related', confidence: 0.85, reasons: ['same endpoint, same customer'] },
          { caseId: '00000000-0000-0000-0000-000000000000', relation: 'duplicate', confidence: 0.9, reasons: ['x'] },
        ],
      }),
    )
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/correlate` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.candidates).toBeGreaterThan(0)
    expect(body.related).toHaveLength(1) // the invented id is filtered out
    expect(body.related[0].caseId).toBe(otherId)
    expect(body.related[0].key).toMatch(/^SUP-\d+$/)
  })
})

describe('PLAN_10 Phase 4 — investigation (scoped session)', () => {
  it('runs a turn in a support_case-scoped session with the case brief', async () => {
    replies.push('FACT: checkout returns 500. INFERENCE: payment service regression. RECOMMENDATION: roll back.')
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/investigate` }))
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.answer).toContain('FACT')
    // the brief read the case before the model answered, and it is on the record
    expect(body.toolCalls.map((c: { name: string }) => c.name)).toContain('getSupportCase')

    // the drawer finds the same thread
    const sessions = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/assistant/sessions?scopeKind=support_case&scopeId=${caseId}` }),
    )
    const items = sessions.json().items
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe(body.sessionId)

    // a second investigation continues the same session
    replies.push('Nothing new.')
    const again = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/investigate` }))
    expect(again.json().sessionId).toBe(body.sessionId)
  })

  it('offers the support tool subset for the scope', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/assistant/tools?scope=support_case' }))
    expect(res.statusCode).toBe(200)
    const names = res.json().items.map((t: { name: string }) => t.name)
    for (const expected of ['getSupportCase', 'listCaseMessages', 'listCaseEvidence', 'searchSupportCases']) {
      expect(names).toContain(expected)
    }
    expect(names).not.toContain('listClusters') // narrowed, not the full set
  })
})

describe('PLAN_10 Phase 4 — knowledge proposal', () => {
  it('refuses on an unresolved case', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/propose-knowledge` }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('case_not_resolved')
  })

  it('drafts an article from a resolved case', async () => {
    await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/support/cases/${caseId}`,
        payload: { status: 'resolved', resolutionSummary: 'Rolled back payment-service to v1.8.20' },
      }),
    )
    replies.push(
      JSON.stringify({
        title: 'Checkout 500 after payment-service deploy',
        problem: 'Checkout requests fail with HTTP 500.',
        rootCause: 'Regression in payment-service v1.8.21.',
        resolution: 'Roll back to v1.8.20.',
        prevention: 'Add a canary on the checkout flow.',
        tags: ['checkout', 'payment'],
      }),
    )
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/propose-knowledge` }),
    )
    expect(res.statusCode).toBe(200)
    const { draft } = res.json()
    expect(draft.title).toContain('Checkout')
    expect(draft.caseKey).toMatch(/^SUP-\d+$/)
    const row = await getCase()
    expect(row.metadata.ai.knowledgeDraft.title).toBe(draft.title)
  })
})

describe('PLAN_10 Phase 4 — kill switch', () => {
  it('assistant disabled blocks case AI too', async () => {
    await app.inject(asOwner({ method: 'PUT', url: '/api/v1/assistant/settings', payload: { enabled: false } }))
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('assistant_disabled')
    await app.inject(asOwner({ method: 'PUT', url: '/api/v1/assistant/settings', payload: { enabled: true } }))
  })
})

/**
 * The `support_ai` workflow action and the model an analysis actually runs on:
 * an explicit task override beats the workspace support model, which beats the
 * assistant default. The mock reports which model it was asked for, so the
 * assertion is on the call itself rather than on configuration being stored.
 */
describe('PLAN_10 — support_ai action + model selection', () => {
  it('runs an analysis through the workflow executor and stamps the case', async () => {
    replies.push(TRIAGE_JSON)
    const detail = await runSupportAiOp(
      owner.workspaceId,
      { op: 'triage', caseId },
      { id: '00000000-0000-0000-0000-000000000000', name: 'test-graph' },
    )
    expect((detail as { caseId: string }).caseId).toBe(caseId)
    expect(chatCalls).toBe(1)
    const row = await getCase()
    expect(row.metadata.ai.triage.priority).toBe('P2')
    expect(await timelineTypes()).toContain('case.ai_triaged')
  })

  it('accepts a SUP-n key and refuses an unknown case', async () => {
    replies.push(TRIAGE_JSON)
    const row = await getCase()
    const detail = await runSupportAiOp(
      owner.workspaceId,
      { op: 'triage', caseId: row.key },
      { id: '00000000-0000-0000-0000-000000000000', name: 'test-graph' },
    )
    expect((detail as { caseId: string }).caseId).toBe(caseId)
    await expect(
      runSupportAiOp(
        owner.workspaceId,
        { op: 'triage', caseId: 'SUP-999999' },
        { id: '00000000-0000-0000-0000-000000000000', name: 'test-graph' },
      ),
    ).rejects.toThrow()
  })

  it('the workspace support model overrides the assistant default, and a task override beats both', async () => {
    const second = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          slug: `sai-chat2-${run}`,
          name: 'Second chat model',
          source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:70b', baseUrl: ollamaBase },
        },
      }),
    )
    expect(second.statusCode).toBe(201)
    const secondId = second.json().id

    const saved = await app.inject(
      asOwner({ method: 'PATCH', url: '/api/v1/support/settings', payload: { supportModelId: secondId } }),
    )
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().supportModelId).toBe(secondId)

    replies.push(TRIAGE_JSON)
    await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect((await getCase()).metadata.ai.triage.model).toBe('Second chat model')

    // a task naming its own model wins over the workspace setting
    replies.push(TRIAGE_JSON)
    const firstModel = await app.inject(asOwner({ method: 'GET', url: '/api/v1/assistant/settings' }))
    await runSupportAiOp(
      owner.workspaceId,
      { op: 'triage', caseId, modelId: firstModel.json().defaultModelId },
      { id: '00000000-0000-0000-0000-000000000000', name: 'test-graph' },
    )
    expect((await getCase()).metadata.ai.triage.model).toBe('Local chat model')

    // back to the assistant default for the rest of the suite
    const cleared = await app.inject(
      asOwner({ method: 'PATCH', url: '/api/v1/support/settings', payload: { supportModelId: null } }),
    )
    expect(cleared.json().supportModelId).toBeNull()
  })

  it('refuses a support model that cannot chat', async () => {
    const upload = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          slug: `sai-upload-${run}`,
          name: 'An artifact, not an endpoint',
          source: { kind: 'path', path: '/models/thing.onnx' },
        },
      }),
    )
    expect(upload.statusCode).toBe(201)
    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: '/api/v1/support/settings',
        payload: { supportModelId: upload.json().id },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('not_a_provider_model')
  })
})
