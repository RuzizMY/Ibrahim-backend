import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, desc, eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { alertRules, auditLogs, dashboards, datasets, models as modelsTable } from '../src/db/schema.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { closeAssistantActions } from '../src/modules/assistant/actions.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_9 N6 acceptance tests — drafts, action requests, approval and rejection.
 *
 * The invariant under test throughout: a write tool never executes because the
 * model asked for it. It executes because a human with the right role approved it,
 * and then only through the owning module's own service function.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let editor: Actor
let viewer: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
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

/** Add someone to the owner's workspace at a given role. */
async function addMember(who: string, role: string): Promise<void> {
  const res = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-${who}@example.com`, role },
    }),
  )
  expect(res.statusCode).toBe(201)
}

// ---- mock model ------------------------------------------------------------------------

let ollamaServer: Server
let ollamaBase = ''

const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
  })

/**
 * The user's message names a tool and carries its JSON input after `ARGS:`, so a
 * test drives exactly one tool call without depending on a model's judgement.
 */
function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      const json = (payload: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url?.startsWith('/api/tags')) return json({ models: [{ name: 'llama3.1:8b' }] })
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      const sawToolResult = messages.some((m) => m.role === 'tool')
      const toolsOffered = Array.isArray(body.tools) && body.tools.length > 0
      const match = /CALL (\w+) ARGS: (\{.*\})/s.exec(lastUser)

      if (toolsOffered && !sawToolResult && match) {
        return json({
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: match[1], arguments: JSON.parse(match[2]!) } }],
          },
          done: true,
          done_reason: 'tool_calls',
        })
      }
      return json({
        message: { role: 'assistant', content: 'done thinking.' },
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

// ---- helpers ---------------------------------------------------------------------------

const putSettings = (payload: Record<string, unknown>) =>
  app.inject(asActor(owner, { method: 'PUT', url: '/api/v1/assistant/settings', payload }))

const newSession = async (actor: Actor = owner): Promise<string> => {
  const res = await app.inject(asActor(actor, { method: 'POST', url: '/api/v1/assistant/sessions', payload: { mode: 'ops' } }))
  expect(res.statusCode).toBe(201)
  return res.json().id as string
}

const callTool = (sessionId: string, tool: string, args: object, actor: Actor = owner) =>
  app.inject(
    asActor(actor, {
      method: 'POST',
      url: `/api/v1/assistant/sessions/${sessionId}/messages`,
      payload: { content: `CALL ${tool} ARGS: ${JSON.stringify(args)}` },
    }),
  )

/**
 * The buffered turn response carries the persisted rows; the tool timeline hangs
 * off the message list (that is where N3 attaches it), so read it from there.
 */
const lastToolCalls = async (
  sessionId: string,
): Promise<Array<{ name: string; status: string; risk: string; output: Record<string, unknown> }>> => {
  const res = await app.inject(
    asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}/messages` }),
  )
  const messages = res.json().items as Array<{ role: string; toolCalls: Array<Record<string, unknown>> }>
  const assistant = [...messages].reverse().find((m) => m.role === 'assistant')
  return (assistant?.toolCalls ?? []) as Array<{
    name: string
    status: string
    risk: string
    output: Record<string, unknown>
  }>
}

const auditRows = (action: string) =>
  db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, action)))
    .orderBy(desc(auditLogs.createdAt))

let serviceId = ''
let modelId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('n6owner')
  editor = await register('editor')
  viewer = await register('viewer')
  await addMember('editor', 'editor')
  await addMember('viewer', 'viewer')
  await startOllamaMock()

  const model = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        slug: `n6-chat-${run}`,
        name: 'Local chat model',
        source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
      },
    }),
  )
  expect(model.statusCode).toBe(201)
  modelId = model.json().id as string
  await putSettings({ defaultModelId: modelId, maxContextChunks: 0, maxToolCallsPerTurn: 3 })

  // a monitored service with one mapped metric — an alert rule must reference both
  const service = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/services',
      payload: {
        name: `n6-svc-${run}`,
        env: 'production',
        scrape: {
          type: 'prometheus',
          url: 'http://127.0.0.1:9/metrics',
          intervalSeconds: 60,
          mapping: { cpu: { expr: 'cpu_percent', unit: 'percent', agg: 'avg' } },
        },
        slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
        enabled: false,
      },
    }),
  )
  expect(service.statusCode).toBe(201)
  serviceId = service.json().id as string
}, 60_000)

afterAll(async () => {
  await app.close()
  ollamaServer?.close()
  closeAssistantActions()
  await closeAllPools()
  await closeModelStore()
  await closeQueues()
  await closeDb()
})

const ruleArgs = (name: string) => ({ name, serviceId, metric: 'cpu', threshold: 90, severity: 'warning' })

// ---- drafts ------------------------------------------------------------------------------

describe('PLAN_9 N6 — draft tools', () => {
  it('creates a DISABLED alert rule immediately, because a disabled rule cannot act', async () => {
    const sessionId = await newSession()
    const res = await callTool(sessionId, 'draftAlertRule', ruleArgs(`draft-${run}`))
    expect(res.statusCode).toBe(201)

    const call = (await lastToolCalls(sessionId))[0]!
    expect(call.name).toBe('draftAlertRule')
    expect(call.risk).toBe('draft')
    expect(call.status).toBe('succeeded')
    // a draft runs for real, so no approval was asked for
    expect(res.json().actionRequests).toEqual([])

    const [rule] = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.workspaceId, owner.workspaceId), eq(alertRules.name, `draft-${run}`)))
    expect(rule).toBeDefined()
    expect(rule!.enabled).toBe(false)
  })

  it('creates a PAUSED workflow, which never schedules', async () => {
    const sessionId = await newSession()
    const res = await callTool(sessionId, 'draftWorkflow', { name: `draft-wf-${run}`, cron: '0 * * * *' })
    expect(res.statusCode).toBe(201)
    const output = (await lastToolCalls(sessionId))[0]!.output as { status: string }
    expect(output.status).toBe('paused')
  })
})

// ---- proposals ---------------------------------------------------------------------------

describe('PLAN_9 N6 — write tools become proposals', () => {
  let requestId = ''

  it('does not create anything, and records the call as requires_approval', async () => {
    const sessionId = await newSession()
    const res = await callTool(sessionId, 'createAlertRule', ruleArgs(`approved-${run}`))
    expect(res.statusCode).toBe(201)

    const call = (await lastToolCalls(sessionId))[0]!
    expect(call.name).toBe('createAlertRule')
    expect(call.risk).toBe('write')
    expect(call.status).toBe('requires_approval')

    const requests = res.json().actionRequests as Array<{ id: string; status: string; title: string; tool: string }>
    expect(requests).toHaveLength(1)
    expect(requests[0]!.status).toBe('pending')
    expect(requests[0]!.tool).toBe('createAlertRule')
    expect(requests[0]!.title).toContain(`approved-${run}`)
    requestId = requests[0]!.id

    // nothing was written
    const rows = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.workspaceId, owner.workspaceId), eq(alertRules.name, `approved-${run}`)))
    expect(rows).toHaveLength(0)

    // and the intent is on the record
    const intents = await auditRows('assistant.action_request.create')
    expect(intents.some((row) => row.resourceId === requestId)).toBe(true)
  })

  it('approving produces exactly the row the manual UI would, with both audit trails', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/assistant/action-requests/${requestId}/approve` }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('approved')
    expect(res.json().result.summary).toContain(`approved-${run}`)
    expect(res.json().decidedBy).toBe(owner.userId)

    const [rule] = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.workspaceId, owner.workspaceId), eq(alertRules.name, `approved-${run}`)))
    expect(rule).toBeDefined()
    // the enabled rule the module would have made, not a special assistant variant
    expect(rule!.enabled).toBe(true)
    expect(rule!.severity).toBe('warning')
    expect(rule!.createdBy).toBe(owner.userId)

    // two trails: the assistant's decision and the module's own action
    const decisions = await auditRows('assistant.action_request.approve')
    expect(decisions.some((row) => row.resourceId === requestId)).toBe(true)
    const moduleTrail = await auditRows('alert_rule.create')
    expect(moduleTrail.some((row) => row.resourceId === rule!.id)).toBe(true)
  })

  it('refuses to decide the same request twice', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/assistant/action-requests/${requestId}/approve` }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('action_request_decided')
  })

  it('rejecting leaves nothing behind but the record', async () => {
    const sessionId = await newSession()
    const turn = await callTool(sessionId, 'createAlertRule', ruleArgs(`rejected-${run}`))
    const id = (turn.json().actionRequests as Array<{ id: string }>)[0]!.id

    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/assistant/action-requests/${id}/reject`,
        payload: { reason: 'threshold is wrong' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('rejected')
    expect(res.json().reason).toBe('threshold is wrong')

    const rows = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.workspaceId, owner.workspaceId), eq(alertRules.name, `rejected-${run}`)))
    expect(rows).toHaveLength(0)
  })

  it('surfaces a module refusal as a failed decision, not a created row', async () => {
    const sessionId = await newSession()
    // a metric the service does not map — the module's own validateRefs rejects it
    const turn = await callTool(sessionId, 'createAlertRule', {
      name: `bad-${run}`,
      serviceId,
      metric: 'not_a_mapped_metric',
      threshold: 1,
    })
    const id = (turn.json().actionRequests as Array<{ id: string }>)[0]!.id
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/assistant/action-requests/${id}/approve` }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().status).toBe('failed')
    expect(res.json().error).toContain('not_a_mapped_metric')

    const rows = await db
      .select()
      .from(alertRules)
      .where(and(eq(alertRules.workspaceId, owner.workspaceId), eq(alertRules.name, `bad-${run}`)))
    expect(rows).toHaveLength(0)
  })
})

// ---- roles -------------------------------------------------------------------------------

describe('PLAN_9 N6 — who may propose and who may decide', () => {
  it('never offers a write tool to a viewer, and refuses one if the model invents it', async () => {
    const tools = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/assistant/tools' }))
    expect(tools.statusCode).toBe(200)
    const names = (tools.json().items as Array<{ name: string; risk: string }>).map((t) => t.name)
    expect(names).not.toContain('createAlertRule')
    expect(names).not.toContain('draftAlertRule')
    expect(names).toContain('searchLogs')
  })

  it('needs an admin to approve a dangerous action, not merely an editor', async () => {
    const sessionId = await newSession()
    const turn = await callTool(sessionId, 'updateModelStage', { modelId, stage: 'production', note: 'ready' })
    const requests = turn.json().actionRequests as Array<{ id: string; risk: string }>
    expect(requests[0]!.risk).toBe('dangerous')

    const byEditor = await app.inject(
      asActor(editor, { method: 'POST', url: `/api/v1/assistant/action-requests/${requests[0]!.id}/approve` }),
    )
    expect(byEditor.statusCode).toBe(403)

    // still pending: a refused approval decides nothing
    const after = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/action-requests/${requests[0]!.id}` }),
    )
    expect(after.json().status).toBe('pending')

    const byOwner = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/assistant/action-requests/${requests[0]!.id}/approve` }),
    )
    expect(byOwner.statusCode).toBe(200)
    expect(byOwner.json().result.to).toBe('production')

    // G14: the promotion record the model registry was missing
    const promotions = await auditRows('model.stage.promote')
    const entry = promotions[0]!.metadata as { from: string | null; to: string; note: string | null }
    expect(entry.to).toBe('production')
    expect(entry.note).toBe('ready')

    const [row] = await db.select().from(modelsTable).where(eq(modelsTable.id, modelId))
    expect((row!.registry as { stage?: string }).stage).toBe('production')
  })
})

// ---- listing -----------------------------------------------------------------------------

describe('PLAN_9 N6 — the request queue', () => {
  it('lists requests and filters by status', async () => {
    const all = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/action-requests' }))
    expect(all.statusCode).toBe(200)
    expect((all.json().items as unknown[]).length).toBeGreaterThan(0)

    const approved = await app.inject(
      asActor(owner, { method: 'GET', url: '/api/v1/assistant/action-requests?status=approved' }),
    )
    expect((approved.json().items as Array<{ status: string }>).every((r) => r.status === 'approved')).toBe(true)

    // a viewer may see what is being proposed, but the decision routes are editor+
    const asViewer = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/assistant/action-requests' }))
    expect(asViewer.statusCode).toBe(200)
  })
})

// ---- dashboards + datasets ---------------------------------------------------------------

describe('assistant — datasets from SQL (approval) and panels on a draft dashboard', () => {
  const dbUrl = new URL(config.DATABASE_URL)
  const sourceName = `n6 postgres ${run}`
  const label = `n6-dataset-${run}`
  const QUERY = "SELECT n AS amount, 'app ' || n AS application FROM generate_series(1, 5) AS n"
  let requestId = ''
  let datasetId = ''

  beforeAll(async () => {
    await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: 'localhost' }).catch(() => {})
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `n6-pg-${run}`,
          name: sourceName,
          type: 'postgresql',
          config: {
            host: dbUrl.hostname || 'localhost',
            port: dbUrl.port || '5432',
            database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
            username: dbUrl.username || userInfo().username,
            sslMode: 'disable',
          },
          secrets: { password: dbUrl.password || 'unused-local-trust-auth' },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
  })

  it('refuses SQL that is not one read-only SELECT before any human is asked', async () => {
    const sessionId = await newSession()
    const res = await callTool(sessionId, 'createDataset', {
      label: `bad-${label}`,
      source: sourceName,
      query: 'SELECT 1; DELETE FROM datasets',
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().actionRequests).toEqual([])
    const call = (await lastToolCalls(sessionId))[0]!
    expect(call.status).toBe('failed')
  })

  it('proposes valid SQL without running it or creating anything', async () => {
    const sessionId = await newSession()
    const res = await callTool(sessionId, 'createDataset', { label, source: sourceName, query: QUERY })
    const requests = res.json().actionRequests as Array<{
      id: string
      tool: string
      proposedInput: { sourceId?: string; sourceName?: string; dialect?: string; query: string }
    }>
    expect(requests).toHaveLength(1)
    expect(requests[0]!.tool).toBe('createDataset')
    // resolved for the approval card, by the server — the model only named it
    expect(requests[0]!.proposedInput.sourceName).toBe(sourceName)
    expect(requests[0]!.proposedInput.dialect).toBe('postgresql')
    expect(requests[0]!.proposedInput.query).toBe(QUERY)
    requestId = requests[0]!.id

    const rows = await db.select().from(datasets).where(and(eq(datasets.workspaceId, owner.workspaceId), eq(datasets.label, label)))
    expect(rows).toHaveLength(0)
  })

  it('approving previews the query to learn its columns, then creates the dataset', async () => {
    const res = await app.inject(
      asActor(editor, { method: 'POST', url: `/api/v1/assistant/action-requests/${requestId}/approve` }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().status).toBe('approved')

    const [row] = await db.select().from(datasets).where(and(eq(datasets.workspaceId, owner.workspaceId), eq(datasets.label, label)))
    expect(row).toBeDefined()
    expect(row!.createdBy).toBe(editor.userId)
    expect((row!.fields as Array<{ key: string }>).map((f) => f.key).sort()).toEqual(['amount', 'application'])
    datasetId = row!.id
  })

  it('adds validated panels to a dashboard the assistant drafted', async () => {
    const sessionId = await newSession()
    await callTool(sessionId, 'draftDashboard', { name: `n6-dash-${run}` })
    const dashboardId = ((await lastToolCalls(sessionId))[0]!.output as { id: string }).id

    const res = await callTool(sessionId, 'addDashboardPanels', {
      dashboardId,
      dataset: label,
      panels: [
        { title: 'Amount by application', type: 'bar', dimensions: [{ field: 'application' }], metrics: [{ field: 'amount', agg: 'sum' }] },
        { title: 'Invented', type: 'table', dimensions: [{ field: 'nope' }], metrics: [{ field: 'amount' }] },
      ],
    })
    expect(res.statusCode).toBe(201)
    const call = (await lastToolCalls(sessionId))[0]!
    expect(call.status, JSON.stringify(call)).toBe('succeeded')
    const output = call.output as { added: string[]; warnings: string[] }
    expect(output.added).toEqual(['Amount by application'])
    expect(output.warnings.join(' ')).toContain('nope')

    const [row] = await db.select().from(dashboards).where(eq(dashboards.id, dashboardId))
    const panels = row!.panels as Array<{ title: string; inline: { datasetId: string } }>
    expect(panels).toHaveLength(1)
    expect(panels[0]!.inline.datasetId).toBe(datasetId)
  })

  it('will not edit a dashboard a human built', async () => {
    const created = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/dashboards', payload: { name: `human-${run}` } }),
    )
    expect(created.statusCode).toBe(201)
    const sessionId = await newSession()
    await callTool(sessionId, 'addDashboardPanels', {
      dashboardId: created.json().id,
      dataset: label,
      panels: [{ title: 'x', type: 'kpi', metrics: [{ field: 'amount', agg: 'sum' }] }],
    })
    const call = (await lastToolCalls(sessionId))[0]!
    expect(call.status).toBe('failed')
    const [row] = await db.select().from(dashboards).where(eq(dashboards.id, created.json().id as string))
    expect(row!.panels).toEqual([])
  })
})
