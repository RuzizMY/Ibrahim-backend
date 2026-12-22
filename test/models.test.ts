import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { models, monitoredServices } from '../src/db/schema.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { vault } from '../src/lib/vault.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { closeQueues } from '../src/queue/index.js'
import { eq } from 'drizzle-orm'

/**
 * Plan 12 acceptance tests. Postgres + Redis required. A local HTTP server
 * plays mock OpenAI (§16.2 provider proxy); OPENAI_API_BASE is repointed at it.
 * ES (stats/sampling) and minio (uploads) assertions self-skip when the local
 * docker-compose services are down.
 */

let app: FastifyInstance
const run = Date.now()
let esUp = false
let s3Up = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let predictToken: string
let readOnlyToken: string

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

const asToken = (token: string, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${token}`, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

// ---- mock OpenAI server ------------------------------------------------------------

let mockServer: Server
interface CapturedCall {
  url: string
  auth: string | null
  body: { model?: string; messages?: Array<{ content?: string }> }
}
const openaiCalls: CapturedCall[] = []

async function startMockServer(): Promise<void> {
  mockServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      openaiCalls.push({ url: req.url ?? '', auth: req.headers.authorization ?? null, body })
      if (body.model === 'boom') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `MOCK(${body.model}): ${body.messages?.[0]?.content ?? ''}` } }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const port = (mockServer.address() as { port: number }).port
  ;(config as { OPENAI_API_BASE: string }).OPENAI_API_BASE = `http://127.0.0.1:${port}`
}

// ---- helpers -----------------------------------------------------------------------

const PNG_BASE64 = Buffer.from('not-really-a-png-but-bytes').toString('base64')

async function createModel(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/models', payload }))
  expect(res.statusCode).toBe(201)
  return res.json()
}

async function createEnabledModel(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const model = await createModel(payload)
  const enable = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${model.id}/enable-api` }))
  expect(enable.statusCode).toBe(200)
  return enable.json()
}

const predict = (slug: string, payload: unknown, token = predictToken): ReturnType<FastifyInstance['inject']> =>
  app.inject(asToken(token, { method: 'POST', url: `/api/v1/models/${slug}/predict`, payload: payload as object }))

function multipartPayload(parts: Array<{ name: string; value: string | Buffer; filename?: string; contentType?: string }>): {
  payload: Buffer
  headers: Record<string, string>
} {
  const boundary = `----test-boundary-${run}`
  const chunks: Buffer[] = []
  for (const part of parts) {
    const disposition = part.filename
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.contentType ?? 'application/octet-stream'}\r\n`
      : `Content-Disposition: form-data; name="${part.name}"\r\n`
    chunks.push(Buffer.from(`--${boundary}\r\n${disposition}\r\n`))
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value))
    chunks.push(Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  }
}

// ---- setup -------------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('mdlowner')

  await startMockServer()

  const mint = async (scopes: string[]): Promise<string> => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: `t-${scopes[0]}`, scopes } }),
    )
    expect(res.statusCode).toBe(201)
    return res.json().token
  }
  predictToken = await mint(['predict:models', 'read:*'])
  readOnlyToken = await mint(['read:*'])

  esUp = await esClient
    .ping()
    .then(() => true)
    .catch(() => false)
  s3Up = await fetch(`${config.S3_ENDPOINT}/minio/health/live`)
    .then((r) => r.ok)
    .catch(() => false)
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeModelStore()
  await closeDb()
})

// ---- registry CRUD (§16.1) -----------------------------------------------------------

describe('models registry', () => {
  it('creates a provider model: status ready, credential masked, vaulted', async () => {
    const model = await createModel({
      slug: `summarizer-${run}`,
      name: 'Summarizer',
      task: 'text-generation',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-test-123' },
      inputs: [{ name: 'text', type: 'string', required: true }],
      outputs: [{ name: 'summary', type: 'string' }],
    })
    expect(model.status).toBe('ready')
    expect(model.apiEnabled).toBe(false)
    expect((model.source as Record<string, unknown>).apiKey).toEqual({ set: true })
    expect(JSON.stringify(model)).not.toContain('sk-test-123')
    // credential is in the vault, keyed to the model
    expect(await vault.get('model', model.id as string, 'provider-api-key')).toBe('sk-test-123')
  })

  it('rejects a duplicate slug in the workspace', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          slug: `summarizer-${run}`,
          name: 'Summarizer 2',
          source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini' },
        },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('slug_taken')
  })

  it('lists, gets, patches and deletes', async () => {
    const model = await createModel({
      name: 'Scratch Model',
      slug: `scratch-${run}`,
      source: { kind: 'provider', provider: 'anthropic', modelId: 'claude-sonnet-5' },
    })
    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/models' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.some((m: { id: string }) => m.id === model.id)).toBe(true)

    const patched = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/models/${model.id}`, payload: { rateLimitRps: 7 } }),
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().rateLimitRps).toBe(7)

    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/models/${model.id}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/models/${model.id}` }))
    expect(gone.statusCode).toBe(404)
  })

  it('records versions and moves the current pointer', async () => {
    const model = await createEnabledModel({
      slug: `versioned-${run}`,
      name: 'Versioned',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-v' },
      outputs: [{ name: 'text', type: 'string' }],
    })
    const v2 = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/models/${model.id}/versions`,
        payload: { version: '2', source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4.1' } },
      }),
    )
    expect(v2.statusCode).toBe(201)
    expect(v2.json().version).toBe('2')

    const dup = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/models/${model.id}/versions`,
        payload: { version: '2', source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4.1' } },
      }),
    )
    expect(dup.statusCode).toBe(409)

    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/models/${model.id}/versions` }))
    expect(versions.json().items.map((v: { version: string }) => v.version).sort()).toEqual(['1', '2'])

    // predict reports slug@current-version (credRef carried over from v1)
    const res = await predict(`versioned-${run}`, {})
    expect(res.statusCode).toBe(200)
    expect(res.json().model).toBe(`versioned-${run}@2`)
  })
})

// ---- predict runtime (§16.1–16.2) ------------------------------------------------------

describe('prediction API', () => {
  let slug: string
  let modelId: string

  beforeAll(async () => {
    slug = `predictor-${run}`
    const model = await createEnabledModel({
      slug,
      name: 'Predictor',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-predict-1' },
      inputs: [
        { name: 'text', type: 'string', required: true },
        { name: 'max_words', type: 'number' },
      ],
      outputs: [{ name: 'summary', type: 'string' }],
    })
    modelId = model.id as string
  })

  it('proxies to the provider and returns mapped outputs + model@version + latency', async () => {
    const res = await predict(slug, { text: 'hello world', max_words: 5 })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.model).toBe(`${slug}@1`)
    expect(typeof body.latency_ms).toBe('number')
    expect(body.outputs.summary).toContain('MOCK(gpt-4o-mini)')
    // vaulted credential reached the provider
    const last = openaiCalls[openaiCalls.length - 1]!
    expect(last.auth).toBe('Bearer sk-predict-1')
  })

  it('rejects unknown fields, missing required fields, and wrong types (400 validation_error)', async () => {
    const unknown = await predict(slug, { text: 'hi', bogus: 1 })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().error.code).toBe('validation_error')
    expect(unknown.json().error.message).toContain('bogus')

    const missing = await predict(slug, { max_words: 3 })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.message).toContain('text')

    const wrongType = await predict(slug, { text: 'hi', max_words: 'lots' })
    expect(wrongType.statusCode).toBe(400)
  })

  it('requires the predict:models scope (403 without)', async () => {
    const res = await predict(slug, { text: 'hi' }, readOnlyToken)
    expect(res.statusCode).toBe(403)
  })

  it('accepts binary fields as base64 and multipart equivalently', async () => {
    const imgSlug = `captioner-${run}`
    await createEnabledModel({
      slug: imgSlug,
      name: 'Captioner',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-img' },
      inputs: [
        { name: 'image', type: 'image', required: true },
        { name: 'prompt', type: 'string' },
      ],
      outputs: [{ name: 'caption', type: 'string' }],
    })

    const viaJson = await predict(imgSlug, { image: PNG_BASE64, prompt: 'describe' })
    expect(viaJson.statusCode).toBe(200)
    const jsonUpstream = openaiCalls[openaiCalls.length - 1]!.body.messages?.[0]?.content

    const { payload, headers } = multipartPayload([
      { name: 'image', value: Buffer.from('not-really-a-png-but-bytes'), filename: 'img.png', contentType: 'image/png' },
      { name: 'prompt', value: 'describe' },
    ])
    const viaMultipart = await app.inject(
      asToken(predictToken, { method: 'POST', url: `/api/v1/models/${imgSlug}/predict`, payload, headers }),
    )
    expect(viaMultipart.statusCode).toBe(200)
    const multipartUpstream = openaiCalls[openaiCalls.length - 1]!.body.messages?.[0]?.content
    // multipart bytes normalize to the same base64 → identical provider request
    expect(multipartUpstream).toBe(jsonUpstream)

    const badBase64 = await predict(imgSlug, { image: '!!!not-base64!!!' })
    expect(badBase64.statusCode).toBe(400)
  })

  it('maps upstream failures to 502 provider_error', async () => {
    const boomSlug = `boom-${run}`
    await createEnabledModel({
      slug: boomSlug,
      name: 'Boom',
      source: { kind: 'provider', provider: 'openai', modelId: 'boom', apiKey: 'sk-boom' },
    })
    const res = await predict(boomSlug, {})
    expect(res.statusCode).toBe(502)
    expect(res.json().error.code).toBe('provider_error')
  })

  it('predict on a disabled api → 409 api_disabled', async () => {
    const disable = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${modelId}/disable-api` }))
    expect(disable.statusCode).toBe(200)
    const res = await predict(slug, { text: 'hi' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('api_disabled')
    await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${modelId}/enable-api` }))
  })

  it('enforces the per-model rate limit (429 past configured rps)', async () => {
    const rlSlug = `throttled-${run}`
    await createEnabledModel({
      slug: rlSlug,
      name: 'Throttled',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-rl' },
      rateLimitRps: 2,
    })
    const results = await Promise.all(Array.from({ length: 8 }, () => predict(rlSlug, {})))
    const codes = results.map((r) => r.statusCode)
    expect(codes).toContain(429)
    expect(codes).toContain(200)
  })
})

// ---- uploads + not-ready models (§16.1–16.2) --------------------------------------------

describe('model uploads', () => {
  it('rejects unsupported file types', async () => {
    const { payload, headers } = multipartPayload([
      { name: 'file', value: 'MZ...', filename: 'model.exe', contentType: 'application/x-msdownload' },
    ])
    const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/models/uploads', payload, headers }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unsupported_file_type')
  })

  it('stores the file in S3 and an upload model stays deploying (predict → 409 model_not_ready)', async () => {
    if (!s3Up) return // minio down — uploads self-skip like other infra-dependent suites

    const { payload, headers } = multipartPayload([
      { name: 'file', value: Buffer.from('fake-onnx-bytes'), filename: 'net.onnx', contentType: 'application/octet-stream' },
    ])
    const up = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/models/uploads', payload, headers }))
    expect(up.statusCode).toBe(201)
    const { uploadRef, sizeBytes } = up.json()
    expect(uploadRef).toMatch(/^model-uploads\//)
    expect(sizeBytes).toBe('fake-onnx-bytes'.length)

    const uploadedSlug = `selfhosted-${run}`
    const model = await createEnabledModel({
      slug: uploadedSlug,
      name: 'Self Hosted',
      source: { kind: 'upload', uploadRef },
    })
    expect(model.status).toBe('deploying')

    const res = await predict(uploadedSlug, {})
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('model_not_ready')
  })
})

// ---- stats + sampled prediction logging (§16.1–16.2) ------------------------------------

describe('stats and logging', () => {
  it('aggregates prediction traffic; payloads are sampled, not stored per-request', async () => {
    if (!esUp) return

    const statsSlug = `stats-${run}`
    const model = await createEnabledModel({
      slug: statsSlug,
      name: 'Stats Model',
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-stats' },
      inputs: [{ name: 'text', type: 'string' }],
    })

    const TOTAL = 12
    for (let i = 0; i < TOTAL; i++) {
      const res = await predict(statsSlug, { text: `payload-${i}` })
      expect(res.statusCode).toBe(200)
    }
    await new Promise((r) => setTimeout(r, 500)) // fire-and-forget index calls
    await esClient.indices.refresh({ index: 'ibrahim-metrics*' }).catch(() => {})

    const stats = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/models/${model.id}/stats` }))
    expect(stats.statusCode).toBe(200)
    const body = stats.json()
    expect(body.predictions24h).toBe(TOTAL)
    expect(body.p95LatencyMs).toBeGreaterThanOrEqual(0)
    expect(body.errorRate).toBe(0)

    // §16.2 payload sampling: only every Nth prediction carries an inputs sample
    const sampled = await esClient.search({
      index: 'ibrahim-metrics*',
      size: 0,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            { bool: { should: [{ term: { resourceId: model.id } }, { term: { 'resourceId.keyword': model.id } }], minimum_should_match: 1 } },
            { exists: { field: 'inputsSample' } },
          ],
        },
      },
    })
    const sampledCount = typeof sampled.hits.total === 'number' ? sampled.hits.total : (sampled.hits.total?.value ?? 0)
    expect(sampledCount).toBeGreaterThanOrEqual(1)
    expect(sampledCount).toBeLessThan(TOTAL)
  })
})

describe('monitoring a model in observe', () => {
  it('creates one service on the model driver, idempotently, and it reads back as a service', async () => {
    const model = await createModel({
      slug: `monitored-${run}`,
      name: `Monitored Model ${run}`,
      source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-monitor' },
      inputs: [{ name: 'text', type: 'string' }],
    })

    const before = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/models/${model.id}/monitor` }),
    )
    expect(before.json()).toEqual({ monitored: false, serviceId: null })

    const created = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/models/${model.id}/monitor`, payload: {} }),
    )
    expect(created.statusCode).toBe(201)
    const { serviceId } = created.json()
    expect(serviceId).toBeTruthy()

    // pressing "Monitor" twice must land on the service, not on a second one
    const again = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/models/${model.id}/monitor`, payload: {} }),
    )
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual({ serviceId, created: false })

    // the point of the seam: it is an ordinary observe service from here on, which is
    // what makes SLO status, panels, alert rules and getServiceMetrics work over it
    const service = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/services/${serviceId}` }),
    )
    expect(service.statusCode).toBe(200)
    const body = service.json()
    expect(body.scrape).toMatchObject({ type: 'model', modelId: model.id })
    expect(body.scrape.mapping.requests).toMatchObject({ expr: 'model.calls' })
    expect(body.dashboard.panels.length).toBeGreaterThan(0)

    const summary = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/services/${serviceId}/summary` }),
    )
    expect(summary.statusCode).toBe(200)

    await db.delete(monitoredServices).where(eq(monitoredServices.id, serviceId))
  })
})

// ---- cleanup helper: models created here are workspace-scoped; drop them so reruns stay clean

afterAll(async () => {
  await db.delete(models).where(eq(models.workspaceId, owner.workspaceId)).catch(() => {})
})
