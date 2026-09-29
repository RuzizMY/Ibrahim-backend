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
import { evaluateExposition, parseExpositionExpr } from '../src/modules/observe/exposition-expr.js'
import { parseExposition } from '../src/modules/observe/prometheus.js'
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

describe('template prefill contract (urlTemplate + auth)', () => {
  it('only prefills a URL that is genuinely determined, and marks the caller\'s part', () => {
    for (const t of OBSERVE_TEMPLATES) {
      if (!t.urlTemplate) continue
      // A prefilled URL has to carry a placeholder, or it would be a wrong value
      // presented as a right one — and with the placeholder still in it the string
      // is not a URL at all, which is what makes the form's `<…>` guard load-bearing
      // rather than cosmetic: the scrape would throw on `new URL` either way.
      expect(t.urlTemplate).toMatch(/<[a-z-]+>/)
      expect(() => new URL(t.urlTemplate!)).toThrow()
      expect(() => new URL(t.urlTemplate!.replace(/<[a-z-]+>/g, 'filled'))).not.toThrow()
    }
    // a template whose target is the operator's to invent prefills nothing
    expect(findTemplate('process-runtime')?.urlTemplate).toBeUndefined()
  })

  it('never ships a secret, only the shape and what to paste', () => {
    for (const t of OBSERVE_TEMPLATES) {
      if (!t.auth) continue
      expect(t.auth.secretHint.length).toBeGreaterThan(0)
      if (t.auth.type === 'basic') expect(t.auth.username.length).toBeGreaterThan(0)
      // no field on a template can hold one
      expect(JSON.stringify(t.auth)).not.toMatch(/password|token"\s*:/)
    }
  })
})

describe('supabase project template', () => {
  const template = findTemplate('supabase-project')!

  it('scrapes the exposition page directly, with the credential the endpoint wants', () => {
    expect(template.driver).toBe('prometheus')
    expect(template.auth).toEqual({ type: 'basic', username: 'service_role', secretHint: "the project's service_role key" })
    expect(template.urlTemplate).toContain('<project-ref>')
  })

  it('reads CPU as the non-idle share, because the grammar has no subtraction', () => {
    // 4 cores: 3 idle-seconds and 1 busy-second accrued between two scrapes
    const page = (idle: number, user: number, system: number) => `
# TYPE node_cpu_seconds_total counter
node_cpu_seconds_total{cpu="0",mode="idle"} ${idle}
node_cpu_seconds_total{cpu="0",mode="user"} ${user}
node_cpu_seconds_total{cpu="0",mode="system"} ${system}
`
    const parsed = parseExpositionExpr(template.mapping.cpu!.expr)
    const first = evaluateExposition(parsed, parseExposition(page(300, 60, 40)), 1_000_000, null)
    // nothing to compare against yet: no point, never a zero
    expect(first.values).toEqual([])
    const second = evaluateExposition(
      parsed,
      parseExposition(page(330, 66, 44)),
      1_060_000,
      first.state,
    )
    // 30 idle + 6 user + 4 system = 40 total; 10 of it not idle
    expect(second.values).toHaveLength(1)
    expect(second.values[0]!.value).toBeCloseTo(25, 10)
  })

  it('reads connection pressure against the limit the project actually has', () => {
    const page = `
pg_stat_database_numbackends{datname="postgres"} 40
pg_stat_database_numbackends{datname="template1"} 20
pg_settings_max_connections 200
`
    const values = evaluateExposition(
      parseExpositionExpr(template.mapping.connections_pct!.expr),
      parseExposition(page),
      1_000_000,
      null,
    ).values
    expect(values).toEqual([{ value: 30, labels: {} }])
  })

  it('draws a gap, not a zero, for a series the project does not publish', () => {
    // a plan that exposes Postgres but no host metrics
    const page = 'pg_stat_database_numbackends{datname="postgres"} 5\n'
    for (const key of ['cpu', 'memory_available', 'disk_available', 'load1']) {
      const values = evaluateExposition(
        parseExpositionExpr(template.mapping[key]!.expr),
        parseExposition(page),
        1_000_000,
        null,
      ).values
      expect(values, key).toEqual([])
    }
  })
})

describe('keycloak templates', () => {
  const evalAt = (expr: string, page: string, prev: Parameters<typeof evaluateExposition>[3] = null, now = 1_000_000) =>
    evaluateExposition(parseExpositionExpr(expr), parseExposition(page), now, prev)

  // shaped like a real Keycloak 26 page: simpleclient-style trailing commas, scanner 404s
  const kc26 = (ok: number, fail: number, notFound: number, wrongPw: number) => `
http_server_requests_seconds_count{method="GET",outcome="SUCCESS",status="200",uri="/realms/{realm}/protocol/{protocol}/auth",} ${ok}
http_server_requests_seconds_count{method="POST",outcome="SERVER_ERROR",status="500",uri="/admin/realms/{realm}/users",} ${fail}
http_server_requests_seconds_count{method="GET",outcome="CLIENT_ERROR",status="404",uri="NOT_FOUND",} ${notFound}
keycloak_credentials_password_hashing_validations_total{algorithm="argon2",outcome="invalid",realm="master",} ${wrongPw}
base_memory_usedHeap_bytes 2.0E8
base_memory_maxHeap_bytes 8.0E8
base_cpu_processCpuLoad 0.45
agroal_awaiting_count{datasource="default",} 2.0
vendor_statistics_hit_ratio{cache="users",cache_manager="keycloak",node="n1",} 0.98
http_server_active_requests{server_port="9000",url_scheme="http",} 1.0
http_server_active_requests{server_port="8080",url_scheme="http",} 3.0
`

  it('keeps scanner 404s out of the request rate and the error ratio', () => {
    const t = findTemplate('keycloak')!
    const expr = t.mapping.error_ratio!.expr
    const first = evalAt(expr, kc26(100, 0, 1000, 0))
    // 90 routed requests and 10 failures later, plus 5000 probes for /.env
    const second = evalAt(expr, kc26(190, 10, 6000, 0), first.state, 1_060_000)
    expect(second.values[0]!.value).toBeCloseTo(10, 10)
  })

  it('reads the MicroProfile-shaped JVM gauges and the pool', () => {
    const t = findTemplate('keycloak')!
    const page = kc26(1, 0, 0, 0)
    expect(evalAt(t.mapping.memory!.expr, page).values[0]!.value).toBeCloseTo(25, 10)
    expect(evalAt(t.mapping.cpu!.expr, page).values[0]!.value).toBeCloseTo(45, 10)
    expect(evalAt(t.mapping.cpu!.expr, 'base_cpu_processCpuLoad_percent 0.2').values[0]!.value).toBeCloseTo(20, 10)
    expect(evalAt(t.mapping.db_awaiting!.expr, page).values[0]!.value).toBe(2)
    expect(evalAt(t.mapping.cache_users!.expr, page).values[0]!.value).toBeCloseTo(98, 10)
    // the management port serving this scrape is not traffic
    expect(evalAt(t.mapping.inflight!.expr, page).values[0]!.value).toBe(3)
  })

  it('reads the metrics SPI under both counter spellings', () => {
    const t = findTemplate('keycloak-metrics-spi')!
    expect(t.urlTemplate).toContain('/auth/realms/')
    const page = (suffix: string, logins: number, e500: number, reqs: number) => `
keycloak_logins${suffix}{realm="master",provider="keycloak",client_id="account",} ${logins}
keycloak_login_attempts${suffix}{realm="master",provider="keycloak",client_id="account",} 999
keycloak_response_errors${suffix}{code="500",method="GET",resource="realms",} ${e500}
keycloak_response_errors${suffix}{code="401",method="POST",resource="realms",} 7
keycloak_request_duration_count{method="GET",} ${reqs}
keycloak_request_duration_sum{method="GET",} ${reqs * 40}
`
    for (const suffix of ['', '_total']) {
      const logins = parseExpositionExpr(t.mapping.logins!.expr)
      const a = evaluateExposition(logins, parseExposition(page(suffix, 10, 0, 100)), 1_000_000, null)
      const b = evaluateExposition(logins, parseExposition(page(suffix, 70, 0, 100)), 1_060_000, a.state)
      expect(b.values[0]!.value).toBeCloseTo(1, 10)

      const ratio = parseExpositionExpr(t.mapping.error_ratio!.expr)
      const c = evaluateExposition(ratio, parseExposition(page(suffix, 0, 0, 100)), 1_000_000, null)
      const d = evaluateExposition(ratio, parseExposition(page(suffix, 0, 5, 200)), 1_060_000, c.state)
      expect(d.values[0]!.value).toBeCloseTo(5, 10)
    }
    // already milliseconds: no scaling
    const lat = parseExpositionExpr(t.mapping.latency!.expr)
    const e = evaluateExposition(lat, parseExposition(page('', 0, 0, 100)), 1_000_000, null)
    const f = evaluateExposition(lat, parseExposition(page('', 0, 0, 200)), 1_060_000, e.state)
    expect(f.values[0]!.value).toBeCloseTo(40, 10)
  })
})

describe('keycloak wildfly template', () => {
  // lifted from a real Keycloak 11 management /metrics page; `n` scales the counters
  const page = (n: number) => `
base_cpu_processCpuLoad 0.0033894944009871327
base_memory_maxHeap_bytes 5.35298048E8
base_memory_usedHeap_bytes 2.0856092E8
base_gc_total{name="PS MarkSweep1"} 6.0
base_gc_total{name="PS Scavenge1"} ${15873 + n}
base_gc_time_total_seconds{name="PS Scavenge1"} ${126.201 + n * 0.006}
base_thread_count 78.0
wildfly_undertow_request_count_total{deployment="keycloak-server.war",servlet="Keycloak REST Interface",subdeployment="keycloak-server.war",microprofile_scope="vendor"} ${1892989 + n}
wildfly_undertow_request_count_total{http_listener="default",server="default-server",microprofile_scope="vendor"} ${2695551 + n}
wildfly_undertow_request_count_total{https_listener="https",server="default-server",microprofile_scope="vendor"} 0.0
wildfly_undertow_error_count_total{http_listener="default",server="default-server",microprofile_scope="vendor"} ${321 + n / 100}
wildfly_undertow_processing_time_total_seconds{http_listener="default",server="default-server",microprofile_scope="vendor"} ${48608.4 + n * 0.02}
wildfly_datasources_pool_in_use_count{data_source="KeycloakDS",microprofile_scope="vendor"} 3.0
wildfly_datasources_pool_in_use_count{data_source="ExampleDS",microprofile_scope="vendor"} 9.0
wildfly_datasources_pool_wait_count{data_source="KeycloakDS",microprofile_scope="vendor"} ${121 + n / 1000}
`
  const t = findTemplate('keycloak-wildfly')!
  const twoScrapes = (key: string, dn = 600) => {
    const p = parseExpositionExpr(t.mapping[key]!.expr)
    const a = evaluateExposition(p, parseExposition(page(0)), 1_000_000, null)
    return evaluateExposition(p, parseExposition(page(dn)), 1_060_000, a.state).values
  }

  it('points at the management port', () => {
    expect(t.urlTemplate).toBe('http://<keycloak-host>:9990/metrics')
  })

  it('counts each request once, not once per listener and again per servlet', () => {
    // 600 requests in 60s
    expect(twoScrapes('requests')[0]!.value).toBeCloseTo(10, 10)
    expect(twoScrapes('error_ratio')[0]!.value).toBeCloseTo(1, 10)
  })

  it('reads processing time as a mean in milliseconds', () => {
    // 12 seconds of processing over 600 requests = 20ms each
    expect(twoScrapes('latency')[0]!.value).toBeCloseTo(20, 10)
  })

  it('reads the KeycloakDS pool and not the demo datasource', () => {
    const values = evaluateExposition(parseExpositionExpr(t.mapping.db_in_use!.expr), parseExposition(page(0)), 1_000_000, null).values
    expect(values[0]!.value).toBe(3)
    expect(twoScrapes('db_waits', 6000)[0]!.value).toBeCloseTo(0.1, 10)
  })

  it('reads GC as the share of wall-clock time spent collecting', () => {
    // 3.6s of GC in 60s = 6%
    expect(twoScrapes('gc_time')[0]!.value).toBeCloseTo(6, 10)
  })
})

describe('mysql direct-scrape template', () => {
  const template = findTemplate('mysql-exporter-direct')!
  const evalAt = (expr: string, page: string, prev: Parameters<typeof evaluateExposition>[3] = null, now = 1_000_000) =>
    evaluateExposition(parseExpositionExpr(expr), parseExposition(page), now, prev)

  /** Names and label sets taken verbatim from a real mysqld_exporter page (MySQL 8.4). */
  const page = (t: number) => `
# TYPE mysql_up gauge
mysql_up 1
# TYPE mysql_exporter_collector_success gauge
mysql_exporter_collector_success{collector="collect.global_status"} 1
mysql_exporter_collector_success{collector="collect.global_variables"} 1
mysql_exporter_collector_success{collector="collect.slave_status"} 1
# TYPE mysql_global_status_threads_connected untyped
mysql_global_status_threads_connected 30
# TYPE mysql_global_variables_max_connections gauge
mysql_global_variables_max_connections 150
# TYPE mysql_global_status_queries untyped
mysql_global_status_queries ${1000 + 200 * t}
# TYPE mysql_global_status_commands_total counter
mysql_global_status_commands_total{command="select"} ${500 + 100 * t}
mysql_global_status_commands_total{command="insert"} ${100 + 10 * t}
mysql_global_status_commands_total{command="update"} ${50 + 5 * t}
mysql_global_status_commands_total{command="delete"} ${20 + 1 * t}
mysql_global_status_commands_total{command="delete_multi"} ${10 + 4 * t}
mysql_global_status_commands_total{command="rollback"} ${7 + 0 * t}
# TYPE mysql_global_status_innodb_buffer_pool_read_requests untyped
mysql_global_status_innodb_buffer_pool_read_requests ${10_000 + 1000 * t}
# TYPE mysql_global_status_innodb_buffer_pool_reads untyped
mysql_global_status_innodb_buffer_pool_reads ${4000 + 250 * t}
`

  it('scrapes the exporter itself, and leaves the promql template pointing at Prometheus', () => {
    expect(template.driver).toBe('prometheus')
    expect(template.urlHint).toContain(':9104/metrics')
    // the sibling is the one that speaks to a Prometheus server — the pair is the point
    expect(findTemplate('mysql-exporter')!.driver).toBe('promql')
  })

  it('rates counters between two scrapes, and answers nothing on the first', () => {
    const first = evalAt(template.mapping.queries!.expr, page(0))
    expect(first.values).toEqual([])
    const second = evalAt(template.mapping.queries!.expr, page(1), first.state, 1_020_000)
    // 200 queries over 20s
    expect(second.values).toEqual([{ value: 10, labels: {} }])
  })

  it('charts the share of reads that went to disk, since the grammar cannot write 1 - x', () => {
    const first = evalAt(template.mapping.disk_read_ratio!.expr, page(0))
    const second = evalAt(template.mapping.disk_read_ratio!.expr, page(1), first.state, 1_020_000)
    // 250 of 1000 logical reads missed the pool
    expect(second.values).toEqual([{ value: 25, labels: {} }])
  })

  it('counts every write command spelling and no read', () => {
    const first = evalAt(template.mapping.writes!.expr, page(0))
    const second = evalAt(template.mapping.writes!.expr, page(1), first.state, 1_020_000)
    // 10 + 5 + 1 + 4 = 20 writes over 20s; the 100 selects are not among them
    expect(second.values).toEqual([{ value: 1, labels: {} }])
  })

  it('reads connection pressure against the server own limit', () => {
    expect(evalAt(template.mapping.connections_pct!.expr, page(0)).values).toEqual([{ value: 20, labels: {} }])
  })

  it('draws a gap, not zero lag, on a server that is not a replica', () => {
    expect(evalAt(template.mapping.replication_lag!.expr, page(0)).values).toEqual([])
  })

  it('fails the collector verdict the moment one collector stops answering', () => {
    expect(evalAt(template.mapping.collectors_ok!.expr, page(0)).values).toEqual([{ value: 1, labels: {} }])
    const degraded = page(0).replace('mysql_exporter_collector_success{collector="collect.slave_status"} 1', 'mysql_exporter_collector_success{collector="collect.slave_status"} 0')
    expect(evalAt(template.mapping.collectors_ok!.expr, degraded).values).toEqual([{ value: 0, labels: {} }])
  })
})
