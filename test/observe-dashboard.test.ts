import { describe, expect, it } from 'vitest'
import {
  dashboardSchema,
  normalizeDashboard,
  normalizeMapping,
  panelSchema,
  scrapeSchema,
  unmappedPanelKeys,
  MAX_METRICS_PER_SERVICE,
  PANEL_GRID_COLUMNS,
} from '../src/modules/observe/schemas.js'
import {
  OBSERVE_TEMPLATES,
  defaultDashboardForScrape,
  findTemplate,
  templateDashboard,
} from '../src/modules/observe/templates.js'

/**
 * User-defined metrics + dashboard panels (plan 15b). Pure units — no postgres,
 * redis or elasticsearch, matching observe-drivers.test.ts.
 */

const scrape = (mapping: unknown) => ({ type: 'promql', url: 'https://prom.internal', mapping })

describe('metric mapping', () => {
  it('accepts free-form keys, not just the six well-known ones', () => {
    const parsed = scrapeSchema.parse(scrape({ queue_depth: 'sum(rabbitmq_queue_messages_ready)' }))
    expect(parsed.mapping.queue_depth).toEqual({ expr: 'sum(rabbitmq_queue_messages_ready)', unit: 'none', agg: 'avg' })
  })

  it('normalizes the legacy bare-string form and keeps the rich form', () => {
    const parsed = scrapeSchema.parse(
      scrape({
        requests: 'sum(rate(http_requests_total[5m]))',
        latency: { expr: 'histogram_quantile(0.95, x)', label: 'p95', unit: 'ms', agg: 'p95' },
      }),
    )
    expect(parsed.mapping.requests).toEqual({ expr: 'sum(rate(http_requests_total[5m]))', unit: 'none', agg: 'avg' })
    expect(parsed.mapping.latency).toEqual({
      expr: 'histogram_quantile(0.95, x)',
      label: 'p95',
      unit: 'ms',
      agg: 'p95',
    })
  })

  it('rejects keys that would not be safe as an elasticsearch agg name', () => {
    for (const key of ['Queue-Depth', '9lives', 'a b', 'metric.with.dots', '']) {
      expect(scrapeSchema.safeParse(scrape({ [key]: 'up' })).success).toBe(false)
    }
  })

  it('rejects an empty mapping and one past the per-service ceiling', () => {
    expect(scrapeSchema.safeParse(scrape({})).success).toBe(false)
    const tooMany = Object.fromEntries(
      Array.from({ length: MAX_METRICS_PER_SERVICE + 1 }, (_, i) => [`m${i}`, 'up']),
    )
    expect(scrapeSchema.safeParse(scrape(tooMany)).success).toBe(false)
  })

  it('reads a stored mapping back, dropping entries it cannot make sense of', () => {
    expect(normalizeMapping({ a: 'up', b: { expr: 'down', unit: 'ms', agg: 'max' }, c: 42, d: '' })).toEqual({
      a: { expr: 'up', unit: 'none', agg: 'avg' },
      b: { expr: 'down', unit: 'ms', agg: 'max' },
    })
    expect(normalizeMapping(null)).toEqual({})
  })
})

describe('dashboard config', () => {
  it('fills panel and dashboard defaults', () => {
    const parsed = dashboardSchema.parse({
      panels: [{ id: 'p1', title: 'CPU', series: [{ key: 'cpu' }], layout: { x: 0, y: 0, w: 6, h: 8 } }],
    })
    expect(parsed.defaultRange).toBe('1h')
    expect(parsed.refreshSeconds).toBeNull()
    expect(parsed.templateId).toBeNull()
    expect(parsed.panels[0]).toMatchObject({ type: 'line', stacked: false, percentiles: false, thresholds: [] })
  })

  it('rejects a panel wider than the grid or with no series', () => {
    const base = { id: 'p1', title: 'CPU', layout: { x: 0, y: 0, w: 6, h: 8 } }
    expect(panelSchema.safeParse({ ...base, series: [] }).success).toBe(false)
    expect(
      panelSchema.safeParse({ ...base, series: [{ key: 'cpu' }], layout: { x: 0, y: 0, w: 13, h: 8 } }).success,
    ).toBe(false)
  })

  it('reports panel series that the scrape does not collect', () => {
    const dashboard = dashboardSchema.parse({
      panels: [
        { id: 'p1', title: 'CPU', series: [{ key: 'cpu' }, { key: 'ghost' }], layout: { x: 0, y: 0, w: 6, h: 8 } },
      ],
    })
    expect(unmappedPanelKeys(dashboard, { cpu: {} })).toEqual(['ghost'])
    expect(unmappedPanelKeys(dashboard, { cpu: {}, ghost: {} })).toEqual([])
  })

  it('falls back to an empty dashboard for rows written before the column existed', () => {
    expect(normalizeDashboard(null).panels).toEqual([])
    expect(normalizeDashboard({ panels: 'nonsense' }).panels).toEqual([])
  })
})

describe('template catalog', () => {
  it('exposes unique ids and resolves them', () => {
    const ids = OBSERVE_TEMPLATES.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(findTemplate(ids[0]!)?.id).toBe(ids[0])
    expect(findTemplate('nope')).toBeUndefined()
  })

  it.each(OBSERVE_TEMPLATES.map((t) => [t.id, t] as const))('%s is internally consistent', (_id, template) => {
    // the mapping has to survive the same validation a user-submitted one does
    const parsedScrape = scrapeSchema.safeParse(
      template.driver === 'elasticsearch'
        ? {
            type: 'elasticsearch',
            sourceId: '00000000-0000-4000-8000-000000000000',
            index: 'metrics-*',
            mapping: template.mapping,
          }
        : { type: template.driver, url: 'https://prom.internal', mapping: template.mapping },
    )
    expect(parsedScrape.success).toBe(true)

    const dashboard = dashboardSchema.parse(templateDashboard(template))
    expect(dashboard.templateId).toBe(template.id)
    expect(dashboard.panels.length).toBeGreaterThan(0)

    // every panel plots something the template actually scrapes
    expect(unmappedPanelKeys(dashboard, template.mapping)).toEqual([])

    const panelIds = dashboard.panels.map((p) => p.id)
    expect(new Set(panelIds).size).toBe(panelIds.length)

    for (const panel of dashboard.panels) {
      expect(panel.layout.x + panel.layout.w).toBeLessThanOrEqual(PANEL_GRID_COLUMNS)
    }
  })

  it('lays panels out without overlapping', () => {
    for (const template of OBSERVE_TEMPLATES) {
      const cells = new Set<string>()
      for (const p of template.panels) {
        for (let x = p.layout.x; x < p.layout.x + p.layout.w; x++) {
          for (let y = p.layout.y; y < p.layout.y + p.layout.h; y++) {
            const cell = `${x}:${y}`
            expect(cells.has(cell), `${template.id} panel ${p.id} overlaps at ${cell}`).toBe(false)
            cells.add(cell)
          }
        }
      }
    }
  })
})

describe('default dashboard for a URL-only service', () => {
  it('seeds the website-uptime panels for an http check that kept the default metrics', () => {
    const scrape = scrapeSchema.parse({ type: 'http', url: 'https://example.com' })
    const dashboard = defaultDashboardForScrape(scrape)
    expect(dashboard?.templateId).toBe('website-uptime')
    expect(unmappedPanelKeys(dashboardSchema.parse(dashboard), scrape.mapping)).toEqual([])
  })

  it('leaves a custom http mapping to the auto layout, and never seeds other drivers', () => {
    const custom = scrapeSchema.parse({
      type: 'http',
      url: 'https://api.example.com',
      mapping: { orders: 'data.total' },
    })
    expect(defaultDashboardForScrape(custom)).toBeNull()
    expect(
      defaultDashboardForScrape(
        scrapeSchema.parse({ type: 'promql', url: 'https://prom.example.com', mapping: { cpu: 'x' } }),
      ),
    ).toBeNull()
  })

  it('seeds panels for a monitored model — one click has to land on a real dashboard', () => {
    const scrape = scrapeSchema.parse({
      type: 'model',
      modelId: '00000000-0000-0000-0000-0000000000aa',
    })
    const dashboard = defaultDashboardForScrape(scrape)
    expect(dashboard?.panels.length).toBeGreaterThan(0)
    expect(unmappedPanelKeys(dashboardSchema.parse(dashboard), scrape.mapping)).toEqual([])
  })
})
