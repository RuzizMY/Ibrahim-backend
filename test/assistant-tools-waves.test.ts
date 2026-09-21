import { describe, expect, it } from 'vitest'
import { SCOPE_RECIPES, scopeBriefCall, scopeTools } from '../src/modules/assistant/scope.js'
import { assistantScopeKindSchema } from '../src/modules/assistant/schemas.js'
import { ALL_TOOLS, toolByName, toolsFor } from '../src/modules/assistant/tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §10.3 — the coverage-audit waves, 1 through 5.
 *
 * Wave 1 closed §10.1's failing question ("why is this Fleet Agent down?"); 2 added the
 * host states that leave no event; 3 the ingest guards; 4 incident triage depth; 5 the
 * modules that had no tool at all.
 *
 * No database and no Elasticsearch: these are the wiring checks, which are the ones
 * that fail silently in production. A tool missing from the registry is invisible to
 * every model; a scope naming a tool that does not exist falls back to the full set,
 * so the drawer keeps working and quietly stops being scoped.
 */

describe('assistant wave-1 event + host reads', () => {
  it('registers searchEvents as a read a viewer may call', () => {
    const tool = toolByName('searchEvents')
    expect(tool).toBeDefined()
    expect(tool!.risk).toBe('read')
    expect(toolsFor('viewer').map((t) => t.name)).toContain('searchEvents')
  })

  it('describes the agent lifecycle kinds in the prompt, since a model cannot guess them', () => {
    const tool = toolByName('searchEvents')!
    expect(tool.description).toContain('node.host_reboot')
    expect(tool.description).toContain('node.agent_disconnected')
    const params = tool.parameters as { type: string; properties: Record<string, unknown> }
    expect(params.type).toBe('object')
    for (const key of ['kind', 'resourceType', 'resourceId', 'from', 'to', 'limit']) {
      expect(Object.keys(params.properties)).toContain(key)
    }
  })

  it('accepts the shapes a host investigation sends and refuses junk', () => {
    const input = toolByName('searchEvents')!.input
    expect(input.safeParse({ resourceType: 'node', resourceId: 'n1', kind: 'node.host_reboot' }).success).toBe(true)
    expect(input.safeParse({ kindPrefix: 'node.', from: 'now-7d' }).success).toBe(true)
    // no argument at all is a valid "what happened lately", bounded by the default window
    expect(input.safeParse({}).success).toBe(true)
    expect(input.safeParse({ limit: 0 }).success).toBe(false)
  })

  it('lets searchLogs narrow to one machine — §10.1\'s missing filter', () => {
    const input = toolByName('searchLogs')!.input
    const parsed = input.safeParse({ host: 'web-01', nodeId: '0f1e2d3c', q: 'oom' })
    expect(parsed.success).toBe(true)
    const params = toolByName('searchLogs')!.parameters as { properties: Record<string, unknown> }
    expect(Object.keys(params.properties)).toEqual(expect.arrayContaining(['host', 'nodeId']))
  })

  it('has a node scope whose brief reads the host before the model answers', () => {
    expect(assistantScopeKindSchema.safeParse('node').success).toBe(true)
    const recipe = SCOPE_RECIPES.node
    expect(recipe.tools).toEqual(expect.arrayContaining(['listNodes', 'getNodeMetrics', 'listContainers', 'searchEvents']))
    expect(recipe.brief?.tool).toBe('getNodeMetrics')
    expect(scopeBriefCall({ kind: 'node', id: 'n1' })).toEqual({ name: 'getNodeMetrics', input: { node: 'n1' } })
    // the brief's input has to be a key the tool's own validator accepts, or every
    // scoped turn opens with a refused call
    expect(toolByName(recipe.brief!.tool)!.input.safeParse({ node: 'n1' }).success).toBe(true)
  })

  it('names only tools that exist in every scope, and keeps searchEvents out of CORE_TOOLS', () => {
    const known = new Set(ALL_TOOLS.map((tool) => tool.name))
    for (const recipe of Object.values(SCOPE_RECIPES)) {
      for (const name of recipe.tools) expect(known.has(name), `${recipe.kind}: ${name}`).toBe(true)
      if (recipe.brief) expect(known.has(recipe.brief.tool), `${recipe.kind} brief`).toBe(true)
    }
    // §9: prompt length is the ceiling, so a new tool lands in the scope that needs it
    expect(scopeTools({ kind: 'trace' }, 'admin').map((t) => t.name)).not.toContain('searchEvents')
    expect(scopeTools({ kind: 'node' }, 'viewer').map((t) => t.name)).toContain('searchEvents')
  })

  it('registers the wave-2 host reads and keeps them in the node scope only', () => {
    const wave2 = ['getNodeCommands', 'getNodePolicy', 'getCollectorStatus', 'getAgentRollout']
    const viewerTools = new Set(toolsFor('viewer').map((t) => t.name))
    for (const name of wave2) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe('read')
      expect(viewerTools.has(name), name).toBe(true)
      // every one is about a host, so every one requires naming it
      expect(tool!.input.safeParse({}).success, name).toBe(false)
      expect(tool!.input.safeParse({ node: 'web-01' }).success, name).toBe(true)
      expect(SCOPE_RECIPES.node.tools, name).toContain(name)
      // §9 — prompt length is the ceiling; a host read has no business in a trace drawer
      expect(SCOPE_RECIPES.trace.tools, name).not.toContain(name)
      expect(SCOPE_RECIPES.service.tools, name).not.toContain(name)
    }
  })

  it('registers the wave-3 ingest reads where the data questions are asked', () => {
    for (const name of ['getIngestUsage', 'getMetricCardinality']) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe('read')
      expect(toolsFor('viewer').map((t) => t.name), name).toContain(name)
      // both answer about the workspace, so neither takes a required subject
      expect(tool!.input.safeParse({}).success, name).toBe(true)
    }
    // "why are my logs missing" is asked in the log explorer and on a host
    expect(SCOPE_RECIPES.log.tools).toContain('getIngestUsage')
    expect(SCOPE_RECIPES.node.tools).toContain('getIngestUsage')
    // "why is our metric volume so high" is asked in the metrics drawer
    expect(SCOPE_RECIPES.service.tools).toContain('getMetricCardinality')
    expect(SCOPE_RECIPES.trace.tools).not.toContain('getIngestUsage')
  })

  it('bounds the ingest windows the tools will accept', () => {
    // readUsage is a Redis hash per day and the route caps at a week; a tool must not be
    // the way around a bound the route already chose
    expect(toolByName('getIngestUsage')!.input.safeParse({ days: 7 }).success).toBe(true)
    expect(toolByName('getIngestUsage')!.input.safeParse({ days: 30 }).success).toBe(false)
    expect(toolByName('getMetricCardinality')!.input.safeParse({ limit: 500 }).success).toBe(false)
  })

  it('registers the wave-4 triage reads in the scopes that ask "why did nothing happen"', () => {
    const wave4 = ['listAlertRules', 'listAlertTransitions', 'listRemediationPolicies', 'listProbes']
    const viewerTools = new Set(toolsFor('viewer').map((t) => t.name))
    for (const name of wave4) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      expect(tool!.risk, name).toBe('read')
      expect(viewerTools.has(name), name).toBe(true)
    }
    // a transition list is about ONE rule, so it must name one; the catalogue is not
    expect(toolByName('listAlertTransitions')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('listAlertRules')!.input.safeParse({}).success).toBe(true)
    expect(SCOPE_RECIPES.alert.tools).toEqual(
      expect.arrayContaining(['listAlertRules', 'listAlertTransitions', 'listRemediationPolicies']),
    )
    expect(SCOPE_RECIPES.service.tools).toContain('listProbes')
    expect(SCOPE_RECIPES.node.tools).toContain('listRemediationPolicies')
  })

  it('registers the wave-5 modules that previously had no tool at all', () => {
    const wave5 = [
      'listCloudflareZones',
      'listCloudflareDnsRecords',
      'getCloudflareTraffic',
      'getCloudflareThreats',
      'listCloudflareFirewallRules',
      'getDependencyGraph',
      'getServicePriorities',
      'listStateMachines',
      'listMachineInstances',
    ]
    for (const name of wave5) {
      const tool = toolByName(name)
      expect(tool, name).toBeDefined()
      // §8 — none of these is a write, and the Cloudflare ones especially are not:
      // an edge write takes a site down for everyone
      expect(tool!.risk, name).toBe('read')
    }
    // a zone, a host and a machine each need naming; the listings do not
    expect(toolByName('getCloudflareTraffic')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('getServicePriorities')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('listMachineInstances')!.input.safeParse({}).success).toBe(false)
    expect(toolByName('listCloudflareZones')!.input.safeParse({}).success).toBe(true)
    expect(toolByName('getDependencyGraph')!.input.safeParse({}).success).toBe(true)

    expect(SCOPE_RECIPES.datasource.tools).toContain('getDependencyGraph')
    expect(SCOPE_RECIPES.node.tools).toContain('getServicePriorities')
    expect(SCOPE_RECIPES.workflow.tools).toEqual(
      expect.arrayContaining(['listStateMachines', 'listMachineInstances']),
    )
  })

  it('has a cloudflare_zone scope briefed on the record that decides everything else', () => {
    expect(assistantScopeKindSchema.safeParse('cloudflare_zone').success).toBe(true)
    const recipe = SCOPE_RECIPES.cloudflare_zone
    expect(recipe.tools).toEqual(
      expect.arrayContaining(['listCloudflareDnsRecords', 'getCloudflareTraffic', 'getCloudflareThreats']),
    )
    // an unproxied record bypasses the edge, so DNS is what the turn has to open with
    expect(scopeBriefCall({ kind: 'cloudflare_zone', id: 'zone123' })).toEqual({
      name: 'listCloudflareDnsRecords',
      input: { zone: 'zone123' },
    })
    expect(toolByName('listCloudflareDnsRecords')!.input.safeParse({ zone: 'zone123' }).success).toBe(true)
    // the edge tools cost the customer's Cloudflare API budget, so they stay out of
    // every scope that is not about the edge
    for (const kind of ['trace', 'service', 'node'] as const) {
      expect(SCOPE_RECIPES[kind].tools).not.toContain('getCloudflareTraffic')
    }
  })

  it('never offers a host scope a way to touch the host', () => {
    // §8 — the agent command channel stays out of the model's hands, drawer or not
    const offered = scopeTools({ kind: 'node' }, 'admin')
    expect(offered.every((tool) => tool.risk === 'read' || tool.risk === 'draft')).toBe(true)
  })
})
