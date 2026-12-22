import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { deployments, deployTargets, servicesDeploy } from '../src/db/schema/deployments.js'
import { alertRules, alerts } from '../src/db/schema/alerts.js'
import { gitConnections, projects } from '../src/db/schema/pipelines.js'
import { vault } from '../src/lib/vault.js'
import { supportCases } from '../src/db/schema/support.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { extractCaseIds } from '../src/modules/support/correlation.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 Phase 6 — observability and deployment correlation.
 *
 * Elasticsearch-backed candidates (logs, traces) are exercised through the
 * identifier extractor, which is the part that decides *what* gets searched and
 * is where the interesting mistakes live; the ES round trip itself belongs to
 * PLAN_7's own tests. Deployment and alert correlation, the link routes with
 * their server-side snapshots, and the technical timeline are covered end to end.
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
    payload: { email: `sc${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

async function createCase(payload: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'checkout broken', ...payload } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

/** A deploy service + one deployment that landed `minutesAgo` before now. */
async function seedDeployment(minutesAgo: number, status = 'healthy'): Promise<{ serviceId: string; deploymentId: string }> {
  const [target] = await db
    .insert(deployTargets)
    .values({ workspaceId: owner.workspaceId, name: `t-${run}-${minutesAgo}`, type: 'docker_swarm', config: {} })
    .returning()
  const [service] = await db
    .insert(servicesDeploy)
    .values({
      workspaceId: owner.workspaceId,
      slug: `payment-service-${run}-${minutesAgo}`,
      name: `payment-service-${minutesAgo}`,
      targetId: target!.id,
    })
    .returning()
  const landed = new Date(Date.now() - minutesAgo * 60_000).toISOString()
  const [deployment] = await db
    .insert(deployments)
    .values({
      workspaceId: owner.workspaceId,
      serviceId: service!.id,
      environment: 'production',
      version: 'v1.8.21',
      commitSha: 'abcdef1234567890',
      status: status as 'healthy',
      strategy: 'rolling',
      triggeredBy: { kind: 'manual' },
      startedAt: landed,
      finishedAt: landed,
      createdAt: landed,
    })
    .returning()
  return { serviceId: service!.id, deploymentId: deployment!.id }
}

async function seedAlert(minutesAgo: number): Promise<string> {
  const [rule] = await db
    .insert(alertRules)
    .values({
      workspaceId: owner.workspaceId,
      name: `checkout 5xx ${run}`,
      severity: 'critical',
      condition: { kind: 'metric', serviceId: null, query: 'x', operator: 'gt', threshold: 1 },
      channels: [],
    })
    .returning()
  const [alert] = await db
    .insert(alerts)
    .values({
      ruleId: rule!.id,
      workspaceId: owner.workspaceId,
      severity: 'critical',
      value: 12,
      threshold: 1,
      triggeredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    })
    .returning()
  return alert!.id
}

// ---- git provider mock ------------------------------------------------------
//
// On its own port and reached through the connection's `baseUrl` rather than
// GITHUB_API_BASE: vitest runs files in parallel workers, and the pipelines test
// already owns the port that env var pins. This is also the only test that
// exercises the self-hosted baseUrl path.
const GIT_MOCK_PORT = 59987
const COMMIT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const COMMIT_URL = `https://github.test/acme/web/commit/${COMMIT_SHA}`
const COMMIT_DATE = '2026-08-01T09:15:00.000Z'
let gitMock: Server

function startGitMock(): Promise<void> {
  gitMock = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.includes('/commits/')) {
      const sha = url.split('/commits/')[1]!
      if (!COMMIT_SHA.startsWith(sha)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"message":"Not Found"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          sha: COMMIT_SHA,
          html_url: COMMIT_URL,
          commit: { message: 'fix: guard the null cart total\n\nlonger body', author: { name: 'Rin', date: COMMIT_DATE } },
          author: { login: 'rin', avatar_url: 'https://avatars.test/rin.png' },
        }),
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"message":"Not Found"}')
  })
  return new Promise((resolve) => gitMock.listen(GIT_MOCK_PORT, '127.0.0.1', () => resolve()))
}

/** A git connection pointed at the mock, plus a project on it. */
async function seedProject(workspaceId: string, slug: string): Promise<string> {
  const [conn] = await db
    .insert(gitConnections)
    .values({
      workspaceId,
      provider: 'github',
      authType: 'pat',
      accountLogin: 'acme',
      baseUrl: `http://127.0.0.1:${GIT_MOCK_PORT}`,
    })
    .returning()
  await vault.put(workspaceId, 'pipeline', conn!.id, 'token', 'test-token')
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId,
      slug,
      name: slug,
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      pipelineSource: { type: 'visual', definition: { jobs: [] } },
      webhookToken: `wt-${slug}`,
    })
    .returning()
  return project!.id
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  await startGitMock()
})

afterAll(async () => {
  await app.close()
  await new Promise<void>((resolve) => gitMock.close(() => resolve()))
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('identifier extraction', () => {
  it('pulls trace ids out of a traceparent, a labelled field and a failing request', async () => {
    const traceId = 'a'.repeat(32)
    const caseId = await createCase({
      description: `it broke. traceparent: 00-${traceId}-bbbbbbbbbbbbbbbb-01`,
    })
    const row = (await db.select().from(supportCases).where(eq(supportCases.id, caseId)).limit(1))[0]!

    // evidence carries the richer signals: a failing call with its own ids
    const otherTrace = 'c'.repeat(32)
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/evidence`,
        payload: {
          kind: 'browser_report',
          summary: 'captured',
          payload: {
            errors: [{ message: 'TypeError: cannot read total' }],
            network: [
              { method: 'POST', url: 'https://shop.test/api/checkout', status: 500, traceId: otherTrace },
              // a *successful* request's id is noise and must not be collected
              { method: 'GET', url: 'https://shop.test/api/cart', status: 200, traceId: 'd'.repeat(32) },
            ],
          },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)

    const ids = await extractCaseIds(owner.workspaceId, row)
    expect(ids.traceIds).toContain(traceId)
    expect(ids.traceIds).toContain(otherTrace)
    expect(ids.traceIds).not.toContain('d'.repeat(32))
    expect(ids.endpoints).toContain('https://shop.test/api/checkout')
    expect(ids.errorStatuses).toContain(500)
    expect(ids.errorMessages[0]).toContain('TypeError')
  })
})

describe('deployment correlation', () => {
  it('scores a deploy that landed just before the symptom above one three hours earlier', async () => {
    const near = await seedDeployment(4)
    await seedDeployment(400) // outside the window entirely

    const caseId = await createCase({ title: 'payments failing', serviceId: near.serviceId })
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/correlations` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()

    const deploys = body.candidates.filter((c: { targetType: string }) => c.targetType === 'deployment')
    expect(deploys.length).toBeGreaterThan(0)
    const found = deploys.find((c: { targetId: string }) => c.targetId === near.deploymentId)
    expect(found).toBeTruthy()
    // the claim being made is proximity, and it is always spelled out
    expect(found.signals.join(' ')).toMatch(/before the first symptom/)
    expect(found.confidence).toBe('high')
    // the 400-minutes-ago deploy is outside DEPLOY_WINDOW_MINUTES
    expect(deploys).toHaveLength(1)
  })

  it('weights a deployment lower when the case names no service', async () => {
    await seedDeployment(10)
    const caseId = await createCase({ title: 'something is slow' })
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/correlations` }))
    const deploys = res.json().candidates.filter((c: { targetType: string }) => c.targetType === 'deployment')
    expect(deploys.length).toBeGreaterThan(0)
    // same-workspace-only match caps at half the proximity score
    expect(deploys[0].score).toBeLessThanOrEqual(0.5)
  })
})

describe('alert correlation', () => {
  it('surfaces an alert that fired inside the window and links it with a server-built snapshot', async () => {
    const alertId = await seedAlert(3)
    const caseId = await createCase({ title: 'checkout 500s' })

    const correlations = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/correlations` }),
    )
    const candidate = correlations
      .json()
      .candidates.find((c: { targetType: string; targetId: string }) => c.targetType === 'alert' && c.targetId === alertId)
    expect(candidate).toBeTruthy()

    // the link body names only an id — everything rendered later is read server-side
    const link = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-alert`,
        payload: { alertId, note: 'same window' },
      }),
    )
    expect(link.statusCode, link.body).toBe(201)
    expect(link.json().data.severity).toBe('critical')
    expect(link.json().data.title).toContain('checkout 5xx')

    // re-linking updates the snapshot instead of stacking a duplicate row
    const again = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/link-alert`, payload: { alertId } }),
    )
    expect(again.statusCode).toBe(201)
    const links = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-links` }),
    )
    expect(links.json().items.filter((l: { targetId: string }) => l.targetId === alertId)).toHaveLength(1)
  })

  it('refuses to link a deployment from another workspace', async () => {
    const other = await register('outsider')
    const caseId = await createCase({ title: 'cross tenant' })
    const [target] = await db
      .insert(deployTargets)
      .values({ workspaceId: other.workspaceId, name: `x-${run}`, type: 'docker_swarm', config: {} })
      .returning()
    const [service] = await db
      .insert(servicesDeploy)
      .values({ workspaceId: other.workspaceId, slug: `theirs-${run}`, name: 'theirs', targetId: target!.id })
      .returning()
    const [deployment] = await db
      .insert(deployments)
      .values({
        workspaceId: other.workspaceId,
        serviceId: service!.id,
        environment: 'production',
        version: 'v1',
        status: 'healthy',
        strategy: 'rolling',
        triggeredBy: { kind: 'manual' },
      })
      .returning()

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-deployment`,
        payload: { deploymentId: deployment!.id },
      }),
    )
    expect(res.statusCode).toBe(404)
  })
})

describe('commit links', () => {
  it('links a commit with a server-built snapshot', async () => {
    const projectId = await seedProject(owner.workspaceId, `web-${run}`)
    const caseId = await createCase({ title: 'cart total is NaN' })

    // the request names a project and a sha; title, author, date and permalink
    // are all read from the provider, never taken from the body
    const link = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-commit`,
        payload: { projectId, sha: COMMIT_SHA.slice(0, 7), note: 'the fix' },
      }),
    )
    expect(link.statusCode, link.body).toBe(201)
    const data = link.json().data
    expect(data.title).toContain('fix: guard the null cart total')
    expect(data.title).not.toContain('longer body') // subject line only
    expect(data.detail).toContain('Rin')
    expect(data.url).toBe(COMMIT_URL)
    expect(data.href).toBeNull() // a permalink is not an internal route
    expect(data.at).toBe(COMMIT_DATE)
    expect(data.degraded).toBe(false)
    // the abbreviated sha in the request expands to the canonical one, or the
    // two spellings would become two rows for one commit
    expect(link.json().targetId).toBe(`${projectId}:${COMMIT_SHA}`)

    const again = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-commit`,
        payload: { projectId, sha: COMMIT_SHA },
      }),
    )
    expect(again.statusCode).toBe(201)
    const links = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-links` }))
    expect(links.json().items.filter((l: { targetType: string }) => l.targetType === 'commit')).toHaveLength(1)
  })

  it('refuses a commit from another workspace’s project', async () => {
    const other = await register('commit-outsider')
    const theirProject = await seedProject(other.workspaceId, `theirs-${run}`)
    const caseId = await createCase({ title: 'cross tenant commit' })

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-commit`,
        payload: { projectId: theirProject, sha: COMMIT_SHA },
      }),
    )
    expect(res.statusCode).toBe(404)

    // the auto-linker resolves through the same loader, so a token naming another
    // tenant's project writes nothing rather than reaching across the boundary
    const note = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: `see [[commit:${theirProject}:${COMMIT_SHA}]]`, direction: 'internal' },
      }),
    )
    expect(note.statusCode).toBe(201)
    const links = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-links` }))
    expect(links.json().items.filter((l: { targetType: string }) => l.targetType === 'commit')).toHaveLength(0)
  })

  it('turns a token in an internal note into a link row, and refuses one on a reply', async () => {
    const projectId = await seedProject(owner.workspaceId, `notes-${run}`)
    const caseId = await createCase({ title: 'checkout regression' })

    const note = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: `rolled back by [[commit:${projectId}:${COMMIT_SHA}]]`, direction: 'internal' },
      }),
    )
    expect(note.statusCode, note.body).toBe(201)
    // the token survives in the body verbatim — the chip is rendered from the link
    expect(note.json().body).toContain(`[[commit:${projectId}:`)

    const links = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-links` }))
    const commitLink = links.json().items.find((l: { targetType: string }) => l.targetType === 'commit')
    expect(commitLink.targetId).toBe(`${projectId}:${COMMIT_SHA}`)
    expect(commitLink.data.shortSha).toBe(COMMIT_SHA.slice(0, 7))

    // a reply to the customer carrying one is refused outright, not silently stripped
    const reply = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/messages`,
        payload: { body: `fixed in [[commit:${projectId}:${COMMIT_SHA}]]`, direction: 'outbound' },
      }),
    )
    expect(reply.statusCode).toBe(400)
    expect(reply.json().error.code).toBe('commit_token_outbound')

    // a resolution summary may carry one; it links the same way
    const resolved = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/support/cases/${caseId}`,
        payload: { status: 'resolved', resolutionSummary: `shipped [[commit:${projectId}:${COMMIT_SHA}]]` },
      }),
    )
    expect(resolved.statusCode, resolved.body).toBe(200)

    // and it sits in the timeline at the COMMIT's date, not at link time
    const timeline = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-timeline` }),
    )
    const entry = timeline.json().items.find((i: { kind: string }) => i.kind === 'commit')
    expect(entry.at).toBe(COMMIT_DATE)
    expect(entry.at < timeline.json().items[0].at || entry.at < new Date().toISOString()).toBe(true)
  })
})

describe('technical timeline', () => {
  it('places a linked deployment at the deployment’s own time, before the case was opened', async () => {
    const near = await seedDeployment(30)
    const caseId = await createCase({ title: 'after the deploy', serviceId: near.serviceId })
    const link = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-deployment`,
        payload: { deploymentId: near.deploymentId },
      }),
    )
    expect(link.statusCode, link.body).toBe(201)

    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/technical-timeline` }),
    )
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<{ kind: string; at: string }>
    const deployEntry = items.find((i) => i.kind === 'deployment')
    const createdEntry = items.find((i) => i.kind === 'case')
    expect(deployEntry).toBeTruthy()
    expect(createdEntry).toBeTruthy()
    // ordered by the resource's own timestamp, not by when someone linked it
    expect(items.indexOf(deployEntry!)).toBeLessThan(items.indexOf(createdEntry!))
  })
})

describe('AI case context', () => {
  it('carries linked technical resources into the prompt context', async () => {
    const near = await seedDeployment(6)
    const caseId = await createCase({ title: 'context check', serviceId: near.serviceId })
    await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/link-deployment`,
        payload: { deploymentId: near.deploymentId },
      }),
    )
    const row = (await db.select().from(supportCases).where(eq(supportCases.id, caseId)).limit(1))[0]!
    const { caseContext } = await import('../src/modules/support/ai.js')
    const context = await caseContext(owner.workspaceId, row)
    expect(context).toContain('Linked technical resources')
    expect(context).toContain('[deployment]')
    expect(context).toContain('v1.8.21')
  })
})

describe('what shipped (docs/CI_GAPS.md B3)', () => {
  it('reads the linked deployment back to its build, and names a deploy with no build as such', async () => {
    const near = await seedDeployment(12)
    const caseId = await createCase({ title: 'what shipped', serviceId: near.serviceId })
    await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${caseId}/link-deployment`, payload: { deploymentId: near.deploymentId } }),
    )
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/what-shipped` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.releases).toHaveLength(1)
    const r = body.releases[0]
    expect(r).toMatchObject({ deploymentId: near.deploymentId, linked: true, version: 'v1.8.21', build: null, findings: [] })
    // a manual version has no release behind it — said, not hidden
    expect(r.diffNote).toMatch(/no release behind it/)
  })

  it('says when a case names nothing that deploys', async () => {
    const caseId = await createCase({ title: 'nothing deploys' })
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/what-shipped` }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ releases: [], note: expect.stringMatching(/no deployment is linked/) })
  })
})
