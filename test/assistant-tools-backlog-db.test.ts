import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import {
  alertRules,
  alerts,
  auditLogs,
  dataSources,
  deployTargets,
  monitoredServices,
  pages,
  savedSearches,
  sqlScripts,
  visualizations,
} from '../src/db/schema.js'
// tools.js first: it is the entry point of the assistant's module graph
import { toolByName, type ToolContext } from '../src/modules/assistant/tools.js'
import { actionToolByName, closeAssistantActions } from '../src/modules/assistant/actions.js'
import { closeAssistantWorkflowTools } from '../src/modules/assistant/tools.workflows.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — the backlog tools against a real database.
 *
 * The wiring test proves a tool is registered; this proves it RUNS: that the reads come
 * back workspace-scoped and shaped the way their descriptions promise, and that an
 * approved write goes through the owning module's own function — same state check, same
 * role gate, same audit row as the HTTP route.
 *
 * Elasticsearch is not required: the tools that read it are exercised only where they
 * degrade to an honest "nothing readable".
 */

let app: FastifyInstance
const run = Date.now()
let owner: ToolContext
let viewer: ToolContext
let stranger: ToolContext

async function register(who: string): Promise<{ cookie: string; userId: string; workspaceId: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `b${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

const read = (name: string, ctx: ToolContext, input: Record<string, unknown> = {}) => {
  const tool = toolByName(name)!
  return tool.run(ctx, tool.input.parse(input) as never) as Promise<Record<string, any>>
}

let serviceId = ''
let ruleId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const o = await register('owner')
  const v = await register('viewer')
  const s = await register('stranger')
  const added = await app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${o.workspaceId}/members`,
    headers: { cookie: o.cookie, 'x-workspace-id': o.workspaceId },
    payload: { email: `b${run}-viewer@example.com`, role: 'viewer' },
  })
  expect(added.statusCode).toBe(201)
  owner = { workspaceId: o.workspaceId, userId: o.userId, role: 'owner' }
  viewer = { workspaceId: o.workspaceId, userId: v.userId, role: 'viewer' }
  stranger = { workspaceId: s.workspaceId, userId: s.userId, role: 'owner' }

  const [service] = await db
    .insert(monitoredServices)
    .values({
      workspaceId: owner.workspaceId,
      slug: `checkout-${run}`,
      name: `checkout-${run}`,
      env: 'production',
      scrape: {
        type: 'prometheus',
        url: 'http://checkout:9090/metrics',
        intervalSeconds: 30,
        auth: { type: 'bearer' },
        mapping: { queue_depth: { expr: 'sum(queue_depth)', unit: 'count', agg: 'avg' }, cpu: 'avg(cpu)' },
      },
      slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
      dashboard: {
        panels: [{ id: 'p1', title: 'Queue', type: 'line', series: [{ key: 'queue_depth' }], thresholds: [{ value: 100, color: 'red' }] }],
        defaultRange: '1h',
        refreshSeconds: null,
        templateId: null,
      },
    })
    .returning()
  serviceId = service!.id
  const [rule] = await db
    .insert(alertRules)
    .values({
      workspaceId: owner.workspaceId,
      name: `queue-backlog-${run}`,
      severity: 'warning',
      condition: { query: { kind: 'metric', serviceId, metric: 'queue_depth' }, operator: '>', threshold: 100, evaluateEvery: '1m' },
    })
    .returning()
  ruleId = rule!.id
}, 60_000)

afterAll(async () => {
  await app.close()
  closeAssistantActions()
  closeAssistantWorkflowTools()
  await closeQueues()
  await closeDb()
})

const newAlert = async (status: 'active' | 'resolved' = 'active') => {
  const [row] = await db
    .insert(alerts)
    .values({ ruleId, workspaceId: owner.workspaceId, status, severity: 'warning', value: 140, threshold: 100 })
    .returning()
  return row!
}

describe('library reads', () => {
  it('searches and pages through a wiki page, and keeps another workspace out', async () => {
    const body = `Rotate the database password. ${'Step by step, restart the pooler after the secret changes. '.repeat(80)}THE-END-${run}`
    const [page] = await db
      .insert(pages)
      .values({ workspaceId: owner.workspaceId, position: `a${run}`, title: `Runbook rotate ${run}`, plainText: body, blockCount: 3 })
      .returning()

    const hits = await read('searchPages', owner, { q: `pooler` })
    expect(hits.items.some((hit: { id: string }) => hit.id === page!.id)).toBe(true)
    expect(JSON.stringify(hits)).not.toContain('<mark>')
    // the same search from another workspace finds nothing of ours
    const foreign = await read('searchPages', stranger, { q: 'pooler' })
    expect(foreign.items.some((hit: { id: string }) => hit.id === page!.id)).toBe(false)
    await expect(read('getPage', stranger, { page: page!.id })).rejects.toThrow()

    // by title, a section at a time, until the end really is the end
    const first = await read('getPage', owner, { page: `Runbook rotate ${run}` })
    expect(first.id).toBe(page!.id)
    expect(first.totalLength).toBe(body.length)
    expect(first.nextOffset).not.toBeNull()
    expect(first.content.startsWith('Rotate the database password')).toBe(true)
    let text = first.content as string
    let next = first.nextOffset as number | null
    let calls = 1
    while (next !== null && calls < 20) {
      const part = await read('getPage', owner, { page: page!.id, offset: next })
      text += part.content
      next = part.nextOffset
      calls += 1
    }
    expect(text).toBe(body)
    expect(text.endsWith(`THE-END-${run}`)).toBe(true)
  })

  it('reads a saved SQL script as text', async () => {
    const sqlText = `select id, status from orders where status = 'stuck' -- ${run}`
    await db.insert(sqlScripts).values({ workspaceId: owner.workspaceId, name: `stuck orders ${run}`, sql: sqlText, description: 'find stuck orders' })
    const list = await read('listSqlScripts', owner, { q: `stuck orders ${run}` })
    expect(list.total).toBe(1)
    expect(list.items[0].preview).toContain('select id, status')
    // the connection it was written against is gone or never set: the script is still text
    expect(list.items[0].source).toBeNull()
    const script = await read('getSqlScript', owner, { script: `stuck orders ${run}` })
    expect(script.sql).toBe(sqlText)
    expect(script.nextOffset).toBeNull()
    expect(script.note).toContain('cannot be run')
    await expect(read('getSqlScript', stranger, { script: `stuck orders ${run}` })).rejects.toThrow()
  })

  it('lists saved searches and visualizations by name', async () => {
    const [source] = await db
      .insert(dataSources)
      .values({ workspaceId: owner.workspaceId, slug: `logs-es-${run}`, name: `logs-es-${run}`, type: 'elasticsearch', category: 'data' })
      .returning()
    await db.insert(savedSearches).values({
      workspaceId: owner.workspaceId,
      name: `5xx ${run}`,
      sourceId: source!.id,
      indexPattern: 'logs-*',
      queryLanguage: 'kql',
      queryText: 'status >= 500',
      timeField: '@timestamp',
      timeRange: { type: 'relative', value: 'now-1h' },
    })
    const searches = await read('listSavedSearches', owner, { q: `5xx ${run}` })
    expect(searches.total).toBe(1)
    expect(searches.items[0].queryText).toBe('status >= 500')
    // the connection by NAME — a row never quotes a uuid at the user
    expect(searches.items[0].source).toBe(`logs-es-${run}`)

    await db.insert(visualizations).values({
      workspaceId: owner.workspaceId,
      name: `Orders by day ${run}`,
      type: 'line',
      queryMode: 'custom',
      customQuery: 'select day, count(*) from orders group by 1',
      xKey: 'day',
      seriesKeys: ['count'],
    })
    const list = await read('listVisualizations', owner, { q: `Orders by day ${run}` })
    expect(list.total).toBe(1)
    expect(list.items[0].aggregated).toBe(false)
    // an unknown type matches nothing rather than throwing on the enum cast
    expect((await read('listVisualizations', owner, { type: 'not-a-type' })).total).toBe(0)
    const viz = await read('getVisualization', owner, { visualization: `Orders by day ${run}` })
    expect(viz.customQuery).toContain('group by 1')
    expect(viz.query).toBeNull()
    expect(viz.note).toContain('no query model')
  })

  it('answers the empty catalogue and builder in words', async () => {
    expect((await read('listApiCatalog', owner)).total).toBe(0)
    const built = await read('listBuiltApis', owner)
    expect(built.mockServers).toEqual([])
    expect(built.deployedEndpoints).toEqual([])
    expect(built.note).toContain('publishes nothing')
  })
})

describe('ops reads', () => {
  it('shows a service\'s mapped metrics and panels, and none of its connection', async () => {
    const dash = await read('getServiceDashboard', owner, { service: `checkout-${run}` })
    expect(dash.found).toBe(true)
    expect(dash.driver).toBe('prometheus')
    expect(dash.metrics.map((m: { key: string }) => m.key).sort()).toEqual(['cpu', 'queue_depth'])
    const queue = dash.metrics.find((m: { key: string }) => m.key === 'queue_depth')
    expect(queue.expr).toBe('sum(queue_depth)')
    expect(queue.plotted).toBe(true)
    expect(dash.metrics.find((m: { key: string }) => m.key === 'cpu').plotted).toBe(false)
    expect(dash.panels[0]).toMatchObject({ title: 'Queue', series: ['queue_depth'], thresholds: [100] })
    // the URL and the auth scheme are the scrape's business
    expect(JSON.stringify(dash)).not.toContain('checkout:9090')
    expect(JSON.stringify(dash)).not.toContain('bearer')
    expect((await read('getServiceDashboard', stranger, { service: `checkout-${run}` })).found).toBe(false)
  })

  it('reads a workflow definition as a graph, by setting NAME only', async () => {
    const draft = toolByName('draftWorkflow')!
    const made = (await draft.run(owner, draft.input.parse({ name: `nightly-${run}`, cron: '0 2 * * *' }) as never)) as { id: string }
    const wf = await read('getWorkflow', owner, { workflow: made.id })
    expect(wf.id).toBe(made.id)
    expect(wf.status).toBe('paused')
    expect(wf.taskCount).toBeGreaterThan(0)
    for (const task of wf.tasks) {
      expect(typeof task.kind).toBe('string')
      expect(Array.isArray(task.needs)).toBe(true)
      expect(Array.isArray(task.settings)).toBe(true)
      // names only: a task's run block never comes back as values
      expect(task.run).toBeUndefined()
    }
    expect(wf.trigger.token).toBeUndefined()
    await expect(read('getWorkflow', stranger, { workflow: made.id })).rejects.toThrow()

    const pools = await read('listWorkflowPools', owner)
    expect(Array.isArray(pools.items)).toBe(true)
    const backfills = await read('listWorkflowBackfills', owner, { workflow: made.id })
    expect(backfills.total).toBe(0)
    expect(backfills.note).toContain('No backfills')
  })

  it('lists deploy targets with an allow-listed config', async () => {
    await db.insert(deployTargets).values({
      workspaceId: owner.workspaceId,
      name: `edge-${run}`,
      type: 'ssh',
      config: { host: '10.0.0.5', port: 22, user: 'deploy', trafficRouting: 'none', pastedByMistake: 'hunter2' },
      isDefault: true,
    })
    const targets = await read('listDeployTargets', owner)
    const target = targets.items.find((t: { name: string }) => t.name === `edge-${run}`)
    expect(target).toMatchObject({ type: 'ssh', isDefault: true, services: 0 })
    expect(target.config).toEqual({ host: '10.0.0.5', port: 22, user: 'deploy', trafficRouting: 'none' })
    expect(JSON.stringify(targets)).not.toContain('hunter2')
    expect(targets.defaultTargetId).toBe(target.id)
    const none = await read('listDeployTargets', stranger)
    expect(none.total).toBe(0)
    expect(none.note).toContain('target_required')
  })

  it('reports an unpriced fleet as unpriced, never as free', async () => {
    const cost = await read('getServerCostEstimate', owner, { range: '24h' })
    expect(cost.totalUsd).toBe(0)
    expect(cost.pricedHosts).toBe(0)
    expect(cost.note).toMatch(/no Fleet Agent hosts|not priced/)
  })

  it('refuses a deployment in another workspace', async () => {
    await expect(read('getDeployment', owner, { deploymentId: randomUUID() })).rejects.toThrow()
  })
})

describe('approved writes run the module\'s own function', () => {
  const auditFor = (action: string, resourceId: string) =>
    db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, action), eq(auditLogs.resourceId, resourceId)))

  it('acknowledges an alert as the approver, once, and audits it', async () => {
    const alert = await newAlert()
    const tool = actionToolByName('acknowledgeAlert')!
    const prepared = (await tool.prepare!(owner, tool.input.parse({ alertId: alert.id }) as never)) as { ruleName: string }
    // the approval card names the rule, not a uuid
    expect(prepared.ruleName).toBe(`queue-backlog-${run}`)
    expect(tool.propose(prepared as never).title).toContain(`queue-backlog-${run}`)
    // preparing changed nothing
    expect((await db.select().from(alerts).where(eq(alerts.id, alert.id)))[0]!.status).toBe('active')

    const done = await tool.execute(owner, prepared as never)
    expect(done.result.status).toBe('acknowledged')
    const [row] = await db.select().from(alerts).where(eq(alerts.id, alert.id))
    expect(row!.status).toBe('acknowledged')
    expect(row!.acknowledgedBy).toBe(owner.userId)
    expect(await auditFor('alert.acknowledge', alert.id)).toHaveLength(1)

    // the route's own state check: a second acknowledge is a conflict, at both gates
    await expect(tool.execute(owner, prepared as never)).rejects.toThrow(/already acknowledged/)
    await expect(tool.prepare!(owner, tool.input.parse({ alertId: alert.id }) as never)).rejects.toThrow(/nothing to acknowledge/)
  })

  it('re-checks the approver\'s role in the database, whatever the context claims', async () => {
    const alert = await newAlert()
    const tool = actionToolByName('acknowledgeAlert')!
    const input = tool.input.parse({ alertId: alert.id }) as never
    // a viewer's id with an inflated role in the context: the module reads the membership
    await expect(tool.execute({ ...viewer, role: 'admin' }, input)).rejects.toThrow()
    // someone from another workspace cannot reach the alert at all
    await expect(tool.execute({ ...stranger, workspaceId: owner.workspaceId }, input)).rejects.toThrow()
    await expect(tool.prepare!(stranger, input)).rejects.toThrow()
    expect((await db.select().from(alerts).where(eq(alerts.id, alert.id)))[0]!.status).toBe('active')
  })

  it('silences from the moment of approval, and refuses a resolved alert', async () => {
    const alert = await newAlert()
    const tool = actionToolByName('silenceAlert')!
    const prepared = await tool.prepare!(owner, tool.input.parse({ alertId: alert.id, duration: '2h' }) as never)
    const before = Date.now()
    const done = await tool.execute(owner, prepared as never)
    const until = new Date(done.result.silencedUntil as string).getTime()
    expect(until).toBeGreaterThanOrEqual(before + 2 * 3_600_000 - 1_000)
    expect(until).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000 + 1_000)
    // the alert is still open: a silence hides the noise and resolves nothing
    expect((await db.select().from(alerts).where(eq(alerts.id, alert.id)))[0]!.status).toBe('active')
    expect(await auditFor('alert.silence', alert.id)).toHaveLength(1)

    const resolved = await newAlert('resolved')
    await expect(tool.prepare!(owner, tool.input.parse({ alertId: resolved.id, duration: '1h' }) as never)).rejects.toThrow(
      /nothing to silence/,
    )
  })

  it('refuses, before any human is asked, a subject that does not exist', async () => {
    const missing = randomUUID()
    for (const [name, input] of [
      ['retryWorkflowTask', { runId: missing }],
      ['retryBuild', { runId: missing }],
      ['rollbackDeployment', { deploymentId: missing }],
      ['runAutoFixPolicy', { policy: `no-such-policy-${run}` }],
    ] as const) {
      const tool = actionToolByName(name)!
      await expect(tool.prepare!(owner, tool.input.parse(input) as never), name).rejects.toThrow()
    }
    // a dry-run flag with no host would be silently dropped by a fan-out — said up front
    const policy = actionToolByName('runAutoFixPolicy')!
    await expect(policy.execute(owner, policy.input.parse({ policy: 'x' }) as never)).rejects.toThrow(/no resolved policy/)
  })
})
