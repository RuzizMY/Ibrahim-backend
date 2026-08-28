import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeQueues } from '../src/queue/index.js'
import { closeCloudflareRedis } from '../src/modules/cloudflare/client.js'
import { db } from '../src/db/index.js'
import { appDomainsExt } from '../src/db/schema/applications.js'
import { domains } from '../src/db/schema/pipelines.js'
import { newId } from '../src/lib/ids.js'

/**
 * CLOUDFLARE C0 + C1 acceptance tests. Postgres + Redis required; the Cloudflare API
 * is an in-process mock (CLOUDFLARE_API_BASE) so no external network is touched.
 *
 * The thing actually under test is the capability probe: Cloudflare cannot be
 * asked what a scoped token may do, so a 403 on a probe call must read as
 * "denied" (a permission to add) and anything else must read as "error"
 * (something is broken). Conflating the two is what makes scoped-token products
 * unusable, so the mock denies exactly one capability and the test asserts the
 * other lines stay green.
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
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
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

// --- Cloudflare mock ------------------------------------------------------

let cfServer: Server
const cfState = {
  /** token status reported by /user/tokens/verify */
  tokenStatus: 'active' as string,
  /** 403 the DNS probe — the "token is missing one permission" case */
  denyDns: true,
  /** 403 the certificate-pack read, to prove one denied part does not blank the SSL panel */
  denySslPacks: false,
  /** in-memory zone settings, so a PATCH is observable on the next GET */
  settings: new Map<string, { value: unknown; editable: boolean }>(),
  /** purge calls seen, so the tests can assert the body we actually sent */
  purges: [] as Record<string, unknown>[],
  /** 403 the GraphQL analytics query — a GraphQL denial arrives as a 200 with errors */
  denyAnalytics: false,
  /** every GraphQL query text seen, so the tests can assert what we asked Cloudflare */
  graphql: [] as string[],
  /** a field name the mock refuses, the way Cloudflare rejects one that is not on
   *  the dataset: HTTP 200 with an `errors` array and no data */
  unsupportedField: null as string | null,
  /** in-memory ruleset entrypoints per phase (C4). `http_ratelimit` has none on
   *  purpose: a zone with no rules in a phase 404s, which is empty, not broken. */
  rulesets: new Map<string, { id: string; version: string; rules: Record<string, unknown>[] }>(),
  /** in-memory IP access rules (C4) */
  accessRules: new Map<string, Record<string, unknown>>(),
  nextAccessRuleId: 1,
  /** in-memory DNS store for the CRUD tests */
  records: new Map<string, Record<string, unknown>>(),
  nextRecordId: 1,
  /** count calls so the cache/probe behaviour is observable */
  calls: [] as string[],
}

/** Read a JSON request body in the mock — the DNS CRUD tests need what was sent. */
function readBody(req: { on: (e: string, cb: (c?: Buffer) => void) => void }): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => c && chunks.push(c))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>)
      } catch {
        resolve({})
      }
    })
  })
}

const ZONE_1 = {
  id: 'zone-1',
  name: 'example.com',
  status: 'active',
  paused: false,
  type: 'full',
  plan: { id: 'free', name: 'Free Website' },
  name_servers: ['ns1.cloudflare.com', 'ns2.cloudflare.com'],
  development_mode: 0,
}

/** The managed ruleset the mock's managed phase deploys. */
const MANAGED_RULESET_ID = 'efb7b8c949ac4650a09736fc376e9aee'

/**
 * Ruleset entrypoints the mock serves (C4). The custom phase carries a `skip` rule
 * with action parameters this API does not model — a replace must give them back
 * untouched, or editing rule 1 would silently delete rule 2's configuration.
 */
function resetRulesets(): void {
  cfState.rulesets = new Map([
    [
      'http_request_firewall_custom',
      {
        id: 'rs-custom',
        version: '3',
        rules: [
          {
            id: 'cr-1',
            version: '1',
            action: 'block',
            expression: 'ip.src eq 203.0.113.1',
            description: 'known scraper',
            enabled: true,
            last_updated: '2026-08-01T00:00:00Z',
          },
          {
            id: 'cr-2',
            version: '1',
            action: 'skip',
            expression: 'http.host eq "api.example.com"',
            enabled: true,
            action_parameters: { ruleset: 'current', phases: ['http_ratelimit'] },
          },
        ],
      },
    ],
    [
      'http_request_firewall_managed',
      {
        id: 'rs-managed',
        version: '2',
        rules: [
          {
            id: 'mr-1',
            version: '1',
            action: 'execute',
            expression: 'true',
            enabled: true,
            action_parameters: {
              id: MANAGED_RULESET_ID,
              overrides: { action: 'managed_challenge' },
            },
          },
        ],
      },
    ],
  ])
  cfState.accessRules = new Map()
  cfState.nextAccessRuleId = 1
}

/** Default zone settings the mock serves. `early_hints` is plan-gated on purpose. */
function resetSettings(): void {
  cfState.settings = new Map<string, { value: unknown; editable: boolean }>([
    ['cache_level', { value: 'aggressive', editable: true }],
    ['browser_cache_ttl', { value: 14400, editable: true }],
    ['always_online', { value: 'on', editable: true }],
    ['development_mode', { value: 'off', editable: true }],
    ['sort_query_string_for_cache', { value: 'off', editable: true }],
    ['brotli', { value: 'on', editable: true }],
    ['http3', { value: 'on', editable: true }],
    // plan-gated: Cloudflare returns it, but flags it uneditable
    ['early_hints', { value: 'off', editable: false }],
    ['ssl', { value: 'full', editable: true }],
    ['min_tls_version', { value: '1.2', editable: true }],
    ['always_use_https', { value: 'on', editable: true }],
    ['security_level', { value: 'medium', editable: true }],
    ['browser_check', { value: 'on', editable: true }],
    // structured value — listed read-only, never written by this API
    [
      'security_header',
      { value: { strict_transport_security: { enabled: true, max_age: 15552000 } }, editable: true },
    ],
    // returned by Cloudflare but NOT on our allow-list — must not surface
    ['mirage', { value: 'off', editable: true }],
  ])
}

function startCfMock(): Promise<void> {
  const port = Number(new URL(config.CLOUDFLARE_API_BASE).port)
  cfServer = createServer((req, res) => {
    const url = req.url ?? ''
    cfState.calls.push(url)
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const ok = (result: unknown, resultInfo?: unknown) =>
      send(200, { success: true, errors: [], messages: [], result, ...(resultInfo ? { result_info: resultInfo } : {}) })
    const denied = (message: string) =>
      send(403, { success: false, errors: [{ code: 9109, message }], messages: [], result: null })

    if (!(req.headers.authorization ?? '').startsWith('Bearer ')) {
      return send(401, { success: false, errors: [{ code: 6003, message: 'Invalid request headers' }], result: null })
    }

    if (url.startsWith('/client/v4/user/tokens/verify')) {
      return ok({ id: 'tok-1', status: cfState.tokenStatus })
    }
    if (url.startsWith('/client/v4/accounts/acct-123')) {
      return ok({ id: 'acct-123', name: 'Test Account' })
    }
    // Path first, query second — "/zones/zone-missing" must not fall into the
    // list branch, which is what makes the 404 mapping testable at all.
    const path = url.split('?')[0] ?? ''

    if (path === '/client/v4/zones') {
      const perPage = url.includes('per_page=1') ? 1 : 50
      return ok([ZONE_1], { page: 1, per_page: perPage, count: 1, total_count: 3, total_pages: 1 })
    }
    if (path === '/client/v4/zones/zone-1/dns_records') {
      if (cfState.denyDns) return denied('Insufficient permissions to read DNS records')
      if (req.method === 'POST') {
        return readBody(req).then((body) => {
          const id = `rec-${cfState.nextRecordId++}`
          const rec = { id, proxiable: ['A', 'AAAA', 'CNAME'].includes(String(body.type)), ...body }
          cfState.records.set(id, rec)
          ok(rec)
        })
      }
      const items = [...cfState.records.values()]
      return ok(items, { page: 1, per_page: 50, count: items.length, total_count: items.length, total_pages: 1 })
    }
    if (path.startsWith('/client/v4/zones/zone-1/dns_records/')) {
      const id = path.split('/').pop() as string
      const existing = cfState.records.get(id)
      if (!existing) return send(404, { success: false, errors: [{ code: 81044, message: 'Record not found' }], result: null })
      if (req.method === 'DELETE') {
        cfState.records.delete(id)
        return ok({ id })
      }
      if (req.method === 'PATCH' || req.method === 'PUT') {
        return readBody(req).then((body) => {
          const merged = { ...existing, ...body }
          cfState.records.set(id, merged)
          ok(merged)
        })
      }
      return ok(existing)
    }
    // ---- ssl ----
    if (path === '/client/v4/zones/zone-1/ssl/certificate_packs') {
      return cfState.denySslPacks
        ? denied('Insufficient permissions to read certificates')
        : ok([
            {
              id: 'pack-1',
              type: 'universal',
              status: 'active',
              hosts: ['example.com', '*.example.com'],
              certificate_authority: 'lets_encrypt',
              validity_days: 90,
              certificates: [{ issued_on: '2026-08-01T00:00:00Z', expires_on: '2026-11-01T00:00:00Z' }],
            },
            {
              id: 'pack-2',
              type: 'advanced',
              status: 'pending_validation',
              hosts: ['api.example.com'],
              certificates: [{ expires_on: '2026-08-25T00:00:00Z' }],
            },
          ])
    }
    if (path === '/client/v4/zones/zone-1/ssl/universal/settings') return ok({ enabled: true })
    if (path === '/client/v4/zones/zone-1/ssl/verification') {
      return ok([{ hostname: 'example.com', certificate_status: 'active', validation_method: 'txt' }])
    }
    // ---- zone settings (C2) ----
    if (path.startsWith('/client/v4/zones/zone-1/settings/')) {
      const id = path.split('/').pop() as string
      const entry = cfState.settings.get(id)
      if (req.method === 'PATCH') {
        if (!entry) return send(404, { success: false, errors: [{ code: 1006, message: 'unknown setting' }], result: null })
        if (!entry.editable) return denied(`${id} is not available on this plan`)
        return readBody(req).then((body) => {
          cfState.settings.set(id, { ...entry, value: body.value })
          ok({ id, value: body.value, editable: true })
        })
      }
      if (!entry) return send(404, { success: false, errors: [{ code: 1006, message: 'unknown setting' }], result: null })
      return ok({ id, value: entry.value, editable: entry.editable })
    }
    if (path === '/client/v4/zones/zone-1/settings') {
      return ok(
        [...cfState.settings.entries()].map(([id, v]) => ({
          id,
          value: v.value,
          editable: v.editable,
          modified_on: '2026-08-01T00:00:00Z',
          ...(id === 'development_mode' ? { time_remaining: 7200 } : {}),
        })),
      )
    }
    // ---- purge (C2) ----
    if (path === '/client/v4/zones/zone-1/purge_cache' && req.method === 'POST') {
      return readBody(req).then((body) => {
        cfState.purges.push(body)
        ok({ id: 'zone-1' })
      })
    }
    // ---- GraphQL analytics (C3) ----
    if (path === '/client/v4/graphql' && req.method === 'POST') {
      return readBody(req).then((body) => {
        const query = String(body.query ?? '')
        cfState.graphql.push(query)

        // A GraphQL permission failure is a 200 with an errors array — the whole
        // point of the C3 error mapping, so the mock reproduces it exactly.
        if (cfState.denyAnalytics) {
          return send(200, {
            data: null,
            errors: [{ message: 'not authorized to access this dataset', path: ['viewer', 'zones'] }],
          })
        }

        // Cloudflare validates the document and rejects an unknown field with a
        // 200 + errors — the legacy `refererHost` belongs to httpRequests1dGroups,
        // not to the adaptive dataset.
        const badField = /\brefererHost\b/.test(query)
          ? 'refererHost'
          : cfState.unsupportedField && query.includes(cfState.unsupportedField)
            ? cfState.unsupportedField
            : null
        if (badField) {
          return send(200, {
            data: null,
            errors: [{ message: `unknown field "${badField}" on type ZoneHttpRequestsAdaptiveGroups` }],
          })
        }

        if (query.includes('IbrahimZoneThreats')) {
          const facet = (field: string, values: [string, number][]) =>
            values.map(([v, count]) => ({ count, avg: { sampleInterval: 1 }, dimensions: { [field]: v } }))
          return send(200, {
            data: {
              viewer: {
                zones: [
                  {
                    total: [{ count: 30, avg: { sampleInterval: 1 } }],
                    actionFacet: facet('action', [
                      ['block', 20],
                      ['managed_challenge', 10],
                    ]),
                    ruleFacet: facet('ruleId', [['rule-a', 30]]),
                    countryFacet: facet('clientCountryName', [['MY', 18]]),
                    hostFacet: facet('clientRequestHTTPHost', [['example.com', 30]]),
                    sourceFacet: facet('source', [['waf', 30]]),
                    ...(query.includes('firewallEventsAdaptive(')
                      ? {
                          events: [
                            {
                              datetime: '2026-08-20T10:00:00Z',
                              action: 'block',
                              source: 'waf',
                              ruleId: 'rule-a',
                              clientIP: '203.0.113.9',
                              clientCountryName: 'MY',
                              clientRequestHTTPHost: 'example.com',
                              clientRequestPath: '/wp-login.php',
                              clientRequestHTTPMethodName: 'POST',
                              userAgent: 'curl/8',
                              rayName: 'ray-1',
                            },
                          ],
                        }
                      : {}),
                  },
                ],
              },
            },
          })
        }

        if (query.includes('IbrahimWorkersAnalytics')) {
          return send(200, {
            data: {
              viewer: {
                accounts: [
                  {
                    workersInvocationsAdaptive: [
                      {
                        sum: { requests: 1000, errors: 25, subrequests: 40 },
                        quantiles: { cpuTimeP50: 1200, cpuTimeP99: 9000 },
                        dimensions: { scriptName: 'edge-router' },
                      },
                    ],
                  },
                ],
              },
            },
          })
        }

        // IbrahimZoneAnalytics + IbrahimAnalyticsProbe. `sampleInterval: 10` means
        // Cloudflare counted one request in ten — the reader must multiply back out.
        const timeField = query.includes('datetimeMinute')
          ? 'datetimeMinute'
          : query.includes('datetimeHour')
            ? 'datetimeHour'
            : 'date'
        const main = query.includes('clientRefererHost')
          ? [
              {
                count: 4,
                sum: { edgeResponseBytes: 400 },
                avg: { sampleInterval: 10 },
                dimensions: { clientRefererHost: 'news.example.org' },
              },
            ]
          : query.includes('clientCountryName')
          ? [
              { count: 6, sum: { edgeResponseBytes: 600 }, avg: { sampleInterval: 10 }, dimensions: { clientCountryName: 'MY' } },
              { count: 2, sum: { edgeResponseBytes: 200 }, avg: { sampleInterval: 10 }, dimensions: { clientCountryName: 'SG' } },
            ]
          : [
              {
                count: 5,
                sum: { edgeResponseBytes: 500 },
                avg: { sampleInterval: 10 },
                dimensions: { [timeField]: timeField === 'date' ? '2026-08-19' : '2026-08-19T10:00:00Z' },
              },
              {
                count: 3,
                sum: { edgeResponseBytes: 300 },
                avg: { sampleInterval: 10 },
                dimensions: { [timeField]: timeField === 'date' ? '2026-08-20' : '2026-08-19T12:00:00Z' },
              },
            ]
        return send(200, {
          data: {
            viewer: {
              zones: [
                {
                  cache: [
                    { count: 6, sum: { edgeResponseBytes: 600 }, avg: { sampleInterval: 10 }, dimensions: { cacheStatus: 'hit' } },
                    { count: 1, sum: { edgeResponseBytes: 100 }, avg: { sampleInterval: 10 }, dimensions: { cacheStatus: 'revalidated' } },
                    { count: 3, sum: { edgeResponseBytes: 300 }, avg: { sampleInterval: 10 }, dimensions: { cacheStatus: 'miss' } },
                  ],
                  main,
                  httpRequestsAdaptiveGroups: [{ count: 1 }],
                },
              ],
            },
          },
        })
      })
    }
    // ---- rulesets (C4) ----
    if (path === '/client/v4/zones/zone-1/rulesets') {
      return ok([
        { id: MANAGED_RULESET_ID, name: 'Cloudflare Managed Ruleset', kind: 'managed', phase: 'http_request_firewall_managed' },
        ...[...cfState.rulesets.entries()].map(([phase, rs]) => ({
          id: rs.id,
          name: `${phase} entrypoint`,
          kind: 'zone',
          phase,
          version: rs.version,
        })),
      ])
    }
    const entrypoint = /^\/client\/v4\/zones\/zone-1\/rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(path)
    if (entrypoint) {
      const phase = entrypoint[1] as string
      if (req.method === 'PUT') {
        return readBody(req).then((body) => {
          const existing = cfState.rulesets.get(phase)
          const next = {
            id: existing?.id ?? `rs-${phase}`,
            version: String(Number(existing?.version ?? '0') + 1),
            rules: ((body.rules as Record<string, unknown>[]) ?? []).map((r, i) => ({
              // Cloudflare assigns an id to a rule created without one
              id: r.id ?? `cr-new-${i + 1}`,
              version: '1',
              ...r,
            })),
          }
          cfState.rulesets.set(phase, next)
          ok({ id: next.id, version: next.version, phase, rules: next.rules })
        })
      }
      const rs = cfState.rulesets.get(phase)
      // A phase the zone has never used has no entrypoint at all
      if (!rs) return send(404, { success: false, errors: [{ code: 1002, message: 'ruleset not found' }], result: null })
      return ok({ id: rs.id, version: rs.version, phase, rules: rs.rules, last_updated: '2026-08-01T00:00:00Z' })
    }
    const rulePatch = /^\/client\/v4\/zones\/zone-1\/rulesets\/([^/]+)\/rules\/([^/]+)$/.exec(path)
    if (rulePatch && (req.method === 'PATCH' || req.method === 'PUT')) {
      const [, rulesetId, ruleId] = rulePatch as unknown as [string, string, string]
      const entry = [...cfState.rulesets.entries()].find(([, rs]) => rs.id === rulesetId)
      if (!entry) return send(404, { success: false, errors: [{ code: 1002, message: 'ruleset not found' }], result: null })
      return readBody(req).then((body) => {
        const [phase, rs] = entry
        const idx = rs.rules.findIndex((r) => r.id === ruleId)
        if (idx < 0) {
          return send(404, { success: false, errors: [{ code: 1003, message: 'rule not found' }], result: null })
        }
        // Cloudflare replaces the rule with what was sent — which is why the
        // service merges against the live rule before calling this.
        rs.rules[idx] = { id: ruleId, version: '2', ...body }
        cfState.rulesets.set(phase, { ...rs, version: String(Number(rs.version) + 1) })
        ok({ id: rs.id, version: rs.version, phase, rules: rs.rules })
      })
    }
    // ---- IP access rules (C4) ----
    if (path === '/client/v4/zones/zone-1/firewall/access_rules/rules') {
      if (req.method === 'POST') {
        return readBody(req).then((body) => {
          const id = `ar-${cfState.nextAccessRuleId++}`
          const rule = { id, scope: { type: 'zone' }, created_on: '2026-08-20T00:00:00Z', ...body }
          cfState.accessRules.set(id, rule)
          ok(rule)
        })
      }
      const items = [...cfState.accessRules.values()]
      return ok(items, { page: 1, per_page: 50, count: items.length, total_count: items.length, total_pages: 1 })
    }
    if (path.startsWith('/client/v4/zones/zone-1/firewall/access_rules/rules/')) {
      const id = path.split('/').pop() as string
      if (!cfState.accessRules.has(id)) {
        return send(404, { success: false, errors: [{ code: 1004, message: 'not found' }], result: null })
      }
      if (req.method === 'DELETE') {
        cfState.accessRules.delete(id)
        return ok({ id })
      }
      return ok(cfState.accessRules.get(id))
    }
    if (path === '/client/v4/zones/zone-1/settings') return ok([])
    if (path === '/client/v4/zones/zone-1') return ok(ZONE_1)
    return send(404, { success: false, errors: [{ code: 7003, message: 'not found' }], result: null })
  })
  resetSettings()
  resetRulesets()
  return new Promise((resolve) => cfServer.listen(port, '127.0.0.1', () => resolve()))
}

/** Create a Cloudflare cloud account through the shipped cloud-accounts API. */
async function connectAccount(name: string, cfAccountId = 'acct-123'): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/cloud-accounts',
      payload: {
        name,
        provider: 'cloudflare',
        config: { accountId: cfAccountId },
        secrets: { apiToken: 'cf-token-value' },
      },
    }),
  )
  expect(res.statusCode).toBe(201)
  return res.json().id as string
}

/** `domains.domain` is globally unique, so every test hostname must be run-unique. */
const host = (label: string): string => `${label}-${run}.example.com`

/**
 * Fake the state the shipped app-domain path leaves behind: a `domains` row plus
 * an `app_domains_ext` row pointing at a Cloudflare record. This is what makes a
 * DNS record "managed", and therefore protected.
 */
async function markRecordManaged(recordId: string, hostname: string, acmeState = 'issued'): Promise<string> {
  const domainId = newId()
  const appId = newId()
  await db.insert(domains).values({
    id: domainId,
    workspaceId: owner.workspaceId,
    domain: hostname,
    verificationRecord: {},
  })
  await db.insert(appDomainsExt).values({
    workspaceId: owner.workspaceId,
    domainId,
    appId,
    provider: 'cloudflare',
    zoneId: 'zone-1',
    recordId,
    acmeState: acmeState as 'issued',
  })
  return appId
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('cfowner')
  await startCfMock()
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
  closeCloudflareRedis()
  await new Promise<void>((resolve) => cfServer.close(() => resolve()))
})

describe('cloudflare C0', () => {
  it('lists only cloudflare cloud accounts, with the cf account id', async () => {
    const id = await connectAccount('cf-primary')

    // a non-cloudflare account must not appear in this list
    const other = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'do-acct', provider: 'digitalocean', config: {}, secrets: { token: 'do-token' } },
      }),
    )
    expect(other.statusCode).toBe(201)

    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/cloudflare/accounts' }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { id: string; cfAccountId: string }[]
    expect(items.map((i) => i.id)).toContain(id)
    expect(items.every((i) => i.cfAccountId === 'acct-123')).toBe(true)
    // no secret material may appear anywhere in the payload
    expect(res.body).not.toContain('cf-token-value')
  })

  it('rejects a non-cloudflare account with wrong_provider', async () => {
    const create = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'linode-acct', provider: 'linode', config: {}, secrets: { token: 'lin-token' } },
      }),
    )
    expect(create.statusCode).toBe(201)

    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${create.json().id}/verify` }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('wrong_provider')
  })

  it('404s an account from another workspace', async () => {
    const stranger = await register('cfstranger')
    const id = await connectAccount('cf-scoped')
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/cloudflare/accounts/${id}/verify`,
      headers: { cookie: stranger.cookie, 'x-workspace-id': stranger.workspaceId },
    })
    expect(res.statusCode).toBe(404)
  })

  it('measures capabilities: a 403 probe is "denied", not "error"', async () => {
    const id = await connectAccount('cf-caps')
    cfState.denyDns = true

    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/verify?zoneId=zone-1` }),
    )
    expect(res.statusCode).toBe(200)
    const caps = res.json()

    expect(caps.tokenValid).toBe(true)
    expect(caps.accountName).toBe('Test Account')
    expect(caps.zoneCount).toBe(3)
    expect(caps.probedZoneId).toBe('zone-1')

    expect(caps.probes.account.state).toBe('ok')
    expect(caps.probes.zones.state).toBe('ok')
    expect(caps.probes.zoneSettings.state).toBe('ok')
    expect(caps.probes.firewall.state).toBe('ok')

    // the one denied capability names the permission to add
    expect(caps.probes.dns.state).toBe('denied')
    expect(caps.probes.dns.permission).toContain('DNS')

    // C3 measures analytics too — over GraphQL, which fails differently (§C3)
    expect(caps.probes.analytics.state).toBe('ok')

    // unshipped phases are honestly "unknown", never a fake green tick
    expect(caps.probes.logs.state).toBe('unknown')
    expect(caps.probes.healthChecks.state).toBe('unknown')
  })

  it('skips zone-level probes when no zone is given', async () => {
    const id = await connectAccount('cf-nozone')
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/verify` }))
    expect(res.statusCode).toBe(200)
    const caps = res.json()
    expect(caps.probedZoneId).toBeNull()
    expect(caps.probes.account.state).toBe('ok')
    expect(caps.probes.dns.state).toBe('unknown')
    expect(caps.probes.zoneSettings.state).toBe('unknown')
  })

  it('reports a dead token without probing further, and marks the account error', async () => {
    const id = await connectAccount('cf-deadtoken')
    cfState.tokenStatus = 'disabled'
    try {
      const res = await app.inject(
        asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/verify?zoneId=zone-1` }),
      )
      expect(res.statusCode).toBe(200)
      const caps = res.json()
      expect(caps.tokenValid).toBe(false)
      expect(caps.tokenStatus).toBe('disabled')
      // every probe stays unmeasured — a dead token makes them meaningless
      expect(caps.probes.account.state).toBe('unknown')
      expect(caps.probes.zones.state).toBe('unknown')

      // the shipped cloud-account health fields carry the failure
      const account = await app.inject(asOwner({ method: 'GET', url: `/api/v1/cloud-accounts/${id}` }))
      expect(account.json().status).toBe('error')
    } finally {
      cfState.tokenStatus = 'active'
    }
  })

  it('normalizes the zone list and passes cloudflare paging through', async () => {
    const id = await connectAccount('cf-zones')
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/zones` }))
    expect(res.statusCode).toBe(200)
    const page = res.json()
    expect(page.total).toBe(3)
    expect(page.page).toBe(1)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      id: 'zone-1',
      name: 'example.com',
      status: 'active',
      paused: false,
      plan: 'Free Website',
      developmentMode: 0,
    })
    expect(page.items[0].nameServers).toEqual(['ns1.cloudflare.com', 'ns2.cloudflare.com'])
  })

  it('reads one zone', async () => {
    const id = await connectAccount('cf-onezone')
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/zones/zone-1` }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().name).toBe('example.com')
  })

  it('maps a cloudflare 404 to our 404, not a 502', async () => {
    const id = await connectAccount('cf-missingzone')
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/zones/zone-missing` }),
    )
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('cloudflare_not_found')
  })

  it('fails clearly when the account has no api token stored', async () => {
    const create = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'cf-notoken', provider: 'cloudflare', config: { accountId: 'acct-123' }, secrets: {} },
      }),
    )
    expect(create.statusCode).toBe(201)
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${create.json().id}/zones` }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('missing_credentials')
  })

  it('requires a viewer session', async () => {
    const id = await connectAccount('cf-authz')
    const res = await app.inject({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/zones` })
    expect(res.statusCode).toBe(401)
  })
})

describe('cloudflare C1 — DNS', () => {
  let accountId: string

  beforeAll(async () => {
    accountId = await connectAccount('cf-dns')
    cfState.denyDns = false
  })

  const dnsUrl = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/dns`

  it('creates, lists and deletes a record', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'A', name: 'api.example.com', content: '203.0.113.10', ttl: 300 } }),
    )
    expect(created.statusCode).toBe(201)
    const record = created.json()
    expect(record).toMatchObject({ type: 'A', name: 'api.example.com', content: '203.0.113.10', ttl: 300, proxied: false })
    expect(record.editable).toBe(true)
    expect(record.managedBy).toBeNull()

    const list = await app.inject(asOwner({ method: 'GET', url: dnsUrl() }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.some((r: { id: string }) => r.id === record.id)).toBe(true)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `${dnsUrl()}/${record.id}` }))
    expect(del.statusCode).toBe(204)

    const after = await app.inject(asOwner({ method: 'GET', url: dnsUrl() }))
    expect(after.json().items.some((r: { id: string }) => r.id === record.id)).toBe(false)
  })

  it('forces ttl=1 on a proxied record, because Cloudflare rejects any other value', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: dnsUrl(),
        payload: { type: 'A', name: 'proxied.example.com', content: '203.0.113.11', ttl: 3600, proxied: true },
      }),
    )
    expect(created.statusCode).toBe(201)
    expect(created.json().ttl).toBe(1)
    expect(created.json().proxied).toBe(true)
  })

  it('rejects a record type it cannot edit correctly', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'SRV', name: '_sip._tcp.example.com', content: 'x' } }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('lists an uneditable type read-only rather than hiding it', async () => {
    cfState.records.set('rec-srv', {
      id: 'rec-srv',
      type: 'SRV',
      name: '_sip._tcp.example.com',
      content: '1 5060 sip.example.com',
      ttl: 1,
    })
    const list = await app.inject(asOwner({ method: 'GET', url: dnsUrl() }))
    const srv = list.json().items.find((r: { id: string }) => r.id === 'rec-srv')
    expect(srv).toBeTruthy()
    expect(srv.editable).toBe(false)
    cfState.records.delete('rec-srv')
  })

  it('flags a record the platform published for an app domain', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'CNAME', name: host('app'), content: 'ingress.test' } }),
    )
    const recordId = created.json().id as string
    const appId = await markRecordManaged(recordId, host('app'))

    const list = await app.inject(asOwner({ method: 'GET', url: dnsUrl() }))
    const row = list.json().items.find((r: { id: string }) => r.id === recordId)
    expect(row.managedBy).toMatchObject({ appId, domain: host('app'), acmeState: 'issued' })
  })

  it('refuses to delete a record an app domain owns', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'CNAME', name: host('shop'), content: 'ingress.test' } }),
    )
    const recordId = created.json().id as string
    const appId = await markRecordManaged(recordId, host('shop'))

    const del = await app.inject(asOwner({ method: 'DELETE', url: `${dnsUrl()}/${recordId}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('record_managed_by_app')
    expect(del.json().error.details.appId).toBe(appId)

    // and it is still there — the refusal was not a partial delete
    const list = await app.inject(asOwner({ method: 'GET', url: dnsUrl() }))
    expect(list.json().items.some((r: { id: string }) => r.id === recordId)).toBe(true)
  })

  it('refuses to proxy a managed record without an acknowledgement, then allows it with one', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'CNAME', name: host('blog'), content: 'ingress.test' } }),
    )
    const recordId = created.json().id as string
    await markRecordManaged(recordId, host('blog'), 'issued')

    const blocked = await app.inject(
      asOwner({ method: 'PATCH', url: `${dnsUrl()}/${recordId}`, payload: { proxied: true } }),
    )
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('record_managed_by_app')
    expect(blocked.json().error.message).toContain('HTTP-01')

    const forced = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `${dnsUrl()}/${recordId}`,
        payload: { proxied: true, acknowledgeProxyBreaksAcme: true },
      }),
    )
    expect(forced.statusCode).toBe(200)
    expect(forced.json().proxied).toBe(true)
  })

  it('allows an unrelated edit to a managed record', async () => {
    const created = await app.inject(
      asOwner({ method: 'POST', url: dnsUrl(), payload: { type: 'CNAME', name: host('docs'), content: 'ingress.test' } }),
    )
    const recordId = created.json().id as string
    await markRecordManaged(recordId, host('docs'))

    const res = await app.inject(
      asOwner({ method: 'PATCH', url: `${dnsUrl()}/${recordId}`, payload: { comment: 'managed by ibrahim' } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().comment).toBe('managed by ibrahim')
  })

  it('needs editor rights to write', async () => {
    const viewer = await register('cfdnsviewer')
    const add = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `t${run}-cfdnsviewer@example.com`, role: 'viewer' },
      }),
    )
    expect(add.statusCode).toBe(201)

    const res = await app.inject({
      method: 'POST',
      url: dnsUrl(),
      headers: { cookie: viewer.cookie, 'x-workspace-id': owner.workspaceId },
      payload: { type: 'A', name: 'nope.example.com', content: '203.0.113.99' },
    })
    expect(res.statusCode).toBe(403)
  })

  it('maps a missing record to 404', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: `${dnsUrl()}/rec-nonexistent` }))
    expect(res.statusCode).toBe(404)
  })
})

describe('cloudflare C1 — SSL', () => {
  let accountId: string

  beforeAll(async () => {
    accountId = await connectAccount('cf-ssl')
  })

  const sslUrl = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/ssl`

  it('assembles mode, TLS floor and certificates, soonest expiry first', async () => {
    cfState.denySslPacks = false
    const res = await app.inject(asOwner({ method: 'GET', url: sslUrl() }))
    expect(res.statusCode).toBe(200)
    const ssl = res.json()

    expect(ssl.mode).toBe('full')
    expect(ssl.minTlsVersion).toBe('1.2')
    expect(ssl.alwaysUseHttps).toBe(true)
    expect(ssl.universalSslEnabled).toBe(true)
    expect(ssl.verification[0]).toMatchObject({ hostname: 'example.com', status: 'active' })

    // pack-2 expires sooner, so it sorts first — the only ordering this list is read for
    expect(ssl.certificatePacks.map((p: { id: string }) => p.id)).toEqual(['pack-2', 'pack-1'])
    expect(ssl.certificatePacks[1]).toMatchObject({ authority: 'lets_encrypt', validityDays: 90 })
    expect(typeof ssl.certificatePacks[1].daysToExpiry).toBe('number')
    expect(ssl.unavailable).toEqual([])
  })

  it('reports a denied part instead of blanking the panel', async () => {
    cfState.denySslPacks = true
    try {
      const res = await app.inject(asOwner({ method: 'GET', url: sslUrl() }))
      expect(res.statusCode).toBe(200)
      const ssl = res.json()

      // the readable parts still arrive
      expect(ssl.mode).toBe('full')
      // the denied one is null AND named, not silently an empty list
      expect(ssl.certificatePacks).toBeNull()
      expect(ssl.unavailable).toHaveLength(1)
      expect(ssl.unavailable[0].part).toBe('certificates')
      expect(ssl.unavailable[0].reason).toContain('not permitted')
    } finally {
      cfState.denySslPacks = false
    }
  })
})

describe('cloudflare C2 — zone settings', () => {
  let accountId: string

  beforeAll(async () => {
    accountId = await connectAccount('cf-settings')
  })

  const url = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/settings`

  it('returns only the curated allow-list, with plan gates and help text', async () => {
    resetSettings()
    const res = await app.inject(asOwner({ method: 'GET', url: url() }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { id: string; editable: boolean; readOnly: boolean; value: unknown; timeRemaining?: number }[]
    const byId = new Map(items.map((i) => [i.id, i]))

    // a setting Cloudflare returns but we do not manage never reaches the UI
    expect(byId.has('mirage')).toBe(false)

    expect(byId.get('cache_level')).toMatchObject({ value: 'aggressive', editable: true, group: 'cache', kind: 'enum' })
    expect(byId.get('browser_cache_ttl')?.value).toBe(14400)

    // Cloudflare's own plan gate is reported, not hidden
    expect(byId.get('early_hints')?.editable).toBe(false)

    // development mode carries its countdown
    expect(byId.get('development_mode')?.timeRemaining).toBe(7200)

    // HSTS is present but flagged unwritable rather than half-editable
    expect(byId.get('security_header')).toMatchObject({ readOnly: true, editable: false })
    expect(String(byId.get('security_header')?.value)).toContain('max-age')
  })

  it('applies a valid change', async () => {
    resetSettings()
    const res = await app.inject(
      asOwner({ method: 'PATCH', url: url(), payload: { items: [{ id: 'cache_level', value: 'basic' }] } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ applied: [{ id: 'cache_level', value: 'basic' }], failed: [] })

    const after = await app.inject(asOwner({ method: 'GET', url: `${url()}?refresh=1` }))
    const cacheLevel = after.json().items.find((i: { id: string }) => i.id === 'cache_level')
    expect(cacheLevel.value).toBe('basic')
  })

  it('rejects a setting outside the allow-list', async () => {
    const res = await app.inject(
      asOwner({ method: 'PATCH', url: url(), payload: { items: [{ id: 'mirage', value: 'on' }] } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_setting')
  })

  it('rejects an invalid value before touching Cloudflare', async () => {
    const res = await app.inject(
      asOwner({ method: 'PATCH', url: url(), payload: { items: [{ id: 'cache_level', value: 'turbo' }] } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_setting_value')
    expect(res.json().error.details.allowed).toContain('aggressive')
  })

  it('validates every item before writing any of them', async () => {
    resetSettings()
    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: url(),
        payload: { items: [{ id: 'brotli', value: 'off' }, { id: 'cache_level', value: 'nonsense' }] },
      }),
    )
    expect(res.statusCode).toBe(400)
    // the valid first item must NOT have been applied
    const after = await app.inject(asOwner({ method: 'GET', url: `${url()}?refresh=1` }))
    const brotli = after.json().items.find((i: { id: string }) => i.id === 'brotli')
    expect(brotli.value).toBe('on')
  })

  it('refuses an SSL downgrade without an acknowledgement, then allows it with one', async () => {
    resetSettings()
    const blocked = await app.inject(
      asOwner({ method: 'PATCH', url: url(), payload: { items: [{ id: 'ssl', value: 'flexible' }] } }),
    )
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('setting_weakens_security')
    expect(blocked.json().error.message).toContain('unencrypted')

    const forced = await app.inject(
      asOwner({
        method: 'PATCH',
        url: url(),
        payload: { items: [{ id: 'ssl', value: 'flexible' }], acknowledgeInsecure: true },
      }),
    )
    expect(forced.statusCode).toBe(200)
    expect(forced.json().applied).toEqual([{ id: 'ssl', value: 'flexible' }])
  })

  it('guards the other security-weakening changes too', async () => {
    resetSettings()
    for (const item of [
      { id: 'min_tls_version', value: '1.0' },
      { id: 'security_level', value: 'off' },
      { id: 'browser_check', value: 'off' },
      { id: 'always_use_https', value: 'off' },
    ]) {
      const res = await app.inject(asOwner({ method: 'PATCH', url: url(), payload: { items: [item] } }))
      expect(res.statusCode, `${item.id} should be guarded`).toBe(409)
    }
  })

  it('reports a plan-gated failure beside the changes that succeeded', async () => {
    resetSettings()
    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: url(),
        payload: { items: [{ id: 'brotli', value: 'off' }, { id: 'early_hints', value: 'on' }] },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.applied).toEqual([{ id: 'brotli', value: 'off' }])
    expect(body.failed).toHaveLength(1)
    expect(body.failed[0].id).toBe('early_hints')
  })

  it('needs editor rights', async () => {
    const viewer = await register('cfsettingsviewer')
    const add = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `t${run}-cfsettingsviewer@example.com`, role: 'viewer' },
      }),
    )
    expect(add.statusCode).toBe(201)

    const res = await app.inject({
      method: 'PATCH',
      url: url(),
      headers: { cookie: viewer.cookie, 'x-workspace-id': owner.workspaceId },
      payload: { items: [{ id: 'brotli', value: 'off' }] },
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('cloudflare C2 — cache purge', () => {
  let accountId: string

  beforeAll(async () => {
    accountId = await connectAccount('cf-purge')
  })

  const url = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/purge`

  it('refuses to purge everything without an explicit confirmation', async () => {
    cfState.purges = []
    const res = await app.inject(asOwner({ method: 'POST', url: url(), payload: { scope: 'everything' } }))
    expect(res.statusCode).toBe(400)
    expect(cfState.purges).toHaveLength(0)
  })

  it('purges everything when confirmed', async () => {
    cfState.purges = []
    const res = await app.inject(
      asOwner({ method: 'POST', url: url(), payload: { scope: 'everything', confirmPurgeEverything: true } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().scope).toBe('everything')
    expect(cfState.purges[0]).toEqual({ purge_everything: true })
  })

  it('purges specific URLs', async () => {
    cfState.purges = []
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: url(),
        payload: { scope: 'files', values: ['https://example.com/app.js', 'https://example.com/app.css'] },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().count).toBe(2)
    expect(cfState.purges[0]).toEqual({ files: ['https://example.com/app.js', 'https://example.com/app.css'] })
  })

  it('rejects a relative path, which Cloudflare would silently not purge', async () => {
    cfState.purges = []
    const res = await app.inject(
      asOwner({ method: 'POST', url: url(), payload: { scope: 'files', values: ['/app.js'] } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('purge_invalid_url')
    expect(cfState.purges).toHaveLength(0)
  })

  it('names the plan when purging by tag on a non-Enterprise zone', async () => {
    cfState.purges = []
    const res = await app.inject(
      asOwner({ method: 'POST', url: url(), payload: { scope: 'tags', values: ['product-page'] } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('purge_requires_enterprise')
    expect(res.json().error.message).toContain('Free Website')
    // refused locally — no wasted Cloudflare call
    expect(cfState.purges).toHaveLength(0)
  })

  it('needs at least one value for a scoped purge', async () => {
    const res = await app.inject(asOwner({ method: 'POST', url: url(), payload: { scope: 'hosts', values: [] } }))
    expect(res.statusCode).toBe(400)
  })
})

describe('cloudflare C3 — analytics', () => {
  let accountId: string
  beforeAll(async () => {
    accountId = await connectAccount('cf-analytics')
  })

  const url = (qs: string) => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/analytics?${qs}`

  it('multiplies sampled counts back out instead of reporting the sample', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h&dimension=time') }))
    expect(res.statusCode).toBe(200)
    const body = res.json()

    // the mock sampled one request in ten: 5 counted → 50 served
    expect(body.sampled).toBe(true)
    expect(body.sampleInterval).toBe(10)
    expect(body.series[0].requests).toBe(50)

    // summary comes off the cacheStatus slice: (6 + 1 + 3) × 10
    expect(body.summary.requests).toBe(100)
    // hit + revalidated are both served from cache; only `hit` would understate it
    expect(body.summary.cachedRequests).toBe(70)
    expect(body.summary.cacheHitRatio).toBeCloseTo(0.7, 5)
  })

  it('zero-fills the gaps between buckets, so a quiet hour is not drawn as a slope', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h&dimension=time&limit=20') }))
    const series = res.json().series as { ts: string; requests: number }[]
    // the mock returns 10:00 and 12:00 — 11:00 must exist, at zero
    const eleven = series.find((p) => p.ts.startsWith('2026-08-19T11:'))
    expect(eleven).toBeDefined()
    expect(eleven!.requests).toBe(0)
  })

  it('serves hourly buckets on a non-Enterprise plan and says the granularity was clamped', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=1h&dimension=time') }))
    const body = res.json()
    // 1-minute granularity is Enterprise-only; the zone is Free
    expect(body.granularity).toBe('hour')
    expect(body.granularityClamped).toBe(true)
  })

  it('clamps a range the plan does not retain, and names what it gave instead', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=30d&dimension=time') }))
    const body = res.json()
    expect(body.range).not.toBe('30d')
    expect(body.clamped.requested).toBe('30d')
    expect(body.clamped.granted).toBe(body.range)
    expect(body.clamped.retentionDays).toBe(3)
  })

  it('returns a breakdown with shares for a non-time dimension', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h&dimension=country&limit=5') }))
    const body = res.json()
    expect(body.series).toBeNull()
    expect(body.breakdown).toHaveLength(2)
    expect(body.breakdown[0]).toMatchObject({ key: 'MY', requests: 60 })
    // share is against the window total (100), not against the returned rows
    expect(body.breakdown[0].share).toBeCloseTo(0.6, 5)
  })

  it('maps a GraphQL permission failure to a 403, not a 200 with empty charts', async () => {
    cfState.denyAnalytics = true
    try {
      const res = await app.inject(asOwner({ method: 'GET', url: url('range=6h&dimension=status') }))
      expect(res.statusCode).toBe(403)
      expect(res.json().error.code).toBe('cloudflare_scope_missing')
    } finally {
      cfState.denyAnalytics = false
    }
  })

  it('reports analytics as denied — not broken — when GraphQL refuses the token', async () => {
    const id = await connectAccount('cf-analytics-denied')
    cfState.denyAnalytics = true
    try {
      const res = await app.inject(
        asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${id}/verify?zoneId=zone-1` }),
      )
      const caps = res.json()
      expect(caps.probes.analytics.state).toBe('denied')
      expect(caps.probes.analytics.permission).toContain('Analytics')
      // a GraphQL denial must not contaminate the REST probes
      expect(caps.probes.zoneSettings.state).toBe('ok')
    } finally {
      cfState.denyAnalytics = false
    }
  })

  it('reports per-script Workers usage with an error rate', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/cloudflare/accounts/${accountId}/workers/analytics?range=24h` }),
    )
    expect(res.statusCode).toBe(200)
    const item = res.json().items[0]
    expect(item.scriptName).toBe('edge-router')
    expect(item.errorRate).toBeCloseTo(0.025, 5)
    expect(item.cpuTimeP99).toBe(9000)
  })
})

describe('cloudflare C3 — threats', () => {
  let accountId: string
  beforeAll(async () => {
    accountId = await connectAccount('cf-threats')
  })

  const url = (qs: string) => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/threats?${qs}`

  it('returns facets without pulling individual events', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h') }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.total).toBe(30)
    expect(body.events).toBeNull()
    expect(body.facets.action[0]).toMatchObject({ key: 'block', count: 20 })
    expect(body.facets.action[0].share).toBeCloseTo(20 / 30, 5)
    expect(body.facets.country[0].key).toBe('MY')
  })

  it('pulls raw events only when asked', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h&mode=raw&limit=10') }))
    const body = res.json()
    expect(body.events).toHaveLength(1)
    expect(body.events[0]).toMatchObject({
      action: 'block',
      clientIp: '203.0.113.9',
      path: '/wp-login.php',
      rayId: 'ray-1',
    })
  })

  it('passes a filter into the Cloudflare query, escaped', async () => {
    cfState.graphql = []
    const res = await app.inject(
      asOwner({ method: 'GET', url: url('range=24h&action=block&country=MY&refresh=1') }),
    )
    expect(res.statusCode).toBe(200)
    const query = cfState.graphql.find((q) => q.includes('IbrahimZoneThreats')) ?? ''
    expect(query).toContain('action: "block"')
    expect(query).toContain('clientCountryName: "MY"')
  })

  it('cannot be made to inject GraphQL through a filter value', async () => {
    cfState.graphql = []
    const res = await app.inject(
      asOwner({
        method: 'GET',
        url: `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/threats?range=24h&refresh=1&ruleId=${encodeURIComponent('a" } ) { evil')}`,
      }),
    )
    expect(res.statusCode).toBe(200)
    const query = cfState.graphql.find((q) => q.includes('IbrahimZoneThreats')) ?? ''
    // the quote is escaped inside the literal, so the payload stays a value:
    // the document still has exactly its own six group selections and nothing else
    expect(query).toContain('ruleId: "a\\" } ) { evil"')
    expect(query.match(/firewallEventsAdaptiveGroups\(/g) ?? []).toHaveLength(6)
  })
})

describe('cloudflare C4 — firewall rules', () => {
  let accountId: string
  let seq = 0

  // A fresh account per test isolates the read cache; resetting the mock's
  // rulesets isolates the versions the concurrency guard is checked against.
  beforeEach(async () => {
    resetRulesets()
    accountId = await connectAccount(`cf-fw-${seq++}`)
  })

  const rulesUrl = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/rules`
  const phaseUrl = (phase: string) => `${rulesUrl()}/${phase}`

  const readPhase = async (phase: string) => {
    const res = await app.inject(asOwner({ method: 'GET', url: `${rulesUrl()}?refresh=1` }))
    expect(res.statusCode).toBe(200)
    return res.json().phases.find((p: { phase: string }) => p.phase === phase)
  }

  it('normalizes all three phases, and an unused phase is empty rather than broken', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: rulesUrl() }))
    expect(res.statusCode).toBe(200)
    const phases = res.json().phases as Record<string, unknown>[]
    expect(phases.map((p) => p.phase)).toEqual([
      'http_request_firewall_custom',
      'http_ratelimit',
      'http_request_firewall_managed',
    ])

    const custom = phases[0] as { rules: Record<string, unknown>[]; version: string; replaceable: boolean }
    expect(custom.version).toBe('3')
    expect(custom.replaceable).toBe(true)
    expect(custom.rules[0]).toMatchObject({ id: 'cr-1', action: 'block', enabled: true })

    // the phase Cloudflare 404s is empty and still writable — not "unavailable"
    const ratelimit = phases[1] as { exists: boolean; unavailable: string | null; rules: unknown[] }
    expect(ratelimit.exists).toBe(false)
    expect(ratelimit.unavailable).toBeNull()
    expect(ratelimit.rules).toEqual([])

    // managed rulesets carry their name and their override, and are not replaceable
    const managed = phases[2] as { replaceable: boolean; rules: { managed: Record<string, unknown> }[] }
    expect(managed.replaceable).toBe(false)
    expect(managed.rules[0].managed).toMatchObject({
      rulesetName: 'Cloudflare Managed Ruleset',
      overrides: { action: 'managed_challenge' },
    })
  })

  it('refuses a blind replace, and a replace made against a stale version', async () => {
    const blind = await app.inject(
      asOwner({ method: 'PUT', url: phaseUrl('http_request_firewall_custom'), payload: { rules: [] } }),
    )
    expect(blind.statusCode).toBe(400)
    expect(blind.json().error.code).toBe('expected_version_required')

    const stale = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: { rules: [], expectedVersion: '1' },
      }),
    )
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('ruleset_changed')

    // nothing was written
    const phase = await readPhase('http_request_firewall_custom')
    expect(phase.rules).toHaveLength(2)
  })

  it('refuses a rule that blocks every request until it is acknowledged', async () => {
    const before = await readPhase('http_request_firewall_custom')
    const payload = {
      expectedVersion: before.version,
      rules: [{ action: 'block', expression: 'true', description: 'lockdown' }],
    }

    const refused = await app.inject(
      asOwner({ method: 'PUT', url: phaseUrl('http_request_firewall_custom'), payload }),
    )
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error.code).toBe('rule_blocks_everything')

    const allowed = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: { ...payload, acknowledgeBlocksEverything: true },
      }),
    )
    expect(allowed.statusCode).toBe(200)
    expect(allowed.json().phase.rules[0].blocksEverything).toBe(true)
  })

  it('does not treat a `log` rule matching everything as an outage', async () => {
    const before = await readPhase('http_request_firewall_custom')
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: {
          expectedVersion: before.version,
          rules: [{ action: 'log', expression: 'true' }],
        },
      }),
    )
    expect(res.statusCode).toBe(200)
  })

  it('reports what the replace changed: added, removed, reordered', async () => {
    const before = await readPhase('http_request_firewall_custom')
    const [first, second] = before.rules as Record<string, unknown>[]

    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: {
          expectedVersion: before.version,
          rules: [
            // reordered, and rule 1 re-actioned; a third rule added. Every other
            // field is echoed back — a PUT replaces the phase, so a field left
            // out is a field deleted, and the diff says so.
            {
              id: second.id,
              action: second.action,
              expression: second.expression,
              description: second.description,
              actionParameters: second.actionParameters,
            },
            {
              id: first.id,
              action: 'managed_challenge',
              expression: first.expression,
              description: first.description,
            },
            { action: 'block', expression: 'ip.src eq 198.51.100.7' },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const diff = res.json().diff
    expect(diff.added).toHaveLength(1)
    expect(diff.removed).toHaveLength(0)
    expect(diff.reordered).toBe(true)
    expect(diff.changed[0]).toMatchObject({ id: first.id, fields: ['action'] })
  })

  it('keeps action parameters it does not model, so editing one rule cannot delete another', async () => {
    const before = await readPhase('http_request_firewall_custom')
    const skipRule = (before.rules as Record<string, unknown>[])[1]
    expect(skipRule.actionParameters).toMatchObject({ ruleset: 'current', phases: ['http_ratelimit'] })

    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: {
          expectedVersion: before.version,
          rules: (before.rules as Record<string, unknown>[]).map((r) => ({
            id: r.id,
            action: r.action,
            expression: r.expression,
            enabled: r.enabled,
            description: r.description,
            actionParameters: r.actionParameters,
          })),
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const after = res.json().phase.rules[1]
    expect(after.actionParameters).toMatchObject({ ruleset: 'current', phases: ['http_ratelimit'] })
    expect(res.json().diff.changed).toHaveLength(0)
  })

  it('never replaces a managed phase wholesale', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_managed'),
        payload: { rules: [], expectedVersion: '2' },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('managed_phase_override_only')
  })

  it('overrides a managed ruleset, but will not rewrite its action or expression', async () => {
    const override = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `${phaseUrl('http_request_firewall_managed')}/mr-1`,
        payload: { overrides: { action: 'block', rules: [{ id: 'waf-100001', enabled: false }] } },
      }),
    )
    expect(override.statusCode).toBe(200)
    const rule = override.json().rules[0]
    expect(rule.managed.overrides).toMatchObject({ action: 'block' })
    // the deployment itself is untouched — still an execute of the same ruleset
    expect(rule.action).toBe('execute')
    expect(rule.managed.rulesetId).toBe(MANAGED_RULESET_ID)

    const rewrite = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `${phaseUrl('http_request_firewall_managed')}/mr-1`,
        payload: { action: 'block' },
      }),
    )
    expect(rewrite.statusCode).toBe(400)
    expect(rewrite.json().error.code).toBe('managed_rule_not_editable')
  })

  it('disables one custom rule without touching its expression or its neighbours', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `${phaseUrl('http_request_firewall_custom')}/cr-1`,
        payload: { enabled: false },
      }),
    )
    expect(res.statusCode).toBe(200)
    const rules = res.json().rules as Record<string, unknown>[]
    expect(rules[0]).toMatchObject({
      id: 'cr-1',
      enabled: false,
      action: 'block',
      expression: 'ip.src eq 203.0.113.1',
    })
    expect(rules[1]).toMatchObject({ id: 'cr-2', action: 'skip' })
  })

  it('refuses to enable a catch-all block through the single-rule path too', async () => {
    const before = await readPhase('http_request_firewall_custom')
    // park a disabled catch-all, then try to switch it on
    await app.inject(
      asOwner({
        method: 'PUT',
        url: phaseUrl('http_request_firewall_custom'),
        payload: {
          expectedVersion: before.version,
          rules: [{ action: 'block', expression: 'ip.src ne 0.0.0.0', enabled: false }],
        },
      }),
    )
    const parked = await readPhase('http_request_firewall_custom')
    const ruleId = (parked.rules as { id: string }[])[0].id

    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `${phaseUrl('http_request_firewall_custom')}/${ruleId}`,
        payload: { enabled: true },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('rule_blocks_everything')
  })
})

describe('cloudflare C4 — IP access rules', () => {
  let accountId: string
  let seq = 0

  beforeEach(async () => {
    resetRulesets()
    accountId = await connectAccount(`cf-access-${seq++}`)
  })

  const url = () => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/access-rules`

  it('creates, lists and deletes a rule', async () => {
    const create = await app.inject(
      asOwner({
        method: 'POST',
        url: url(),
        payload: { mode: 'block', target: 'ip', value: '203.0.113.55', notes: 'scanner' },
      }),
    )
    expect(create.statusCode).toBe(201)
    const rule = create.json()
    expect(rule).toMatchObject({ mode: 'block', target: 'ip', value: '203.0.113.55', editable: true })

    const list = await app.inject(asOwner({ method: 'GET', url: `${url()}?refresh=1` }))
    expect(list.json().items).toHaveLength(1)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `${url()}/${rule.id}` }))
    expect(del.statusCode).toBe(204)

    const after = await app.inject(asOwner({ method: 'GET', url: `${url()}?refresh=1` }))
    expect(after.json().items).toHaveLength(0)
  })

  it('refuses a rule that blocks the address the request came from', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: url(), payload: { mode: 'block', target: 'ip', value: '127.0.0.1' } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('rule_blocks_you')

    const acknowledged = await app.inject(
      asOwner({
        method: 'POST',
        url: url(),
        payload: { mode: 'block', target: 'ip', value: '127.0.0.1', acknowledgeSelfBlock: true },
      }),
    )
    expect(acknowledged.statusCode).toBe(201)
  })

  it('catches a range that contains the caller, not just an exact match', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: url(),
        payload: { mode: 'managed_challenge', target: 'ip_range', value: '127.0.0.0/24' },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('rule_blocks_you')
  })

  it('allows an allow-list rule for your own address', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: url(), payload: { mode: 'whitelist', target: 'ip', value: '127.0.0.1' } }),
    )
    expect(res.statusCode).toBe(201)
  })
})

describe('cloudflare C5 — apps seam', () => {
  let accountId: string
  beforeAll(async () => {
    accountId = await connectAccount('cf-appseam')
  })

  it('narrows analytics to one hostname, summary included', async () => {
    cfState.graphql = []
    const res = await app.inject(
      asOwner({
        method: 'GET',
        url: `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/analytics?range=24h&dimension=time&host=app.example.com`,
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().host).toBe('app.example.com')

    const query = cfState.graphql.find((q) => q.includes('IbrahimZoneAnalytics')) ?? ''
    // both aliases carry the host filter — a per-host chart under a whole-zone
    // summary would compare two different populations
    expect(query.match(/clientRequestHTTPHost: "app\.example\.com"/g) ?? []).toHaveLength(2)
  })

  it('caches per host, so one domain does not serve another domain numbers', async () => {
    cfState.graphql = []
    const first = `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/analytics?range=24h&dimension=time&host=a.example.com`
    const second = first.replace('a.example.com', 'b.example.com')
    await app.inject(asOwner({ method: 'GET', url: first }))
    await app.inject(asOwner({ method: 'GET', url: second }))
    const hosts = cfState.graphql.filter((q) => q.includes('IbrahimZoneAnalytics'))
    expect(hosts).toHaveLength(2)
  })

  it('purges one hostname rather than the whole zone', async () => {
    cfState.purges = []
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/purge`,
        payload: { scope: 'hosts', values: ['app.example.com'] },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(cfState.purges[0]).toEqual({ hosts: ['app.example.com'] })
  })
})

describe('cloudflare C3 — dataset field names', () => {
  let accountId: string
  beforeAll(async () => {
    accountId = await connectAccount('cf-fields')
  })

  const url = (qs: string) => `/api/v1/cloudflare/accounts/${accountId}/zones/zone-1/analytics?${qs}`

  it('asks the adaptive dataset for clientRefererHost, not the legacy refererHost', async () => {
    cfState.graphql = []
    const res = await app.inject(asOwner({ method: 'GET', url: url('range=24h&dimension=referer') }))
    expect(res.statusCode).toBe(200)

    const query = cfState.graphql.find((q) => q.includes('IbrahimZoneAnalytics')) ?? ''
    expect(query).toContain('clientRefererHost')
    // the legacy name fails the whole document, summary included
    expect(query).not.toMatch(/\brefererHost\b(?<!clientRefererHost)/)

    const body = res.json()
    expect(body.breakdownUnavailable).toBeNull()
    expect(body.breakdown[0]).toMatchObject({ key: 'news.example.org', requests: 40 })
  })

  it('keeps the summary when Cloudflare refuses one breakdown, and names why', async () => {
    // Cloudflare refuses this one grouping; the time query it falls back to is fine
    cfState.unsupportedField = 'clientRequestPath'
    try {
      const res = await app.inject(
        asOwner({ method: 'GET', url: url('range=24h&dimension=path&refresh=1&limit=1') }),
      )
      expect(res.statusCode).toBe(200)

      // the slice is gone and says so; the window's real numbers are still there
      const body = res.json()
      expect(body.breakdownUnavailable).toContain('unknown field')
      expect(body.breakdown).toEqual([])
      expect(body.truncated).toBe(false)
      expect(body.summary.requests).toBe(100)
    } finally {
      cfState.unsupportedField = null
    }
  })
})
