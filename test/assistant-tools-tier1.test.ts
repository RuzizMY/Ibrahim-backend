import { describe, expect, it } from 'vitest'
import { SCOPE_RECIPES } from '../src/modules/assistant/scope.js'
import { ALL_TOOLS, ASSISTANT_TOOLS, toolByName, toolsFor } from '../src/modules/assistant/tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` Tier 1 — the four gap sets: analytics
 * (`askDataset` + partners), workflow runs, Fleet Agent hosts, builds.
 *
 * No database: these are the checks that catch the two ways a tool goes wrong
 * without anyone noticing. A tool missing from the registry is invisible to
 * every model, and a scope naming a tool that does not exist silently narrows
 * that drawer to nothing — `scopeTools` falls back to the full set, so the
 * drawer keeps working and stops being scoped, which is the failure nobody sees.
 */

const TIER_1 = [
  'listDatasets',
  'getDatasetFields',
  'askDataset',
  'listWorkflowRuns',
  'getWorkflowRun',
  'getTaskRunLogs',
  'listNodes',
  'getNodeMetrics',
  'listContainers',
  'listBuilds',
  'getBuild',
]

describe('assistant tier-1 tools', () => {
  it('are registered as reads, so a viewer can call them', () => {
    const viewerTools = new Set(toolsFor('viewer').map((tool) => tool.name))
    for (const name of TIER_1) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe('read')
      expect(viewerTools.has(name), name).toBe(true)
    }
    expect(ASSISTANT_TOOLS.length).toBeGreaterThanOrEqual(TIER_1.length)
  })

  it('declare a prompt schema that matches their validator', () => {
    for (const name of TIER_1) {
      const tool = toolByName(name)!
      expect(tool.description.length, name).toBeGreaterThan(40)
      const params = tool.parameters as { type: string; properties: Record<string, unknown>; required?: string[] }
      expect(params.type, name).toBe('object')
      // every required key is one the schema actually describes — a required name
      // the properties do not mention is a call the model can never get right
      for (const key of params.required ?? []) expect(Object.keys(params.properties), name).toContain(key)
    }
  })

  it('are rejected before they run when the input is wrong', () => {
    expect(toolByName('askDataset')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('getWorkflowRun')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('getNodeMetrics')!.input.safeParse({ node: 'web-01', metric: 'gpu' }).success).toBe(false)
    expect(toolByName('listBuilds')!.input.safeParse({ status: 'succeeded' }).success).toBe(false)
  })

  it('accept askDataset field lists in either the string or the object form', () => {
    const parsed = toolByName('askDataset')!.input.safeParse({
      dataset: 'Orders',
      dimensions: ['country', { field: 'order_date', granularity: 'day' }],
      metrics: ['revenue', { field: 'orders', agg: 'count' }],
      filters: [{ field: 'status', operator: 'equals', value: 'paid' }],
      timeRange: { field: 'order_date', from: 'now-30d' },
    })
    expect(parsed.success).toBe(true)
    // a granularity that is not one of the compiler's buckets is refused here,
    // rather than reaching a planner that would have to refuse it anyway
    expect(
      toolByName('askDataset')!.input.safeParse({ dataset: 'Orders', dimensions: [{ field: 'd', granularity: 'fortnight' }] })
        .success,
    ).toBe(false)
  })

  it('leave every scope naming only tools that exist', () => {
    const known = new Set(ALL_TOOLS.map((tool) => tool.name))
    for (const recipe of Object.values(SCOPE_RECIPES)) {
      for (const name of recipe.tools) expect(known.has(name), `${recipe.kind}: ${name}`).toBe(true)
      if (recipe.brief) expect(known.has(recipe.brief.tool), `${recipe.kind} brief`).toBe(true)
    }
  })

  it('put the run tools in the workflow scope and the build tools in the application scope', () => {
    expect(SCOPE_RECIPES.workflow.tools).toEqual(
      expect.arrayContaining(['listWorkflowRuns', 'getWorkflowRun', 'getTaskRunLogs']),
    )
    expect(SCOPE_RECIPES.application.tools).toEqual(expect.arrayContaining(['listBuilds', 'getBuild']))
    expect(SCOPE_RECIPES.service.tools).toEqual(expect.arrayContaining(['listNodes', 'getNodeMetrics']))
    // §9 — a new tool belongs in the scopes that need it, never in CORE_TOOLS,
    // because every scope pays for those in prompt length
    for (const name of TIER_1) {
      expect(SCOPE_RECIPES.trace.tools, name).not.toContain(name)
    }
  })
})
