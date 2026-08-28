import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * §16.2 model source providers: the self-hosted / OpenAI-compatible fleet.
 * A local HTTP server plays both an Ollama host (/api/tags, /api/chat) and a
 * generic OpenAI-compatible gateway (/v1/models, /v1/chat/completions), so the
 * catalog, the connectivity probe and the predict path are all covered without
 * network access. Postgres + Redis required.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}

let owner: Actor
let predictToken: string
let endpoint: string

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

// ---- mock host: Ollama + OpenAI-compatible gateway in one process ---------------------

let mockServer: Server
interface CapturedCall {
  url: string
  auth: string | null
  body: Record<string, unknown>
}
const calls: CapturedCall[] = []

async function startMockServer(): Promise<void> {
  mockServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const url = req.url ?? ''
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      calls.push({ url, auth: req.headers.authorization ?? null, body })
      const json = (payload: unknown, status = 200): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (url.startsWith('/api/tags')) {
        return json({ models: [{ name: 'llama3.1:8b' }, { name: 'qwen2.5:7b' }] })
      }
      if (url.startsWith('/api/chat')) {
        const messages = body.messages as Array<{ content?: string }> | undefined
        return json({ message: { role: 'assistant', content: `OLLAMA(${body.model}): ${messages?.[0]?.content ?? ''}` } })
      }
      if (url.startsWith('/v1/models')) {
        return json({ data: [{ id: 'local/llama-3.1-8b' }, { id: 'local/mistral-7b' }] })
      }
      if (url.startsWith('/v1/chat/completions')) {
        const messages = body.messages as Array<{ content?: string }> | undefined
        return json({ choices: [{ message: { content: `GATEWAY(${body.model}): ${messages?.[0]?.content ?? ''}` } }] })
      }
      return json({ error: 'not found' }, 404)
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const port = (mockServer.address() as { port: number }).port
  endpoint = `http://127.0.0.1:${port}`
  ;(config as { OLLAMA_API_BASE: string }).OLLAMA_API_BASE = endpoint
}

// ---- setup ---------------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.ready()

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-provowner@example.com`, password: 'correct-horse-battery', name: 'provowner' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }

  const token = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/api-tokens',
      payload: { name: 'provider-predict', scopes: ['predict:models', 'read:*'] },
    }),
  )
  expect(token.statusCode).toBe(201)
  predictToken = token.json().token

  await startMockServer()
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeModelStore()
  await closeDb()
})

// ---- helpers ---------------------------------------------------------------------------

const createModel = (payload: Record<string, unknown>): ReturnType<FastifyInstance['inject']> =>
  app.inject(asActor(owner, { method: 'POST', url: '/api/v1/models', payload }))

const textIo = {
  inputs: [{ name: 'prompt', type: 'string', required: true }],
  outputs: [{ name: 'text', type: 'string' }],
}

async function enable(id: string): Promise<void> {
  const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${id}/enable-api` }))
  expect(res.statusCode).toBe(200)
}

const predict = (slug: string, payload: unknown): ReturnType<FastifyInstance['inject']> =>
  app.inject({
    method: 'POST',
    url: `/api/v1/models/${slug}/predict`,
    payload: payload as object,
    headers: { authorization: `Bearer ${predictToken}`, 'x-workspace-id': owner.workspaceId },
  })

// ---- catalog -----------------------------------------------------------------------------

describe('provider catalog', () => {
  it('lists every source provider with its auth + endpoint requirements', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/models/providers' }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<Record<string, unknown>>
    const kinds = items.map((p) => p.kind)
    expect(kinds).toEqual(expect.arrayContaining(['openai', 'anthropic', 'ollama', 'openai_compatible', 'gemini']))

    const ollama = items.find((p) => p.kind === 'ollama')!
    expect(ollama.auth).toBe('none')
    expect(ollama.selfHosted).toBe(true)
    expect(ollama.canListModels).toBe(true)
    expect(ollama.baseUrlRequired).toBe(false)
    expect(ollama.defaultBaseUrl).toBe(endpoint)

    const compatible = items.find((p) => p.kind === 'openai_compatible')!
    expect(compatible.baseUrlRequired).toBe(true)
    expect(compatible.auth).toBe('optional')
  })

  it('does not leak the catalog to unauthenticated callers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/models/providers' })
    expect(res.statusCode).toBe(401)
  })
})

// ---- connectivity probe --------------------------------------------------------------------

describe('provider connectivity probe', () => {
  it('lists the models an Ollama host serves, with no credential', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'ollama', modelId: 'llama3.1:8b' },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.status).toBe('ok')
    expect(body.baseUrl).toBe(endpoint)
    expect(body.models).toEqual(['llama3.1:8b', 'qwen2.5:7b'])
    expect(body.modelIdFound).toBe(true)
  })

  it('flags a model id the endpoint does not serve', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'ollama', modelId: 'not-pulled-yet' },
      }),
    )
    expect(res.json().modelIdFound).toBe(false)
  })

  it('probes a BYO OpenAI-compatible endpoint through /v1/models, trailing slash trimmed', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'openai_compatible', baseUrl: `${endpoint}/`, apiKey: 'sk-gateway' },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.status).toBe('ok')
    expect(body.baseUrl).toBe(endpoint)
    expect(body.models).toEqual(['local/llama-3.1-8b', 'local/mistral-7b'])
    expect(calls.at(-1)?.auth).toBe('Bearer sk-gateway')
  })

  it('reports a missing key as a result, not a 5xx', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/models/providers/test', payload: { provider: 'openai' } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'error', error: { code: 'missing_credentials' } })
  })

  it('reports an unreachable endpoint as a result, not a 5xx', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'openai_compatible', baseUrl: 'http://127.0.0.1:1' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('error')
  })

  it('says so when a provider cannot be probed without running a prediction', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'replicate', apiKey: 'r8-x' },
      }),
    )
    expect(res.json()).toMatchObject({ status: 'unsupported', error: { code: 'listing_unsupported' } })
  })

  it('rejects an unknown provider', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/models/providers/test', payload: { provider: 'skynet' } }),
    )
    expect(res.statusCode).toBe(400)
  })
})

// ---- registration + predict ----------------------------------------------------------------

describe('self-hosted model sources', () => {
  it('registers an Ollama model with no API key and predicts against /api/chat', async () => {
    const created = await createModel({
      slug: `ollama-local-${run}`,
      name: 'Local Llama',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b' },
      ...textIo,
    })
    expect(created.statusCode).toBe(201)
    const model = created.json()
    expect(model.status).toBe('ready')
    expect(model.source.apiKey).toBeUndefined()
    expect(model.source.resolvedBaseUrl).toBe(endpoint)

    await enable(model.id)
    const res = await predict(model.slug, { prompt: 'hi there' })
    expect(res.statusCode).toBe(200)
    expect(res.json().outputs).toEqual({ text: 'OLLAMA(llama3.1:8b): hi there' })

    const chat = calls.filter((c) => c.url.startsWith('/api/chat')).at(-1)!
    expect(chat.body.model).toBe('llama3.1:8b')
    expect(chat.body.stream).toBe(false)
    expect(chat.auth).toBeNull()
  })

  it('stores a per-model baseUrl and calls it instead of the platform default', async () => {
    const created = await createModel({
      slug: `vllm-${run}`,
      name: 'vLLM gateway',
      source: {
        kind: 'provider',
        provider: 'openai_compatible',
        modelId: 'local/llama-3.1-8b',
        baseUrl: `${endpoint}/`,
        apiKey: 'sk-vllm',
      },
      ...textIo,
    })
    expect(created.statusCode).toBe(201)
    const model = created.json()
    expect(model.source.baseUrl).toBe(endpoint)
    expect(model.source.apiKey).toEqual({ set: true })

    await enable(model.id)
    const res = await predict(model.slug, { prompt: 'ping' })
    expect(res.statusCode).toBe(200)
    expect(res.json().outputs).toEqual({ text: 'GATEWAY(local/llama-3.1-8b): ping' })

    const chat = calls.filter((c) => c.url.startsWith('/v1/chat/completions')).at(-1)!
    expect(chat.auth).toBe('Bearer sk-vllm')
  })

  it('rejects a provider that has no default endpoint and no baseUrl', async () => {
    const res = await createModel({
      slug: `no-base-${run}`,
      name: 'No endpoint',
      source: { kind: 'provider', provider: 'openai_compatible', modelId: 'x' },
      ...textIo,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('missing_base_url')
  })

  it('rejects a non-http baseUrl', async () => {
    const res = await createModel({
      slug: `bad-base-${run}`,
      name: 'Bad endpoint',
      source: { kind: 'provider', provider: 'ollama', modelId: 'x', baseUrl: 'file:///etc/passwd' },
      ...textIo,
    })
    expect(res.statusCode).toBe(400)
  })

  it('refuses an endpoint in link-local space (cloud metadata)', async () => {
    const res = await createModel({
      slug: `metadata-${run}`,
      name: 'Metadata probe',
      source: { kind: 'provider', provider: 'ollama', modelId: 'x', baseUrl: 'http://169.254.169.254' },
      ...textIo,
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })

  it('refuses to probe link-local space too', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/models/providers/test',
        payload: { provider: 'openai_compatible', baseUrl: 'http://169.254.169.254' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'error', error: { code: 'ssrf_blocked' } })
  })

  it('still allows an ordinary private-network endpoint', async () => {
    // the whole point of the feature: an Ollama box on the LAN (here: loopback)
    const res = await createModel({
      slug: `lan-${run}`,
      name: 'LAN host',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: endpoint },
      ...textIo,
    })
    expect(res.statusCode).toBe(201)
  })

  it('tests a saved model with its vaulted credential', async () => {
    const created = await createModel({
      slug: `saved-probe-${run}`,
      name: 'Saved probe',
      source: { kind: 'provider', provider: 'ollama', modelId: 'qwen2.5:7b' },
      ...textIo,
    })
    const model = created.json()
    const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${model.id}/test` }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'ok', modelIdFound: true })
  })

  it('refuses to test a non-provider model', async () => {
    const created = await createModel({
      slug: `path-model-${run}`,
      name: 'Path model',
      source: { kind: 'path', path: '/mnt/models/weights.onnx' },
      ...textIo,
    })
    const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/models/${created.json().id}/test` }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('not_a_provider_model')
  })

  it('switches an existing model to a different endpoint through PATCH', async () => {
    const created = await createModel({
      slug: `switch-${run}`,
      name: 'Switchable',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b' },
      ...textIo,
    })
    const model = created.json()
    const patched = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/models/${model.id}`,
        payload: {
          source: { kind: 'provider', provider: 'openai_compatible', modelId: 'local/mistral-7b', baseUrl: endpoint },
        },
      }),
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().source).toMatchObject({
      provider: 'openai_compatible',
      modelId: 'local/mistral-7b',
      baseUrl: endpoint,
    })
  })
})

// ---- registry metadata (PLAN_8 P5) -----------------------------------------------------------

describe('registry metadata', () => {
  const REGISTRY = {
    stage: 'staging',
    framework: 'hosted_provider',
    runtime: 'ollama 0.5',
    containerImage: 'ghcr.io/acme/serve:1.2.3',
    dependencies: ['torch==2.4.0', 'transformers==4.44.0'],
    git: { repo: 'acme/churn', ref: 'main', commitSha: 'deadbeef', path: 'models/churn' },
    lineage: { datasetVersionId: 'dsv_1', experimentRunId: 'exp_9' },
    metrics: { accuracy: 0.94, f1: 0.91, notes: 'holdout set' },
    governance: {
      owner: 'ml-platform',
      approvalRequired: true,
      riskLevel: 'high',
      securityStatus: 'passed',
      deploymentPolicy: 'manual_approval',
    },
  }

  it('persists registry metadata on create and returns it on read', async () => {
    const created = await createModel({
      slug: `registry-${run}`,
      name: 'Churn with metadata',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b' },
      registry: REGISTRY,
      ...textIo,
    })
    expect(created.statusCode).toBe(201)
    expect(created.json().registry).toEqual(REGISTRY)

    const fetched = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/models/${created.json().id}` }))
    expect(fetched.json().registry).toEqual(REGISTRY)

    // the initial version carries the same metadata
    const versions = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/models/${created.json().id}/versions` }),
    )
    expect(versions.json().items[0].registry).toEqual(REGISTRY)
  })

  it('rejects an unknown stage', async () => {
    const res = await createModel({
      slug: `bad-stage-${run}`,
      name: 'Bad stage',
      source: { kind: 'provider', provider: 'ollama', modelId: 'x' },
      registry: { stage: 'yolo' },
      ...textIo,
    })
    expect(res.statusCode).toBe(400)
  })

  it('replaces metadata on PATCH and clears it with null', async () => {
    const created = await createModel({
      slug: `promote-${run}`,
      name: 'Promotable',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b' },
      registry: REGISTRY,
      ...textIo,
    })
    const id = created.json().id

    const promoted = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/models/${id}`,
        payload: { registry: { ...REGISTRY, stage: 'production' } },
      }),
    )
    expect(promoted.statusCode).toBe(200)
    expect(promoted.json().registry.stage).toBe('production')

    const cleared = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/models/${id}`, payload: { registry: null } }),
    )
    expect(cleared.json().registry).toBeNull()

    // an unrelated PATCH leaves metadata alone
    const restored = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/models/${id}`, payload: { registry: REGISTRY } }),
    )
    expect(restored.json().registry).toEqual(REGISTRY)
    const renamed = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/models/${id}`, payload: { name: 'Renamed' } }),
    )
    expect(renamed.json().registry).toEqual(REGISTRY)
  })

  it('inherits metadata into a new version unless the body sets its own', async () => {
    const created = await createModel({
      slug: `versioned-${run}`,
      name: 'Versioned',
      source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b' },
      registry: REGISTRY,
      ...textIo,
    })
    const id = created.json().id

    const inherited = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/models/${id}/versions`,
        payload: { version: '2', source: { kind: 'provider', provider: 'ollama', modelId: 'qwen2.5:7b' } },
      }),
    )
    expect(inherited.statusCode).toBe(201)
    expect(inherited.json().registry).toEqual(REGISTRY)

    const own = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/models/${id}/versions`,
        payload: {
          version: '3',
          source: { kind: 'provider', provider: 'ollama', modelId: 'qwen2.5:7b' },
          registry: { stage: 'production', metrics: { accuracy: 0.97 } },
        },
      }),
    )
    expect(own.json().registry).toEqual({ stage: 'production', metrics: { accuracy: 0.97 } })

    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/models/${id}/versions` }))
    const byVersion = Object.fromEntries(
      (versions.json().items as Array<{ version: string; registry: unknown }>).map((v) => [v.version, v.registry]),
    )
    expect(byVersion['1']).toEqual(REGISTRY)
    expect(byVersion['2']).toEqual(REGISTRY)
    expect((byVersion['3'] as { stage: string }).stage).toBe('production')
  })

  it('never exposes a credential through the versions list', async () => {
    const created = await createModel({
      slug: `versions-secret-${run}`,
      name: 'Secret keeper',
      source: {
        kind: 'provider',
        provider: 'openai_compatible',
        modelId: 'local/mistral-7b',
        baseUrl: endpoint,
        apiKey: 'sk-should-not-leak',
      },
      ...textIo,
    })
    const versions = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/models/${created.json().id}/versions` }),
    )
    const raw = versions.body
    expect(raw).not.toContain('sk-should-not-leak')
    expect(versions.json().items[0].source.apiKey).toEqual({ set: true })
  })
})
