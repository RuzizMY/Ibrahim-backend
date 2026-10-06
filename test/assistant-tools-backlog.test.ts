import { describe, expect, it } from 'vitest'
// tools.js first: the registry is the entry point of the assistant's module graph, and
// actions.js reaches back into it
import { ALL_TOOLS, ASSISTANT_TOOLS, toolByName, toolsFor } from '../src/modules/assistant/tools.js'
import { actionToolByName } from '../src/modules/assistant/actions.js'
import { sourceIsDue } from '../src/modules/assistant/reindex.js'
import { SCOPE_RECIPES, scopeTools } from '../src/modules/assistant/scope.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — the backlog that was left after the five waves: the
 * remaining reads, the zero-coverage modules, the six operational writes, and the two
 * half-built pieces (`getServiceGraph` edges, the `reindexEveryHours` scheduler).
 *
 * No database and no Elasticsearch, as in the waves test: these are the wiring checks —
 * a tool missing from the registry is invisible to every model, and a WRITE reachable as
 * a read is the failure this file exists to make impossible to ship quietly.
 */

const READS = [
  // the metric store + the rest of a service's page
  'listMetricNames',
  'queryMetric',
  'getServiceEvents',
  'getServiceDashboard',
  // depth on modules that already had tools
  'getClusterResource',
  'getCloudflareZoneSettings',
  'getCloudflareSsl',
  'getWorkflow',
  'listWorkflowPools',
  'listWorkflowBackfills',
  'getDeployment',
  'listDeployTargets',
  'getServerCostEstimate',
  // the modules that had none
  'searchPages',
  'getPage',
  'listVisualizations',
  'getVisualization',
  'listSavedSearches',
  'listSqlScripts',
  'getSqlScript',
  'listApiCatalog',
  'searchApiOperations',
  'listBuiltApis',
]

const WRITES = ['acknowledgeAlert', 'silenceAlert', 'retryWorkflowTask', 'retryBuild']
const DANGEROUS = ['rollbackDeployment', 'runAutoFixPolicy']

describe('assistant backlog reads', () => {
  it('registers every read as a read a viewer may call', () => {
    const viewer = new Set(toolsFor('viewer').map((t) => t.name))
    for (const name of READS) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe('read')
      expect(viewer.has(name), name).toBe(true)
      const params = tool!.parameters as { type: string; additionalProperties: boolean }
      expect(params.type, name).toBe('object')
      expect(params.additionalProperties, name).toBe(false)
    }
  })

  it('has no two tools with one name', () => {
    const names = ALL_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('requires the subject where a tool is about ONE thing', () => {
    for (const name of ['queryMetric', 'getServiceEvents', 'getServiceDashboard', 'getWorkflow', 'getDeployment', 'getPage', 'getSqlScript', 'getVisualization', 'searchApiOperations', 'getCloudflareSsl', 'getClusterResource']) {
      expect(toolByName(name)!.input.safeParse({}).success, name).toBe(false)
    }
    for (const name of ['listMetricNames', 'listWorkflowPools', 'listDeployTargets', 'getServerCostEstimate', 'listSqlScripts', 'listBuiltApis']) {
      expect(toolByName(name)!.input.safeParse({}).success, name).toBe(true)
    }
  })

  it('takes a metric by name and never a query', () => {
    const input = toolByName('queryMetric')!.input
    expect(input.safeParse({ metric: 'queue.depth', agg: 'p95', groupBy: 'queue', labels: { env: 'prod' } }).success).toBe(true)
    // an aggregation outside the fixed list is refused, not passed through
    expect(input.safeParse({ metric: 'm', agg: 'script' }).success).toBe(false)
    // a label key becomes part of a field path — it is the one value that is not a bound term
    for (const key of ['a b', 'x*', 'k"', '', '../x', 'a\nb']) {
      expect(input.safeParse({ metric: 'm', groupBy: key }).success, JSON.stringify(key)).toBe(false)
      expect(input.safeParse({ metric: 'm', labels: { [key]: 'v' } }).success, JSON.stringify(key)).toBe(false)
    }
    expect(input.safeParse({ metric: 'm', labels: { a: '1', b: '2', c: '3', d: '4', e: '5', f: '6' } }).success).toBe(false)
    const params = toolByName('queryMetric')!.parameters as { properties: Record<string, unknown> }
    expect(Object.keys(params.properties)).not.toContain('query')
  })

  it('reads saved SQL as text and says it cannot run it', () => {
    expect(toolByName('getSqlScript')!.description).toContain('cannot run it')
    expect(toolByName('listSavedSearches')!.description).toContain('not executed')
    // §8 — there is still no tool that executes a statement against a connection
    for (const name of ASSISTANT_TOOLS.map((t) => t.name)) {
      expect(['runSql', 'executeSql', 'runQuery', 'executeQuery', 'runSqlScript']).not.toContain(name)
    }
  })

  it('names kubernetes kinds the way the reader does and needs all three coordinates', () => {
    const input = toolByName('getClusterResource')!.input
    expect(input.safeParse({ cluster: 'prod', kind: 'deployments', name: 'api', namespace: 'default' }).success).toBe(true)
    expect(input.safeParse({ cluster: 'prod', kind: 'not-a-kind', name: 'api' }).success).toBe(false)
    expect(toolByName('getClusterResource')!.description).toContain('never returned')
  })

  it('lands each read in the scope that asks its question, and nowhere it would be noise', () => {
    expect(SCOPE_RECIPES.service.tools).toEqual(
      expect.arrayContaining(['getServiceEvents', 'getServiceDashboard', 'listMetricNames', 'queryMetric']),
    )
    expect(SCOPE_RECIPES.cluster.tools).toContain('getClusterResource')
    expect(SCOPE_RECIPES.cloudflare_zone.tools).toEqual(expect.arrayContaining(['getCloudflareZoneSettings', 'getCloudflareSsl']))
    expect(SCOPE_RECIPES.workflow.tools).toEqual(expect.arrayContaining(['getWorkflow', 'listWorkflowPools', 'listWorkflowBackfills']))
    expect(SCOPE_RECIPES.application.tools).toEqual(expect.arrayContaining(['getDeployment', 'listDeployTargets']))
    expect(SCOPE_RECIPES.cloud_account.tools).toContain('getServerCostEstimate')
    // §9 — prompt length is the ceiling: the library reads are reachable from /assistant
    // and stay out of every narrowed drawer
    for (const name of ['searchPages', 'listSqlScripts', 'listApiCatalog', 'listBuiltApis']) {
      for (const kind of ['trace', 'node', 'alert', 'cluster'] as const) {
        expect(SCOPE_RECIPES[kind].tools, `${kind}: ${name}`).not.toContain(name)
      }
      expect(scopeTools({ kind: 'global' }, 'viewer').map((t) => t.name), name).toContain(name)
    }
    expect(SCOPE_RECIPES.trace.tools).not.toContain('queryMetric')
  })

  it('names only tools that exist in every scope', () => {
    const known = new Set(ALL_TOOLS.map((tool) => tool.name))
    for (const recipe of Object.values(SCOPE_RECIPES)) {
      for (const name of recipe.tools) expect(known.has(name), `${recipe.kind}: ${name}`).toBe(true)
    }
  })

  it('describes getServiceGraph as the call graph it now is', () => {
    const tool = toolByName('getServiceGraph')!
    expect(tool.description).toContain('who calls whom')
    expect(tool.input.safeParse({ from: 'now-6h' }).success).toBe(true)
    expect(tool.input.safeParse({}).success).toBe(true)
  })
})

describe('assistant backlog writes', () => {
  it('never offers a write to a viewer, in any scope', () => {
    const viewer = new Set(toolsFor('viewer').map((t) => t.name))
    for (const name of [...WRITES, ...DANGEROUS]) {
      expect(viewer.has(name), name).toBe(false)
      for (const kind of Object.keys(SCOPE_RECIPES) as Array<keyof typeof SCOPE_RECIPES>) {
        expect(scopeTools({ kind, id: 'x' }, 'viewer').map((t) => t.name), `${kind}: ${name}`).not.toContain(name)
      }
    }
  })

  it('registers each as an approval-gated action whose run is unreachable', async () => {
    for (const name of [...WRITES, ...DANGEROUS]) {
      const tool = actionToolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe(WRITES.includes(name) ? 'write' : 'dangerous')
      expect(typeof tool!.propose, name).toBe('function')
      expect(typeof tool!.execute, name).toBe('function')
      // every one checks its subject before a human is asked
      expect(typeof tool!.prepare, name).toBe('function')
      await expect(tool!.run({ workspaceId: 'w', userId: 'u', role: 'admin' }, {} as never)).rejects.toThrow(/requires approval/)
      expect(tool!.description, name).toContain('approval')
    }
  })

  it('marks the two that change what runs in production as dangerous — an admin approves those', () => {
    expect(toolByName('rollbackDeployment')!.risk).toBe('dangerous')
    expect(toolByName('runAutoFixPolicy')!.risk).toBe('dangerous')
    expect(toolByName('rollbackDeployment')!.description).toContain('admin')
    expect(toolByName('runAutoFixPolicy')!.description).toContain('admin')
  })

  it('bounds a silence: a duration, never an open end, and at most a week', () => {
    const input = toolByName('silenceAlert')!.input
    const alertId = '0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b'
    for (const duration of ['30m', '2h', '1d', '7d']) {
      expect(input.safeParse({ alertId, duration }).success, duration).toBe(true)
    }
    for (const duration of ['8d', '0m', '999d', 'forever', '2 hours', '', '1w']) {
      expect(input.safeParse({ alertId, duration }).success, JSON.stringify(duration)).toBe(false)
    }
    expect(input.safeParse({ alertId }).success).toBe(false)
    expect(input.safeParse({ alertId: 'not-a-uuid', duration: '1h' }).success).toBe(false)
  })

  it('writes an approval card a person can decide from', () => {
    const silence = actionToolByName('silenceAlert')!.propose({
      alertId: '0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b',
      duration: '2h',
      ruleName: 'API error rate',
    } as never)
    expect(silence.title).toContain('API error rate')
    expect(silence.title).toContain('2h')
    expect(silence.description).toContain('keeps evaluating')

    const rollback = actionToolByName('rollbackDeployment')!.propose({
      deploymentId: '0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b',
      appName: 'checkout',
      environment: 'production',
      fromVersion: 'v42',
      toVersion: 'v41',
    } as never)
    expect(rollback.title).toBe('Roll back checkout in production to v41')
    expect(rollback.description).toContain('in place of v42')
    expect(rollback.description).toContain('nothing is rebuilt')

    const live = actionToolByName('runAutoFixPolicy')!.propose({
      policy: 'restart-nginx',
      policyName: 'restart-nginx',
      nodeName: 'web-01',
      steps: ['restart-service', 'verify-http'],
      policyDryRun: false,
    } as never)
    expect(live.description).toContain('restart-service → verify-http')
    expect(live.description).toContain('real commands')
    const dry = actionToolByName('runAutoFixPolicy')!.propose({ policy: 'p', policyName: 'p', policyDryRun: true } as never)
    expect(dry.title).toContain('(dry run)')
    expect(dry.description).toContain('issues no commands')
  })

  it('offers each action only where its subject is on screen', () => {
    expect(SCOPE_RECIPES.alert.tools).toEqual(expect.arrayContaining(['acknowledgeAlert', 'silenceAlert', 'runAutoFixPolicy']))
    expect(SCOPE_RECIPES.workflow.tools).toContain('retryWorkflowTask')
    expect(SCOPE_RECIPES.application.tools).toEqual(expect.arrayContaining(['retryBuild', 'rollbackDeployment']))
    // the host drawer stays read-only: §8's line around the machine is not redrawn here
    for (const name of [...WRITES, ...DANGEROUS]) expect(SCOPE_RECIPES.node.tools, name).not.toContain(name)
    expect(scopeTools({ kind: 'alert', id: 'a' }, 'editor').map((t) => t.name)).toContain('acknowledgeAlert')
  })

  it('still has no tool on the agent command channel, the edge, or a cloud account', () => {
    const names = ALL_TOOLS.filter((t) => t.risk !== 'read').map((t) => t.name)
    for (const name of names) {
      expect(name, name).not.toMatch(/Script|Terminal|Shell|Exec|Purge|Firewall|Dns|Terminate|Upgrade/i)
    }
  })
})

describe('knowledge re-index cadence', () => {
  const now = Date.parse('2026-10-06T12:00:00Z')
  const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString()

  it('is due once the cadence has elapsed, and not a minute before', () => {
    expect(sourceIsDue({ reindexEveryHours: 6, lastIndexedAt: hoursAgo(6) }, now)).toBe(true)
    expect(sourceIsDue({ reindexEveryHours: 6, lastIndexedAt: hoursAgo(7) }, now)).toBe(true)
    expect(sourceIsDue({ reindexEveryHours: 6, lastIndexedAt: hoursAgo(5.9) }, now)).toBe(false)
  })

  it('treats never-indexed as due and no cadence as never', () => {
    expect(sourceIsDue({ reindexEveryHours: 24, lastIndexedAt: null }, now)).toBe(true)
    expect(sourceIsDue({ reindexEveryHours: null, lastIndexedAt: null }, now)).toBe(false)
    expect(sourceIsDue({ reindexEveryHours: null, lastIndexedAt: hoursAgo(1000) }, now)).toBe(false)
    expect(sourceIsDue({ reindexEveryHours: 0, lastIndexedAt: null }, now)).toBe(false)
  })

  it('re-indexes rather than trusting a timestamp it cannot read', () => {
    expect(sourceIsDue({ reindexEveryHours: 6, lastIndexedAt: 'not a date' }, now)).toBe(true)
  })
})
