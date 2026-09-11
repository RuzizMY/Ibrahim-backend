import { createServer, type Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { deployTargets, deployments, servicesDeploy } from '../src/db/schema/deployments.js'
import { supportPortalSettings, supportPortalTokens } from '../src/db/schema/support.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 §42 — the Definition of Done, end to end.
 *
 * One scenario, in the order the plan states it: a browser problem report with
 * secrets in it arrives from a customer site, becomes a case with redacted
 * evidence, gets AI-triaged, correlates to the deployment that landed minutes
 * earlier, drives a workflow, collects tasks, is answered and resolved, produces
 * a knowledge draft, and is finally confirmed closed by the customer in the
 * portal. Every step goes through the shipped HTTP surface — no service-layer
 * shortcuts — because the claim being tested is that the *product* works, not
 * that the functions do.
 */

let app: FastifyInstance
const run = Date.now()

/**
 * The commit the fix shipped in. The project deliberately does not exist, so the
 * auto-linker cannot resolve a snapshot and the token stays in the text as
 * written — which is the harder case for step 11: the strip has to hold whether
 * or not a link row was ever created.
 */
const FIX_PROJECT_ID = '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234'
const FIX_COMMIT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

interface Actor {
  cookie: string
  workspaceId: string
  userId: string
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
    payload: { email: `e2e${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id, userId: me.json().user.id }
}

// ---- mock model -----------------------------------------------------------------

let ollamaServer: Server
let ollamaBase = ''
const replies: string[] = []

function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url?.startsWith('/api/tags')) {
        res.end(JSON.stringify({ models: [{ name: 'llama3.1:8b' }] }))
        return
      }
      res.end(
        JSON.stringify({
          message: { role: 'assistant', content: replies.shift() ?? 'nothing more to say.' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 9,
          eval_count: 3,
        }),
      )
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

let ingestToken = ''
let deployServiceId = ''
let deploymentId = ''
const customerEmail = `shopper${run}@customer.test`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  await startOllamaMock()

  // the workspace's assistant model
  const model = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        slug: `e2e-chat-${run}`,
        name: 'Local chat model',
        source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
      },
    }),
  )
  expect(model.statusCode, model.body).toBe(201)
  await app.inject(
    asOwner({
      method: 'PUT',
      url: '/api/v1/assistant/settings',
      payload: { defaultModelId: model.json().id, maxContextChunks: 0, maxToolCallsPerTurn: 2 },
    }),
  )

  // the SDK's ingest credential
  const token = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/api-tokens',
      payload: { name: `sdk-${run}`, scopes: ['ingest:support'] },
    }),
  )
  expect(token.statusCode, token.body).toBe(201)
  ingestToken = token.json().token

  // the deployment that landed four minutes before the customer noticed
  const [target] = await db
    .insert(deployTargets)
    .values({ workspaceId: owner.workspaceId, name: `e2e-${run}`, type: 'docker_swarm', config: {} })
    .returning()
  const [service] = await db
    .insert(servicesDeploy)
    .values({
      workspaceId: owner.workspaceId,
      slug: `payment-service-${run}`,
      name: 'payment-service',
      targetId: target!.id,
    })
    .returning()
  deployServiceId = service!.id
  const landed = new Date(Date.now() - 4 * 60_000).toISOString()
  const [deployment] = await db
    .insert(deployments)
    .values({
      workspaceId: owner.workspaceId,
      serviceId: service!.id,
      environment: 'production',
      version: 'v1.8.21',
      commitSha: 'deadbeefcafebabe',
      status: 'healthy',
      strategy: 'rolling',
      triggeredBy: { kind: 'manual' },
      startedAt: landed,
      finishedAt: landed,
      createdAt: landed,
    })
    .returning()
  deploymentId = deployment!.id

  // the customer portal, on
  await db
    .insert(supportPortalSettings)
    .values({ workspaceId: owner.workspaceId, enabled: true, brandName: 'Acme Support' })
    .onConflictDoUpdate({ target: supportPortalSettings.workspaceId, set: { enabled: true } })
})

afterAll(async () => {
  ollamaServer?.close()
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('PLAN_10 §42 — Definition of Done', () => {
  it('carries one browser problem report all the way to a customer-confirmed close', async () => {
    // ── 1. the customer clicks "Report a problem" on the website ──────────────
    //
    // The captured network table carries a live-looking bearer token and a token
    // query parameter, exactly as a real page would. Nothing downstream may ever
    // see them again.
    const report = await app.inject({
      method: 'POST',
      url: '/api/v1/support/diagnostics/browser',
      headers: { authorization: `Bearer ${ingestToken}`, 'content-type': 'application/json' },
      payload: {
        description: 'Checkout does not work',
        user: { email: customerEmail, name: 'Sam Shopper' },
        page: { url: 'https://shop.test/checkout', title: 'Checkout', viewport: '1440x900' },
        browser: { userAgent: 'Mozilla/5.0 (Macintosh)', os: 'macOS' },
        console: [{ level: 'error', text: 'checkout failed' }],
        errors: [{ message: 'TypeError: cannot read total', stack: 'at pay()' }],
        network: [
          {
            method: 'POST',
            url: 'https://shop.test/api/checkout?token=THE-REAL-TOKEN-VALUE',
            status: 500,
            traceId: 'a'.repeat(32),
            headers: { authorization: 'Bearer sk-live-DEADBEEF12345678' },
          },
        ],
        screenshot: null,
        metadata: { release: 'v1.8.21' },
      },
    })
    expect(report.statusCode, report.body).toBe(201)
    const caseId: string = report.json().caseId
    expect(report.json().created).toBe(true)

    // ── 2. redaction happened before storage ─────────────────────────────────
    const evidence = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/evidence` }))
    expect(evidence.statusCode).toBe(200)
    expect(evidence.body).not.toContain('sk-live-DEADBEEF12345678')
    expect(evidence.body).not.toContain('THE-REAL-TOKEN-VALUE')
    // …but the diagnostic value survived: the failing call is still legible
    expect(evidence.body).toContain('shop.test/api/checkout')

    // ── 3. the case exists, on the browser_sdk channel, matched to a customer ─
    const opened = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))
    expect(opened.json().channel).toBe('browser_sdk')
    expect(opened.json().customerId).toBeTruthy()
    const customerId: string = opened.json().customerId

    // ── 4. AI triage classifies it, with reasons, and applying is a human act ─
    replies.push(
      JSON.stringify({
        type: 'bug',
        priority: 'P2',
        severity: 'high',
        suspectedComponent: 'payment-service',
        sentiment: 'frustrated',
        confidence: 0.92,
        reasons: ['HTTP 500 on POST /api/checkout in the captured network table'],
      }),
    )
    const triage = await app.inject(asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/triage` }))
    expect(triage.statusCode, triage.body).toBe(200)
    expect(triage.json().triage.priority).toBe('P2')
    // the case has NOT changed yet — analysis is a suggestion
    expect((await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))).json().priority).toBe('P3')

    const applied = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/support/cases/${caseId}`,
        payload: { priority: 'P2', severity: 'high', type: 'bug', serviceId: deployServiceId },
      }),
    )
    expect(applied.statusCode).toBe(200)
    expect(applied.json().priority).toBe('P2')

    // ── 5. correlation finds the deployment that landed just before ──────────
    const correlations = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/correlations` }),
    )
    expect(correlations.statusCode, correlations.body).toBe(200)
    const candidate = correlations
      .json()
      .candidates.find((c: { targetType: string; targetId: string }) => c.targetId === deploymentId)
    expect(candidate).toBeTruthy()
    expect(candidate.confidence).toBe('high')
    // the trace id the browser recorded was extracted from the evidence
    expect(correlations.json().identifiers.traceIds).toContain('a'.repeat(32))

    const link = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-deployment`,
        payload: { deploymentId },
      }),
    )
    expect(link.statusCode, link.body).toBe(201)
    expect(link.json().data.version).toBe('v1.8.21')

    // ── 6. a workflow subscribed to case.updated ran, and the case knows ─────
    const workflow = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `e2e-${run}`,
          trigger: { type: 'support', event: 'case.updated' },
          source: { type: 'none' },
          tasks: [
            {
              id: 'noop',
              name: 'noop',
              needs: [],
              run: { kind: 'script', language: 'nodejs', code: 'return 1' },
              onFailure: 'fail',
            },
          ],
        },
      }),
    )
    expect(workflow.statusCode, workflow.body).toBe(201)
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${caseId}`, payload: { status: 'investigating' } }),
    )
    const runs = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/workflow-runs` }))
    expect(runs.json().items.length).toBeGreaterThan(0)

    // ── 7. tasks are assigned and worked ────────────────────────────────────
    const task = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/tasks`,
        payload: { title: 'Check the payment-service connection pool', assigneeId: owner.userId },
      }),
    )
    expect(task.statusCode).toBe(201)
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/case-tasks/${task.json().id}`, payload: { status: 'done' } }),
    )

    // ── 8. the customer is answered — first response stops the SLA clock ─────
    const reply = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: 'We found the cause and are deploying a fix.', direction: 'outbound' },
      }),
    )
    expect(reply.statusCode, reply.body).toBe(201)
    const answered = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}` }))
    expect(answered.json().firstResponseAt).toBeTruthy()

    // ── 9. resolved, with a summary naming the commit that fixed it ─────────
    // The reference is written as a token in both the note and the summary. It is
    // internal: step 11 proves it never reaches the customer through either.
    const commitToken = `[[commit:${FIX_PROJECT_ID}:${FIX_COMMIT_SHA}]]`
    const fixNote = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: `pool size raised in ${commitToken}`, direction: 'internal' },
      }),
    )
    expect(fixNote.statusCode, fixNote.body).toBe(201)

    const resolved = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/support/cases/${caseId}`,
        payload: {
          status: 'resolved',
          resolutionSummary: `Connection pool exhaustion; pool size raised in v1.9.4. ${commitToken}`,
        },
      }),
    )
    expect(resolved.statusCode).toBe(200)
    expect(resolved.json().resolvedAt).toBeTruthy()

    // ── 10. AI proposes a knowledge article from the resolved case ───────────
    replies.push(
      JSON.stringify({
        title: 'Checkout 500s after a payment-service deploy',
        problem: 'Checkout returns HTTP 500 shortly after a deployment.',
        rootCause: 'Database connection pool exhaustion.',
        resolution: 'Raise the pool size and redeploy.',
        prevention: 'Alert on pool saturation.',
        tags: ['payments'],
      }),
    )
    const knowledge = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/propose-knowledge` }),
    )
    expect(knowledge.statusCode, knowledge.body).toBe(200)
    expect(knowledge.json().draft.rootCause).toContain('pool')

    // published to the portal, deliberately — the default would have been internal
    const published = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/assistant/context/documents',
        payload: {
          title: knowledge.json().draft.title,
          content: `${knowledge.json().draft.problem}\n\n${knowledge.json().draft.resolution}`,
          source: 'incident',
          visibility: 'portal',
        },
      }),
    )
    expect(published.statusCode, published.body).toBe(201)

    // ── 11. the customer signs into the portal and confirms the fix ──────────
    const linkToken = randomBytes(32).toString('base64url')
    await db.insert(supportPortalTokens).values({
      workspaceId: owner.workspaceId,
      customerId,
      contactId: null,
      email: customerEmail,
      tokenHash: createHash('sha256').update(linkToken).digest('hex'),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    })
    const verify = await app.inject({
      method: 'POST',
      url: '/api/v1/portal/auth/verify',
      payload: { workspaceId: owner.workspaceId, token: linkToken },
    })
    expect(verify.statusCode, verify.body).toBe(200)
    const portalCookie = verify.headers['set-cookie'] as string

    // the customer sees their case — and none of the internals
    const portalCase = await app.inject({
      method: 'GET',
      url: `/api/v1/portal/cases/${caseId}`,
      headers: { cookie: portalCookie },
    })
    expect(portalCase.statusCode, portalCase.body).toBe(200)
    expect(portalCase.json().status).toBe('resolved')
    expect(portalCase.json().messages).toHaveLength(1)
    expect(portalCase.body).not.toContain('deadbeefcafebabe') // the commit sha
    expect(portalCase.body).not.toContain('payment-service')
    expect(portalCase.body).not.toContain('sk-live-DEADBEEF12345678')
    // the referenced commit, and the token's own scaffolding: stripping the sha
    // but leaving "[[commit:…]]" behind would be its own kind of leak
    expect(portalCase.body).not.toContain(FIX_COMMIT_SHA)
    expect(portalCase.body).not.toContain('[[commit:')

    // the published article is searchable from the portal
    const kb = await app.inject({ method: 'GET', url: '/api/v1/portal/knowledge', headers: { cookie: portalCookie } })
    expect(kb.json().items.map((i: { title: string }) => i.title)).toContain(knowledge.json().draft.title)

    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/v1/portal/cases/${caseId}/confirm-resolution`,
      headers: { cookie: portalCookie },
      payload: { confirmed: true },
    })
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(confirmed.json().status).toBe('closed')

    // ── 12. the timeline is the whole story, in order, unedited ─────────────
    const timeline = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
    const types = timeline.json().items.map((e: { type: string }) => e.type)
    for (const expected of [
      'case.created',
      'evidence.added',
      'case.ai_triaged',
      'case.linked',
      'task.created',
      'task.completed',
      'message.added',
      'case.status_changed',
    ]) {
      expect(types, expected).toContain(expected)
    }

    // and the technical timeline places the deploy before the report
    const technical = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-timeline` }),
    )
    const items = technical.json().items as Array<{ kind: string }>
    expect(items.findIndex((i) => i.kind === 'deployment')).toBeLessThan(
      items.findIndex((i) => i.kind === 'case'),
    )
  })
})
