import { describe, expect, it } from 'vitest'
import { browserVusOf, executionSegment, goDurationSeconds, k6Engine, parseWindowLine, templateExpr, thresholdExpectation } from '../src/modules/loadtests/k6.js'
import { exitCodeOf, generatorJob } from '../src/modules/loadtests/hosts.js'
import { histogramQuantile, mergeSnapshots, mergeSummaries, mergeThresholds, sharesOf, splitProblem } from '../src/modules/loadtests/merge.js'
import { allowOnlyCidrs, subtractCidrs } from '../src/modules/loadtests/netguard.js'
import { WindowAccumulator, limitBreach, thinSeries, windowPoint, type SeriesPoint } from '../src/modules/loadtests/runner.js'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { gateVerdict } from '../src/modules/loadtests/automation.js'
import { p95ChangePercent, regressions } from '../src/modules/loadtests/compare.js'
import { rowsFromCsv } from '../src/modules/loadtests/data.js'
import type { RunSummary } from '../src/modules/loadtests/engine.js'
import { basisFor, normalizeApprovedHost, targetHost } from '../src/modules/loadtests/targets.js'
import { stepSchema } from '../src/modules/pipelines/schemas.js'
import { actionSchema } from '../src/modules/workflows/schemas.js'
import {
  createRunnerSchema,
  declaredHosts,
  definitionProblems,
  definitionSchema,
  loadRequirements,
  parseJsonPath,
  builderRequirements,
  runTestSchema,
  usesBrowser,
  variableName,
} from '../src/modules/loadtests/schemas.js'

/**
 * K6_TESTING L0 — everything that can be proved without a Docker host: the code
 * generator never turns user text into JavaScript, the address guard opens only
 * the holes it was given, and a result is read into our shape.
 */

const definition = (over: Record<string, unknown> = {}) =>
  definitionSchema.parse({
    environment: 'staging',
    target: { baseUrl: 'https://staging.example.com' },
    steps: [{ id: 'a', name: 'Login', method: 'POST', url: '/login' }],
    load: { startVus: 10, stages: [{ seconds: 60, target: 10 }] },
    ...over,
  })

describe('templateExpr', () => {
  it('turns references into v() calls and everything else into literals', () => {
    expect(templateExpr('/users/{{id}}/orders')).toBe('"/users/" + v("id") + "/orders"')
    expect(templateExpr('{{ token }}')).toBe('v("token")')
    expect(templateExpr('')).toBe('""')
  })

  it('never lets typed text leave a string literal', () => {
    const hostile = `"); require("child_process"); ("`
    const expr = templateExpr(hostile)
    // one JSON string literal, which evaluates back to exactly what was typed
    expect(JSON.parse(expr)).toBe(hostile)
  })

  it('leaves a malformed reference as text', () => {
    expect(templateExpr('{{ not a name }}')).toBe('"{{ not a name }}"')
  })
})

describe('compile (builder)', () => {
  it('produces a program that parses, with every step tagged', () => {
    const def = definition({
      steps: [
        {
          id: 'a',
          name: 'Login "quoted"\n// injected',
          method: 'POST',
          url: '/login',
          headers: [{ key: 'X-Key', value: '{{API_KEY}}', enabled: true }],
          body: { mode: 'json', content: '{"email":"{{email}}"}' },
          expectStatus: 200,
          thinkSeconds: 1,
        },
        { id: 'b', name: 'Products', method: 'GET', url: '/products', query: [{ key: 'q', value: '{{term}}', enabled: true }] },
      ],
      thresholds: [{ metric: 'p95', op: '<', value: 500 }],
    })
    const compiled = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
    expect(compiled.steps).toEqual([
      { key: 's1', name: 'Login "quoted"\n// injected' },
      { key: 's2', name: 'Products' },
    ])
    // strip the ESM syntax and let the JS parser decide whether it is a program
    const body = compiled.source
      .replace(/^import .*$/gm, '')
      .replace(/^export default function \(data\)/m, 'function main(data)')
      .replace(/^export /gm, '')
    expect(() => new Function(body)).not.toThrow()
    expect(compiled.source).toContain('"http_req_duration{step:s2}"')
    expect(compiled.source).toContain('"X-Ibrahim-Test-Run": RUN_ID')
    // the step name reaches the program only inside a string literal
    expect(compiled.source).not.toMatch(/^\/\/ injected/m)
  })

  it('wraps a script without editing it', () => {
    const script = 'export default function () {}'
    const compiled = k6Engine.compile({ mode: 'script', definition: definition(), script })
    expect(compiled.files.find((f) => f.name === 'scenario.js')?.content).toBe(script)
    expect(compiled.files.find((f) => f.name === 'entry.js')?.content).toContain('handleSummary')
  })
})

describe('thresholds', () => {
  it('maps a declared threshold to where the engine evaluates it', () => {
    expect(thresholdExpectation({ metric: 'p95', op: '<', value: 500 })).toEqual({
      label: 'p95 < 500ms',
      metric: 'http_req_duration',
      expression: 'p(95)<500',
    })
    expect(thresholdExpectation({ metric: 'error_rate', op: '<', value: 1 })).toMatchObject({
      metric: 'http_req_failed',
      expression: 'rate<0.01',
    })
  })
})

describe('parseSummary', () => {
  const def = definition({
    thresholds: [
      { metric: 'p95', op: '<', value: 500 },
      { metric: 'p99', op: '<', value: 800 },
    ],
  })
  const compiled = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
  const report = JSON.stringify({
    state: { testRunDurationMs: 60_000 },
    metrics: {
      http_reqs: { values: { count: 1200, rate: 20 } },
      http_req_failed: { values: { rate: 0.01, passes: 12, fails: 1188 } },
      http_req_duration: {
        values: { avg: 120, min: 10, med: 100, max: 900, 'p(90)': 300, 'p(95)': 480, 'p(99)': 850 },
        // p99 deliberately absent: the engine gave no verdict for it
        thresholds: { 'p(95)<500': { ok: true } },
      },
      'http_reqs{step:s1}': { values: { count: 1200, rate: 20 }, thresholds: { 'count>=0': { ok: true } } },
      'http_req_duration{step:s1}': { values: { avg: 120, 'p(95)': 480 }, thresholds: { 'max>=0': { ok: true } } },
      vus_max: { values: { value: 10, min: 10, max: 10 } },
      checks: { values: { rate: 0.99, passes: 1188, fails: 12 } },
    },
  })

  it('reads the result into our shape', () => {
    const { summary } = k6Engine.parseSummary(report, compiled)
    expect(summary.requests).toBe(1200)
    expect(summary.failedRate).toBe(0.01)
    expect(summary.latency.p95).toBe(480)
    expect(summary.vusMax).toBe(10)
    expect(summary.steps).toEqual([expect.objectContaining({ name: 'Login', requests: 1200, p95: 480, failedRate: null })])
  })

  it('reports declared thresholds in the reader’s words and never the step probes', () => {
    const { thresholds } = k6Engine.parseSummary(report, compiled)
    expect(thresholds).toEqual([
      { label: 'p95 < 500ms', ok: true },
      // no verdict from the engine is a failure, never a pass
      { label: 'p99 < 800ms', ok: false },
    ])
  })

  it('lists a script’s own thresholds', () => {
    const script = k6Engine.compile({ mode: 'script', definition: def, script: 'export default function () {}' })
    const { thresholds } = k6Engine.parseSummary(report, script)
    expect(thresholds).toContainEqual({ label: 'http_req_duration: p(95)<500', ok: true })
  })
})

describe('engine output', () => {
  it('parses durations the way the engine prints them', () => {
    expect(goDurationSeconds('1m30s')).toBe(90)
    expect(goDurationSeconds('5m0s')).toBe(300)
    expect(goDurationSeconds('250ms')).toBeCloseTo(0.25)
    expect(goDurationSeconds(2e9)).toBe(2)
  })

  it('reads execution requirements', () => {
    expect(k6Engine.parseRequirements('{"maxVUs":100,"totalDuration":"5m10s"}')).toEqual({ maxVus: 100, durationSeconds: 310, browserVus: 0 })
  })

  it('reads a live poll, and answers null for anything else', () => {
    const body = JSON.stringify({
      data: [
        { id: 'vus', attributes: { sample: { value: 42 } } },
        { id: 'http_reqs', attributes: { sample: { count: 1000, rate: 50 } } },
        { id: 'http_req_failed', attributes: { sample: { rate: 0.02 } } },
        { id: 'http_req_duration', attributes: { sample: { avg: 150, 'p(95)': 400 } } },
      ],
    })
    expect(k6Engine.parsePoll(body)).toEqual({ vus: 42, requests: 1000, failedRate: 0.02, avgMs: 150, p95Ms: 400 })
    expect(k6Engine.parsePoll('not json')).toBeNull()
  })

  it('puts every cap on the command line', () => {
    const cmd = k6Engine.runCommand('entry.js', {
      limits: { maxVus: 100, maxDurationSeconds: 300, maxRps: 500, cpus: 2, memoryMb: 1024 },
      blockedCidrs: ['10.0.0.0/8', '169.254.0.0/16'],
    })
    expect(cmd.join(' ')).toContain('--rps 500')
    expect(cmd.join(' ')).toContain('--blacklist-ip 10.0.0.0/8 --blacklist-ip 169.254.0.0/16')
  })

  it('classifies exit codes', () => {
    expect(k6Engine.classifyExit(0)).toBe('completed')
    expect(k6Engine.classifyExit(99)).toBe('threshold_failed')
    expect(k6Engine.classifyExit(107)).toBe('failed')
  })
})

describe('address guard', () => {
  const size = (cidr: string) => 2 ** (32 - Number(cidr.split('/')[1]))

  it('opens exactly the hole it was given', () => {
    const out = subtractCidrs(['10.0.0.0/8'], ['10.1.2.3/32'])
    expect(out).not.toContain('10.1.2.3/32')
    // everything else in the /8 is still closed: the sizes add up to one address short
    expect(out.reduce((sum, cidr) => sum + size(cidr), 0)).toBe(2 ** 24 - 1)
    expect(out).toContain('10.1.2.2/32')
    expect(out).toContain('10.128.0.0/9')
  })

  it('leaves a block alone when the hole is elsewhere', () => {
    expect(subtractCidrs(['192.168.0.0/16'], ['10.0.0.0/8'])).toEqual(['192.168.0.0/16'])
  })

  it('removes a block wholly covered by a hole', () => {
    expect(subtractCidrs(['192.168.1.0/24'], ['192.168.0.0/16'])).toEqual([])
  })

  it('handles blocks at the top of the address space', () => {
    expect(subtractCidrs(['240.0.0.0/4'], [])).toEqual(['240.0.0.0/4'])
  })
})

describe('live window', () => {
  it('differences two cumulative snapshots exactly', () => {
    const a = { vus: 10, requests: 100, failedRate: 0, avgMs: 100, p95Ms: 200 }
    const b = { vus: 20, requests: 300, failedRate: 0.1, avgMs: 200, p95Ms: 400 }
    const point = windowPoint(a, b, 2, 4)
    expect(point.rps).toBe(100)
    // (200·300 − 100·100) / 200 new requests
    expect(point.avgMs).toBe(250)
    // 30 failures, all of them in this window
    expect(point.errorRate).toBeCloseTo(0.15)
    expect(point.p95Ms).toBe(400)
  })

  it('reports no latency for a window with no requests', () => {
    const a = { vus: 10, requests: 100, failedRate: 0, avgMs: 100, p95Ms: 200 }
    expect(windowPoint(a, a, 2, 4)).toMatchObject({ rps: 0, avgMs: null, errorRate: 0 })
  })

  it('thins a long series evenly instead of cutting its end', () => {
    const points: SeriesPoint[] = Array.from({ length: 901 }, (_, t) => ({ t, vus: 1, rps: 1, avgMs: 1, p95Ms: 1, errorRate: 0 }))
    const thinned = thinSeries(points)
    expect(thinned.length).toBe(451)
    expect(thinned.at(-1)?.t).toBe(900)
  })
})

describe('limits', () => {
  const limits = { maxVus: 100, maxDurationSeconds: 300, maxRps: 500, cpus: 2, memoryMb: 1024 }

  it('refuses what a script asks for past the cap', () => {
    expect(limitBreach({ maxVus: 101, durationSeconds: 60 }, limits)).toMatch(/101 virtual users/)
    expect(limitBreach({ maxVus: 10, durationSeconds: 3600 }, limits)).toMatch(/3600s/)
    expect(limitBreach({ maxVus: 10, durationSeconds: 0 }, limits)).toMatch(/no duration/)
    expect(limitBreach({ maxVus: 100, durationSeconds: 310 }, limits)).toBeNull()
  })

  it('reads a profile’s peak and length', () => {
    expect(loadRequirements({ startVus: 5, stages: [{ seconds: 60, target: 50 }, { seconds: 30, target: 0 }] })).toEqual({
      maxVus: 50,
      durationSeconds: 90,
    })
  })
})

describe('definition rules', () => {
  it('refuses a step aimed outside the target', () => {
    const def = definition({ steps: [{ id: 'a', name: 'Elsewhere', method: 'GET', url: 'https://other.example.com/x' }] })
    expect(definitionProblems('builder', def, '')[0]?.message).toMatch(/outside the target/)
  })

  it('refuses a host supplied by a variable', () => {
    const def = definition({ steps: [{ id: 'a', name: 'Var host', method: 'GET', url: '{{host}}/x' }] })
    expect(definitionProblems('builder', def, '')[0]?.message).toMatch(/cannot be a variable/)
  })

  it('accepts a path and a same-origin absolute URL', () => {
    const def = definition({
      steps: [
        { id: 'a', name: 'Path', method: 'GET', url: '/users/{{id}}' },
        { id: 'b', name: 'Absolute', method: 'GET', url: 'https://staging.example.com/health' },
      ],
    })
    expect(definitionProblems('builder', def, '')).toEqual([])
  })

  it('refuses variable names that would reconfigure the engine', () => {
    expect(variableName.safeParse('K6_OUT').success).toBe(false)
    expect(variableName.safeParse('BASE_URL').success).toBe(false)
    expect(variableName.safeParse('API_KEY').success).toBe(true)
  })

  it('refuses a base URL that is a template', () => {
    expect(definitionSchema.safeParse({ target: { baseUrl: 'https://{{host}}' } }).success).toBe(false)
  })
})

// ---- L1: scenarios ------------------------------------------------------------------

interface FakeResponse {
  status: number
  body: string
  headers?: Record<string, string>
  duration?: number
}

interface Sent {
  method: string
  url: string
  body: unknown
  headers: Record<string, string>
}

/**
 * Run a generated program for real, with the engine's modules replaced by
 * stand-ins. This is the proof that matters for L1: steps now depend on each
 * other, and "the source contains the right text" does not show that a token
 * read from one response arrives in the next request.
 */
function execute(
  source: string,
  respond: (req: Sent) => FakeResponse,
  opts: { env?: Record<string, string>; rows?: Array<Record<string, string>>; vu?: number; iteration?: number } = {},
) {
  const sent: Sent[] = []
  const printed: string[] = []
  const checks: Record<string, boolean> = {}
  const reply = (req: Sent) => {
    sent.push(req)
    const res = respond(req)
    return {
      status: res.status,
      body: res.body,
      headers: res.headers ?? {},
      timings: { duration: res.duration ?? 10 },
      json: () => JSON.parse(res.body),
    }
  }
  const http = {
    request: (method: string, url: string, body: unknown, params: { headers: Record<string, string> }) =>
      reply({ method, url, body, headers: params.headers }),
    post: (url: string, body: unknown) => reply({ method: 'POST', url, body, headers: {} }),
  }
  const check = (res: unknown, set: Record<string, (r: unknown) => boolean>) => {
    for (const [name, test] of Object.entries(set)) checks[name] = test(res)
    return true
  }
  const exec = { vu: { idInTest: opts.vu ?? 1 }, scenario: { iterationInTest: opts.iteration ?? 0 } }
  const encoding = { b64encode: (text: string) => Buffer.from(text).toString('base64') }
  class SharedArray {
    constructor(_name: string, load: () => unknown[]) {
      return load() as unknown as SharedArray
    }
  }
  const body = source
    .replace(/^import .*$/gm, '')
    .replace(/^export default function \(data\)/m, 'function main(data)')
    .replace(/^export /gm, '')
  const program = new Function(
    'http',
    'check',
    'sleep',
    'exec',
    'encoding',
    'SharedArray',
    'open',
    'console',
    '__ENV',
    `${body}\nreturn { main, setup: typeof setup === 'function' ? setup : null }`,
  )(http, check, () => {}, exec, encoding, SharedArray, () => JSON.stringify(opts.rows ?? []), { log: (line: string) => printed.push(line) }, {
    BASE_URL: 'https://staging.example.com',
    IBRAHIM_TEST_RUN_ID: 'run-1',
    ...opts.env,
  }) as { main: (data?: unknown) => void; setup: (() => unknown) | null }
  const data = program.setup ? program.setup() : undefined
  program.main(data)
  return { sent, checks, printed, main: program.main, data }
}

const compileBuilder = (over: Record<string, unknown>) =>
  k6Engine.compile({ mode: 'builder', definition: definition(over), script: '' })

describe('L1 paths and generated values', () => {
  it('reads a path into segments, and refuses what is not one', () => {
    expect(parseJsonPath('data.items[0].id')).toEqual(['data', 'items', 0, 'id'])
    expect(parseJsonPath('$.data["a.b"]')).toEqual(['data', 'a.b'])
    expect(parseJsonPath('')).toEqual([])
    expect(parseJsonPath('$')).toEqual([])
    expect(parseJsonPath('a..b')).toBeNull()
    expect(parseJsonPath('a[x]')).toBeNull()
    expect(parseJsonPath('a[0]b')).toBeNull()
    expect(parseJsonPath('a[0')).toBeNull()
  })

  it('compiles a generator to a call with a literal name', () => {
    expect(templateExpr('{{$uuid}}')).toBe('gen("uuid")')
    expect(templateExpr('u-{{$int}}@x')).toBe('"u-" + gen("int") + "@x"')
    expect(templateExpr('{{user.email}}')).toBe('v("user.email")')
  })

  it('names an unknown generator instead of sending an empty string', () => {
    const def = definition({ steps: [{ id: 'a', name: 'A', method: 'GET', url: '/x?id={{$guid}}' }] })
    expect(definitionProblems('builder', def, '').map((p) => p.message).join(' ')).toMatch(/\$guid.*not a generated value/)
  })

  it('generates values that look like what they are named', () => {
    const compiled = compileBuilder({
      steps: [{ id: 'a', name: 'A', method: 'POST', url: '/u', body: { mode: 'json', content: '{"id":"{{$uuid}}","e":"{{$email}}","vu":"{{$vu}}"}' } }],
    })
    const { sent } = execute(compiled.source, () => ({ status: 200, body: '{}' }), { vu: 7 })
    const body = JSON.parse(String(sent[0]!.body)) as { id: string; e: string; vu: string }
    expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(body.e).toMatch(/^user-[0-9a-f]{10}@example\.com$/)
    expect(body.vu).toBe('7')
  })
})

describe('L1 extraction and assertions', () => {
  const steps = [
    {
      id: 'a',
      name: 'Login',
      method: 'POST',
      url: '/login',
      auth: 'none',
      extract: [
        { var: 'token', from: 'body', path: 'data.token' },
        { var: 'trace', from: 'header', path: 'x-trace' },
      ],
      assertions: [{ from: 'body', path: 'data.user.roles[0]', op: 'equals', value: 'admin' }],
    },
    {
      id: 'b',
      name: 'Orders',
      method: 'GET',
      url: '/orders/{{trace}}',
      assertions: [
        { from: 'body', path: 'items', op: 'exists', value: '' },
        { from: 'duration', path: '', op: 'lt', value: '500' },
        { from: 'body', path: '', op: 'contains', value: '{{token}}' },
        { from: 'status', path: '', op: 'not_equals', value: '500' },
      ],
    },
  ]
  const respond = (req: Sent): FakeResponse =>
    req.url.endsWith('/login')
      ? { status: 200, body: '{"data":{"token":"abc123","user":{"roles":["admin"]}}}', headers: { 'X-Trace': 't-9' } }
      : { status: 200, body: '{"items":[],"echo":"abc123"}', duration: 20 }

  it('carries a value from one response into the next request', () => {
    const compiled = compileBuilder({ steps, auth: { type: 'bearer', token: '{{token}}' } })
    const { sent, checks } = execute(compiled.source, respond)
    // the login step opted out of authentication; the next one sends what it extracted
    expect(sent[0]!.headers.Authorization).toBeUndefined()
    expect(sent[1]!.headers.Authorization).toBe('Bearer abc123')
    // a header is matched whatever its case
    expect(sent[1]!.url).toBe('https://staging.example.com/orders/t-9')
    expect(Object.values(checks).every(Boolean)).toBe(true)
    expect(Object.keys(checks)).toEqual([
      'Login: status below 400',
      'Login: found token',
      'Login: found trace',
      'Login: body data.user.roles[0] is admin',
      'Orders: status below 400',
      'Orders: body items exists',
      'Orders: response time is below 500ms',
      'Orders: body contains {{token}}',
      'Orders: status is not 500',
    ])
  })

  it('fails the check, not the program, when the value is not there', () => {
    const compiled = compileBuilder({ steps })
    const { checks, sent } = execute(compiled.source, () => ({ status: 200, body: 'not json at all', duration: 900 }))
    expect(checks['Login: found token']).toBe(false)
    expect(checks['Login: body data.user.roles[0] is admin']).toBe(false)
    expect(checks['Orders: body items exists']).toBe(false)
    expect(checks['Orders: response time is below 500ms']).toBe(false)
    // an unresolved reference is empty, never the template text
    expect(sent[1]!.url).toBe('https://staging.example.com/orders/')
  })

  it('does not carry an extracted value into the next iteration', () => {
    const compiled = compileBuilder({ steps: [steps[1]!, steps[0]!] })
    const { sent, main } = execute(compiled.source, respond)
    main()
    // Orders runs before Login in this order, so on the SECOND pass a leak would show as /orders/t-9
    expect(sent[2]!.url).toBe('https://staging.example.com/orders/')
  })

  it('keeps hostile rule text inside string literals', () => {
    const hostile = '"); throw new Error("escaped"); ("'
    const compiled = compileBuilder({
      steps: [
        {
          id: 'a',
          name: hostile,
          method: 'GET',
          url: '/x',
          extract: [{ var: 'x', from: 'header', path: hostile }],
          assertions: [{ from: 'body', path: `["${"a".repeat(3)}"]`, op: 'equals', value: hostile }],
        },
      ],
    })
    expect(() => execute(compiled.source, () => ({ status: 200, body: '{}' }))).not.toThrow()
  })

  it('refuses rules that cannot mean anything', () => {
    const problems = (step: Record<string, unknown>) =>
      definitionProblems('builder', definition({ steps: [{ id: 'a', name: 'A', method: 'GET', url: '/', ...step }] }), '').map((p) => p.message)
    expect(problems({ extract: [{ var: 'x', from: 'body', path: 'a..b' }] })[0]).toMatch(/not a path/)
    expect(problems({ extract: [{ var: 'x', from: 'header', path: ' ' }] })[0]).toMatch(/which header/)
    expect(problems({ assertions: [{ from: 'status', op: 'lt', value: 'fast' }] })[0]).toMatch(/not a number/)
    expect(problems({ assertions: [{ from: 'duration', op: 'equals', value: '5' }] })[0]).toMatch(/below or above/)
    expect(problems({ assertions: [{ from: 'status', op: 'lt', value: '{{limit}}' }] })).toEqual([])
    // an extracted name is held to the rules a variable is
    expect(definitionSchema.safeParse({ steps: [{ id: 'a', name: 'A', url: '/', extract: [{ var: 'K6_OUT' }] }] }).success).toBe(false)
  })
})

describe('L1 authentication', () => {
  const one = [{ id: 'a', name: 'A', method: 'GET', url: '/me' }]
  const ok = () => ({ status: 200, body: '{}' })

  it('sends basic credentials encoded, from variables', () => {
    const compiled = compileBuilder({ steps: one, auth: { type: 'basic', username: '{{USER}}', password: '{{PASS}}' } })
    const { sent } = execute(compiled.source, ok, { env: { USER: 'ana', PASS: 's3cret' } })
    expect(sent[0]!.headers.Authorization).toBe(`Basic ${Buffer.from('ana:s3cret').toString('base64')}`)
  })

  it('puts an API key where it was asked to go', () => {
    const header = compileBuilder({ steps: one, auth: { type: 'apiKey', key: 'X-Api-Key', value: 'k1', in: 'header' } })
    expect(execute(header.source, ok).sent[0]!.headers['X-Api-Key']).toBe('k1')
    const query = compileBuilder({ steps: one, auth: { type: 'apiKey', key: 'api_key', value: 'k 1', in: 'query' } })
    expect(execute(query.source, ok).sent[0]!.url).toBe('https://staging.example.com/me?api_key=k%201')
  })

  it('lets a step that sets the header itself win', () => {
    const compiled = compileBuilder({
      steps: [{ ...one[0], headers: [{ key: 'authorization', value: 'Bearer mine', enabled: true }] }],
      auth: { type: 'bearer', token: 'theirs' },
    })
    const { sent } = execute(compiled.source, ok)
    expect(sent[0]!.headers).toMatchObject({ authorization: 'Bearer mine' })
    expect(sent[0]!.headers.Authorization).toBeUndefined()
  })

  it('fetches a client-credentials token once, before the load, and reuses it', () => {
    const compiled = compileBuilder({
      steps: one,
      auth: { type: 'oauth2', tokenUrl: 'https://id.example.com/token', clientId: 'app', clientSecret: '{{SECRET}}', scope: 'read' },
    })
    const respond = (req: Sent) =>
      req.url === 'https://id.example.com/token' ? { status: 200, body: '{"access_token":"tok","expires_in":600}' } : ok()
    const { sent, main, data } = execute(compiled.source, respond, { env: { SECRET: 'shh' } })
    expect(sent[0]).toMatchObject({
      url: 'https://id.example.com/token',
      body: { grant_type: 'client_credentials', client_id: 'app', client_secret: 'shh', scope: 'read' },
    })
    expect(sent[1]!.headers.Authorization).toBe('Bearer tok')
    main(data)
    expect(sent.filter((r) => r.url.endsWith('/token')).length).toBe(1)
  })

  it('fetches a fresh token when the shared one is about to expire', () => {
    const compiled = compileBuilder({ steps: one, auth: { type: 'oauth2', tokenUrl: 'https://id.example.com/token', clientId: 'app' } })
    let n = 0
    const respond = (req: Sent) =>
      req.url.endsWith('/token') ? { status: 200, body: JSON.stringify({ access_token: `tok${++n}`, expires_in: 10 }) } : ok()
    const { sent } = execute(compiled.source, respond)
    // 10s of life is inside the 30s margin, so the user fetched its own
    expect(sent.filter((r) => r.url.endsWith('/token')).length).toBe(2)
    expect(sent.at(-1)!.headers.Authorization).toBe('Bearer tok2')
  })

  it('stops before any load when the token request is refused', () => {
    const compiled = compileBuilder({ steps: one, auth: { type: 'oauth2', tokenUrl: 'https://id.example.com/token', clientId: 'app' } })
    expect(() => execute(compiled.source, () => ({ status: 401, body: '{"error":"invalid_client"}' }))).toThrow(/token request failed with status 401/)
  })

  it('treats a given access token as a bearer token and fetches nothing', () => {
    const compiled = compileBuilder({ steps: one, auth: { type: 'oauth2', accessToken: 'given', tokenUrl: 'https://id.example.com/token' } })
    const { sent } = execute(compiled.source, ok)
    expect(sent.length).toBe(1)
    expect(sent[0]!.headers.Authorization).toBe('Bearer given')
  })

  it('refuses a token URL that is missing or a variable', () => {
    const problems = (auth: Record<string, unknown>) => definitionProblems('builder', definition({ auth }), '').map((p) => p.message)
    expect(problems({ type: 'oauth2', clientId: 'app' })[0]).toMatch(/token URL/)
    expect(problems({ type: 'oauth2', tokenUrl: 'https://{{idp}}/token', clientId: 'app' })[0]).toMatch(/cannot be a variable/)
    expect(problems({ type: 'oauth2', tokenUrl: 'https://id.example.com/token', clientId: 'app' })).toEqual([])
    expect(problems({ type: 'bearer', token: ' ' })[0]).toMatch(/bearer token is empty/)
  })
})

describe('L1 test data', () => {
  const data = { uploadRef: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11', filename: 'users.csv', assign: 'per_user', columns: ['email', 'pin'] }
  const step = [{ id: 'a', name: 'A', method: 'POST', url: '/login', body: { mode: 'form', form: [{ key: 'email', value: '{{email}}', enabled: true }, { key: 'pin', value: '{{pin}}', enabled: true }] } }]
  const rows = [
    { email: 'a@x.io', pin: '0042' },
    { email: 'b@x.io', pin: '0007' },
  ]
  const ok = () => ({ status: 200, body: '{}' })

  it('asks the runner for a data file only when the test uses one', () => {
    expect(compileBuilder({ steps: step }).dataFile).toBeNull()
    expect(compileBuilder({ steps: step, data }).dataFile).toBe('data.json')
  })

  it('gives a user one row for the whole test', () => {
    const { source } = compileBuilder({ steps: step, data })
    expect(execute(source, ok, { rows, vu: 2, iteration: 0 }).sent[0]!.body).toEqual({ email: 'b@x.io', pin: '0007' })
    expect(execute(source, ok, { rows, vu: 2, iteration: 5 }).sent[0]!.body).toEqual({ email: 'b@x.io', pin: '0007' })
    // more users than rows wraps rather than sending blanks
    expect(execute(source, ok, { rows, vu: 3 }).sent[0]!.body).toEqual({ email: 'a@x.io', pin: '0042' })
  })

  it('hands rows out across every user when shared', () => {
    const { source } = compileBuilder({ steps: step, data: { ...data, assign: 'shared' } })
    expect(execute(source, ok, { rows, vu: 2, iteration: 0 }).sent[0]!.body).toEqual({ email: 'a@x.io', pin: '0042' })
    expect(execute(source, ok, { rows, vu: 2, iteration: 1 }).sent[0]!.body).toEqual({ email: 'b@x.io', pin: '0007' })
  })

  it('lets a data column win over a variable of the same name', () => {
    const { source } = compileBuilder({ steps: step, data })
    expect(execute(source, ok, { rows, env: { email: 'env@x.io' } }).sent[0]!.body).toMatchObject({ email: 'a@x.io' })
  })

  it('keeps a CSV cell as the text that was typed', () => {
    const parsed = rowsFromCsv('Email,PIN code\na@x.io,0042\n\nb@x.io,0007\n', 100)
    expect(parsed.columns).toEqual(['Email', 'PIN_code'])
    expect(parsed.rows).toEqual([
      { Email: 'a@x.io', PIN_code: '0042' },
      { Email: 'b@x.io', PIN_code: '0007' },
    ])
  })

  it('refuses a file past the ceiling instead of using its first rows', () => {
    expect(() => rowsFromCsv('a\n1\n2\n3\n', 2)).toThrow(/more than 2 rows/)
    expect(() => rowsFromCsv('a\n', 2)).toThrow(/no rows/)
  })
})

describe('L1 check results', () => {
  it('names each check, whichever way the report lists them', () => {
    const compiled = compileBuilder({})
    const metrics = { checks: { values: { passes: 9, fails: 1 } } }
    const asArray = k6Engine.parseSummary(
      JSON.stringify({ metrics, root_group: { checks: [{ name: 'Login: found token', passes: 9, fails: 1 }], groups: [] } }),
      compiled,
    )
    expect(asArray.summary.checks).toEqual({ passes: 9, fails: 1, items: [{ name: 'Login: found token', passes: 9, fails: 1 }] })
    const asObject = k6Engine.parseSummary(
      JSON.stringify({ metrics, root_group: { checks: { x: { name: 'A', passes: 1, fails: 0 } }, groups: { g: { checks: [{ name: 'B', passes: 0, fails: 2 }] } } } }),
      compiled,
    )
    expect(asObject.summary.checks.items).toEqual([
      { name: 'A', passes: 1, fails: 0 },
      { name: 'B', passes: 0, fails: 2 },
    ])
    expect(k6Engine.parseSummary(JSON.stringify({ metrics }), compiled).summary.checks.items).toEqual([])
  })
})

// ---- L2: correlation ----------------------------------------------------------------

describe('L2 live windows', () => {
  it('reads a report line whatever the log formatter wrapped it in', () => {
    const window = parseWindowLine('time="2026-10-05T10:00:00Z" level=info msg="IBRWIN 0:2,49:5|200:6,0:1" source=console')
    expect(window?.statuses).toEqual({ '200': 6, '0': 1 })
    // bucket 49 holds times up to 1.1^49 ms
    expect(window?.latency).toEqual([[1, 2], [Math.round(1.1 ** 49 * 100) / 100, 5]])
    expect(parseWindowLine('level=info msg="checkout took 200:6"')).toBeNull()
    // a bucket outside the table is dropped, and text where digits belong is not a report at all
    expect(parseWindowLine('IBRWIN 999:5|')?.latency).toEqual([])
    expect(parseWindowLine('IBRWIN x:1|')).toBeNull()
  })

  it('has every user report its own window, on a clock, and never as a log line of text', () => {
    const compiled = k6Engine.compile({ mode: 'builder', definition: definition(), script: '' })
    let clock = 1_000_000
    const realNow = Date.now
    Date.now = () => clock
    try {
      const { printed, main } = execute(compiled.source, () => ({ status: 200, body: '{}', duration: 120 }))
      // first pass: under two seconds since the user started, so nothing yet
      expect(printed).toEqual([])
      clock += 2500
      main()
      expect(printed.length).toBe(1)
      const window = parseWindowLine(printed[0]!)!
      expect(window.statuses).toEqual({ '200': 2 })
      const [[upper, count]] = window.latency as [[number, number]]
      expect(count).toBe(2)
      // 120ms lands in a bucket whose bound is at most 10% above it
      expect(upper).toBeGreaterThanOrEqual(120)
      expect(upper).toBeLessThanOrEqual(132)
      // reported, so the user starts over
      clock += 2500
      main()
      expect(parseWindowLine(printed[1]!)!.statuses).toEqual({ '200': 1 })
    } finally {
      Date.now = realNow
    }
  })

  it('merges users into one interval and reads percentiles from it', () => {
    const acc = new WindowAccumulator()
    expect(acc.cut()).toBeNull()
    acc.add({ latency: [[100, 90]], statuses: { '200': 90 } })
    acc.add({ latency: [[100, 4], [900, 6]], statuses: { '200': 4, '503': 5, '0': 1 } })
    const point = acc.cut()!
    expect(point.wP50Ms).toBe(100)
    // 94 of 100 are at 100ms, so the 95th is in the slow bucket
    expect(point.wP95Ms).toBe(900)
    expect(point.wP99Ms).toBe(900)
    expect(point.codes).toEqual({ '2xx': 94, '5xx': 5, none: 1 })
    // an interval is cut clean; the run's totals keep counting
    expect(acc.cut()).toBeNull()
    acc.add({ latency: [], statuses: { '200': 1 } })
    expect(acc.totals).toEqual({ '200': 95, '503': 5, '0': 1 })
  })
})

describe('L2 watch', () => {
  it('defaults to watching nothing, and takes no part in what executes', () => {
    const bare = definition()
    expect(bare.watch).toEqual({ service: '', appId: null, nodeId: null, serviceId: null })
    const watched = definition({ watch: { service: 'checkout', appId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11' } })
    const compile = (def: typeof bare) => k6Engine.compile({ mode: 'builder', definition: def, script: '' }).source
    expect(compile(watched)).toBe(compile(bare))
    expect(definitionSchema.safeParse({ watch: { appId: 'not-an-id' } }).success).toBe(false)
  })
})

// ---- L3: automation -----------------------------------------------------------------

const result = (over: Partial<RunSummary> & { p95?: number } = {}): RunSummary => ({
  durationMs: 60_000,
  requests: 1000,
  rps: 100,
  failedRate: 0,
  latency: { avg: 50, min: 1, med: 40, max: 900, p90: 90, p95: over.p95 ?? 100, p99: 200 },
  vusMax: 10,
  iterations: 100,
  checks: { passes: 1, fails: 0 },
  dataReceivedBytes: 0,
  dataSentBytes: 0,
  steps: [],
  ...over,
})

describe('L3 approved targets', () => {
  it('reads the host a base URL names', () => {
    expect(targetHost('https://API.Example.com:8443/v1')).toBe('api.example.com')
    expect(targetHost('http://[::1]:3000')).toBe('::1')
    expect(targetHost('not a url')).toBeNull()
  })

  it('takes a hostname, an IP or a pasted URL, and nothing wider', () => {
    expect(normalizeApprovedHost(' Staging.Example.com. ')).toBe('staging.example.com')
    expect(normalizeApprovedHost('https://staging.example.com/login')).toBe('staging.example.com')
    expect(normalizeApprovedHost('10.0.0.12')).toBe('10.0.0.12')
    // a wildcard would approve hosts nobody looked at
    expect(normalizeApprovedHost('*.example.com')).toBeNull()
    expect(normalizeApprovedHost('example.com/path')).toBeNull()
    expect(normalizeApprovedHost('')).toBeNull()
  })

  it('matches exactly: a subdomain being approved says nothing about its parent', () => {
    expect(basisFor('api.example.com', ['api.example.com'], [])).toBe('verified_domain')
    expect(basisFor('api.example.com', [], ['API.example.com'])).toBe('approved')
    expect(basisFor('example.com', ['api.example.com'], ['www.example.com'])).toBeNull()
    expect(basisFor('evil-example.com', ['example.com'], [])).toBeNull()
  })
})

describe('L3 regression rules', () => {
  it('reports only what got worse, past both a share and an absolute amount', () => {
    expect(regressions(result({ p95: 100 }), result({ p95: 108 }))).toEqual([])
    expect(regressions(result({ p95: 100 }), result({ p95: 60 }))).toEqual([])
    expect(regressions(result({ p95: 100 }), result({ p95: 150 })).map((r) => r.text)).toEqual(['p95 100ms → 150ms (+50%)'])
    expect(regressions(result(), result({ failedRate: 0.02 })).map((r) => r.measure)).toEqual(['error rate'])
  })

  it('names the step that slowed down', () => {
    const step = (name: string, p95: number) => ({ name, requests: 1, failedRate: 0, avg: p95, min: 1, med: p95, max: p95, p90: p95, p95, p99: p95 })
    const found = regressions(result({ steps: [step('Login', 100), step('Orders', 100)] }), result({ steps: [step('Login', 102), step('Orders', 400)] }))
    expect(found.map((r) => r.measure)).toEqual(['"Orders" p95'])
  })

  it('gives p95 change as a percentage, or nothing when it cannot be said', () => {
    expect(p95ChangePercent(result({ p95: 200 }), result({ p95: 300 }))).toBe(50)
    const blank = result()
    blank.latency.p95 = null
    expect(p95ChangePercent(blank, result())).toBeNull()
  })
})

describe('L3 gate verdict', () => {
  const run = (status: string, over: Record<string, unknown> = {}) => ({ status, error: null, summary: result(), thresholds: [], ...over })

  it('passes only a run that completed', () => {
    expect(gateVerdict(run('completed'), { failOnRegression: false, baseline: null }).ok).toBe(true)
    for (const status of ['failed', 'cancelled', 'timeout']) {
      const verdict = gateVerdict(run(status, { summary: null }), { failOnRegression: false, baseline: null })
      expect(verdict.ok).toBe(false)
      expect(verdict.reason).toMatch(/no result to judge/)
    }
  })

  it('names the threshold that was crossed', () => {
    const verdict = gateVerdict(run('threshold_failed', { thresholds: [{ label: 'p95 < 500ms', ok: false }, { label: 'error rate < 1%', ok: true }] }), {
      failOnRegression: false,
      baseline: null,
    })
    expect(verdict).toMatchObject({ ok: false, reason: 'threshold crossed: p95 < 500ms', failedThresholds: ['p95 < 500ms'] })
  })

  it('fails a regression only when asked to, and refuses to compare against nothing', () => {
    const slow = run('completed', { summary: result({ p95: 300 }) })
    expect(gateVerdict(slow, { failOnRegression: false, baseline: result({ p95: 100 }) }).ok).toBe(true)
    const failed = gateVerdict(slow, { failOnRegression: true, baseline: result({ p95: 100 }) })
    expect(failed.ok).toBe(false)
    expect(failed.reason).toMatch(/slower than the baseline: p95 100ms → 300ms/)
    // asked to compare with no baseline: never a silent pass
    expect(gateVerdict(slow, { failOnRegression: true, baseline: null })).toMatchObject({ ok: false, reason: expect.stringMatching(/no baseline run/) })
  })
})

describe('L3 definitions elsewhere', () => {
  it('is a pipeline step', () => {
    expect(stepSchema.safeParse({ uses: 'load-test', with: { test: 'Checkout load test' } }).success).toBe(true)
    // every attempt would generate the load again
    expect(stepSchema.safeParse({ uses: 'load-test', with: { test: 'x' }, retry: { attempts: 2 } }).success).toBe(false)
  })

  it('is a workflow action that waits and gates by default', () => {
    const action = actionSchema.parse({ type: 'loadtest', testId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11' })
    expect(action).toMatchObject({ wait: true, failOnRegression: false, confirmProduction: false })
    expect(actionSchema.safeParse({ type: 'loadtest', testId: 'checkout' }).success).toBe(false)
  })

  it('is an alert condition, and a latest-run check must name its test', () => {
    const condition = (query: Record<string, unknown>) =>
      conditionSchema.safeParse({ query: { kind: 'loadtest', ...query }, operator: '>', threshold: 0, evaluateEvery: '5m' })
    expect(condition({ check: 'run-failure' }).success).toBe(true)
    expect(condition({ check: 'p95' }).success).toBe(false)
    expect(condition({ check: 'regression', testId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11' }).success).toBe(true)
    // it reads the platform's own rows: no data source is asked for
    const parsed = condition({ check: 'run-failure' })
    expect(parsed.success && parsed.data.sourceId).toBeUndefined()
  })
})

// ---- L4: distributed runs -----------------------------------------------------------

const part = (over: Partial<RunSummary> = {}): RunSummary => ({
  durationMs: 60_000,
  requests: 1000,
  rps: 16.6,
  failedRate: 0,
  latency: { avg: 100, min: 10, med: 90, max: 400, p90: 150, p95: 200, p99: 300 },
  vusMax: 10,
  iterations: 500,
  checks: { passes: 1000, fails: 0, items: [{ name: 'Login: status below 400', passes: 1000, fails: 0 }] },
  dataReceivedBytes: 1000,
  dataSentBytes: 500,
  steps: [{ name: 'Login', requests: 1000, failedRate: 0, avg: 100, min: 10, med: 90, max: 400, p90: 150, p95: 200, p99: 300 }],
  ...over,
})

describe('L4 slices', () => {
  it('cuts the run at the weights, and names every boundary so the slices cannot overlap', () => {
    expect(executionSegment(0, [2, 1])).toEqual(['--execution-segment', '0:2/3', '--execution-segment-sequence', '0,2/3,1'])
    expect(executionSegment(1, [2, 1])).toEqual(['--execution-segment', '2/3:1', '--execution-segment-sequence', '0,2/3,1'])
    // fractions are reduced: 2 of 4 is a half
    expect(executionSegment(1, [2, 1, 1])).toEqual(['--execution-segment', '1/2:3/4', '--execution-segment-sequence', '0,1/2,3/4,1'])
    expect(sharesOf([2, 1, 1])).toEqual([0.5, 0.25, 0.25])
  })

  it('puts the slice on the command line, and leaves a single generator’s command as it was', () => {
    const limits = { maxVus: 500, maxDurationSeconds: 1800, maxRps: 100, cpus: 2, memoryMb: 2048 }
    const alone = k6Engine.runCommand('entry.js', { limits, blockedCidrs: ['10.0.0.0/8'] })
    expect(alone).not.toContain('--execution-segment')
    const sliced = k6Engine.runCommand('entry.js', { limits, blockedCidrs: ['10.0.0.0/8'], shard: { index: 0, weights: [1, 1] } })
    expect(sliced.slice(sliced.indexOf('--execution-segment'), -1)).toEqual(['--execution-segment', '0:1/2', '--execution-segment-sequence', '0,1/2,1'])
    // the program is still the last argument
    expect(sliced.at(-1)).toBe(alone.at(-1))
  })

  it('moves the address list to the environment for a host that cannot take a long command', () => {
    const guard = { limits: { maxVus: 1, maxDurationSeconds: 1, maxRps: 7, cpus: 1, memoryMb: 128 }, blockedCidrs: ['10.0.0.0/8', '::1/128'] }
    const cmd = k6Engine.runCommand('entry.js', guard, { addressGuardInEnv: true })
    expect(cmd).not.toContain('--blacklist-ip')
    // the rate cap stays where a script cannot reach it either way
    expect(cmd[cmd.indexOf('--rps') + 1]).toBe('7')
    expect(k6Engine.guardEnv(guard)).toEqual({ K6_BLACKLIST_IPS: '10.0.0.0/8,::1/128' })
    // and a test's own variable can never take that name
    expect(variableName.safeParse('K6_BLACKLIST_IPS').success).toBe(false)
  })

  it('refuses a profile too small to cut', () => {
    expect(splitProblem(10, [1, 1])).toBeNull()
    expect(splitProblem(1, [1])).toBeNull()
    expect(splitProblem(2, [1, 1, 1])).toMatch(/cannot be spread across 3/)
    // three users at 9:1 leaves the small share with a third of a user
    expect(splitProblem(3, [9, 1])).toMatch(/smallest share/)
  })

  it('holds a slice to its part of a requests/s threshold, in the reader’s own words', () => {
    const def = definition({ thresholds: [{ metric: 'rps', op: '>', value: 90 }, { metric: 'p95', op: '<', value: 500 }] })
    const whole = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
    const third = k6Engine.compile({ mode: 'builder', definition: def, script: '', share: 1 / 3 })
    expect(whole.expectations[0]).toMatchObject({ label: 'requests/s > 90', expression: 'rate>90' })
    expect(third.expectations[0]).toMatchObject({ label: 'requests/s > 90', expression: 'rate>30' })
    // a latency threshold is the same question whoever is asked
    expect(third.expectations[1]).toEqual(whole.expectations[1])
    // and nothing else about the program moved: the slice is taken at run time
    expect(third.source.replace('rate>30', 'rate>90')).toBe(whole.source)
  })
})

describe('L4 merged results', () => {
  it('adds what adds, weights what is a ratio, and never averages a percentile', () => {
    const merged = mergeSummaries(
      [
        part({ requests: 3000, rps: 50, failedRate: 0.01, latency: { avg: 100, min: 5, med: 90, max: 400, p90: 150, p95: 200, p99: 300 }, vusMax: 30 }),
        part({ requests: 1000, rps: 16, failedRate: 0.05, latency: { avg: 300, min: 20, med: 250, max: 900, p90: 500, p95: 700, p99: 850 }, vusMax: 10 }),
      ],
      null,
    )
    expect(merged.requests).toBe(4000)
    expect(merged.rps).toBe(66)
    expect(merged.vusMax).toBe(40)
    // (3000 × 1% + 1000 × 5%) / 4000
    expect(merged.failedRate).toBeCloseTo(0.02)
    // (3000 × 100 + 1000 × 300) / 4000
    expect(merged.latency.avg).toBeCloseTo(150)
    expect(merged.latency.min).toBe(5)
    expect(merged.latency.max).toBe(900)
    // no histogram: the largest reported, which the true figure cannot exceed — not 450, the mean of the two
    expect(merged.latency.p95).toBe(700)
    expect(merged.merged).toEqual({ generators: 2, percentiles: 'upper_bound' })
    expect(merged.checks).toEqual({ passes: 2000, fails: 0, items: [{ name: 'Login: status below 400', passes: 2000, fails: 0 }] })
  })

  it('reads percentiles from the users’ own histograms when there are any', () => {
    // 900 fast requests and 100 slow ones across both generators: the p95 is in the slow bucket
    const overall = new Map([[110, 900], [880, 100]])
    const merged = mergeSummaries([part(), part({ latency: { avg: 100, min: 10, med: 90, max: 850, p90: 150, p95: 200, p99: 300 } })], {
      overall,
      steps: [new Map([[110, 10]])],
    })
    expect(histogramQuantile(overall, 0.95)).toBe(880)
    // the bucket's bound overshoots the slowest request there was, and the exact max is known
    expect(merged.latency.p95).toBe(850)
    expect(merged.latency.med).toBe(110)
    expect(merged.merged?.percentiles).toBe('histogram')
    expect(merged.steps[0]).toMatchObject({ name: 'Login', requests: 2000, p95: 110 })
    // an empty histogram is not a histogram
    expect(mergeSummaries([part(), part()], { overall: new Map(), steps: [null] }).merged?.percentiles).toBe('upper_bound')
  })

  it('sums the live counters, so the interval arithmetic for one generator charts them all', () => {
    const a = { vus: 10, requests: 300, failedRate: 0.1, avgMs: 100, p95Ms: 200 }
    const b = { vus: 5, requests: 100, failedRate: 0, avgMs: 300, p95Ms: 600 }
    const merged = mergeSnapshots([a, b])!
    expect(merged).toMatchObject({ vus: 15, requests: 400, p95Ms: 600 })
    expect(merged.failedRate).toBeCloseTo(0.075)
    expect(merged.avgMs).toBeCloseTo(150)
    // one generator is itself, untouched
    expect(mergeSnapshots([a])).toBe(a)
    expect(mergeSnapshots([null, null])).toBeNull()
    const point = windowPoint(null, merged, 2, 2)
    expect(point.rps).toBe(200)
  })

  it('passes a threshold only when every generator held it', () => {
    const merged = mergeThresholds([
      [{ label: 'p95 < 500ms', ok: true }, { label: 'error rate < 1%', ok: true }],
      [{ label: 'p95 < 500ms', ok: false }, { label: 'error rate < 1%', ok: true }],
    ])
    expect(merged).toEqual([{ label: 'p95 < 500ms', ok: false }, { label: 'error rate < 1%', ok: true }])
    // a generator that gave no verdict for one has not held it
    expect(mergeThresholds([[{ label: 'a', ok: true }], []])).toEqual([{ label: 'a', ok: false }])
  })

  it('keeps a histogram per step for the whole run', () => {
    const compiled = k6Engine.compile({
      mode: 'builder',
      definition: definition({ steps: [{ id: 'a', name: 'Login', method: 'POST', url: '/login' }, { id: 'b', name: 'Cart', method: 'GET', url: '/cart' }] }),
      script: '',
    })
    let clock = 1_000_000
    const realNow = Date.now
    Date.now = () => clock
    try {
      const { printed, main } = execute(compiled.source, () => ({ status: 200, body: '{}', duration: 120 }))
      clock += 2500
      main()
      const window = parseWindowLine(printed[0]!)!
      expect(Object.keys(window.steps ?? {})).toEqual(['s1', 's2'])
      const acc = new WindowAccumulator()
      acc.add(window)
      acc.cut()
      // the user reports after the first step of its second pass: three requests so far.
      // Cutting an interval does not empty what the run's percentiles are read from.
      expect([...acc.overall.values()].reduce((sum, n) => sum + n, 0)).toBe(3)
      expect([...acc.steps.get('s1')!.values()]).toEqual([2])
      expect([...acc.steps.get('s2')!.values()]).toEqual([1])
    } finally {
      Date.now = realNow
    }
    // a line from a program compiled before L4 has no third part, and still reads
    expect(parseWindowLine('IBRWIN 0:2|200:2')?.steps).toBeUndefined()
  })
})

describe('L4 script host list', () => {
  it('blocks everything but the addresses it was given', () => {
    const cidrs = allowOnlyCidrs(['93.184.216.34'])
    expect(cidrs).toContain('::/0')
    expect(cidrs).not.toContain('93.184.216.34/32')
    // the complement of one address is 32 blocks, one per bit
    expect(cidrs.length).toBe(33)
    expect(cidrs).toContain('0.0.0.0/2')
    expect(cidrs).toContain('93.184.216.35/32')
    // nothing given, nothing reachable
    expect(allowOnlyCidrs([])).toEqual(['0.0.0.0/0', '::/0'])
  })

  it('reads the hosts a test declares, and asks a script for at least one', () => {
    const def = definition({ target: { baseUrl: 'https://API.example.com:8443/v1', extraHosts: ['cdn.example.com', 'api.example.com'] } })
    expect(declaredHosts(def)).toEqual(['api.example.com', 'cdn.example.com'])
    const bare = definition({ target: { baseUrl: '' } })
    expect(definitionProblems('script', bare, 'export default function () {}').map((p) => p.path)).toContain('target.baseUrl')
    expect(definitionProblems('script', definition({ target: { baseUrl: '', extraHosts: ['api.example.com'] } }), 'export default function () {}')).toEqual([])
    // a host is a name: no scheme, port, path, wildcard or reference
    for (const bad of ['https://a.com', 'a.com:443', 'a.com/x', '*.a.com', '{{HOST}}']) {
      expect(definitionSchema.safeParse({ target: { baseUrl: '', extraHosts: [bad] } }).success).toBe(false)
    }
  })
})

describe('L4 kubernetes generator', () => {
  const spec = {
    runId: '0192f0a1-aaaa-7bbb-8ccc-0123456789ab',
    workspaceId: 'w',
    index: 1,
    image: 'grafana/k6:1.0.0',
    env: { TOKEN: 'secret-value' },
    dir: '/tmp/ibrahim-loadtest',
    files: [],
    limits: { maxVus: 500, maxDurationSeconds: 600, maxRps: 100, cpus: 2, memoryMb: 1024 },
    pins: [{ host: 'api.example.com', ips: ['93.184.216.34', '93.184.216.35'] }],
    shmMb: 0,
    deadlineSeconds: 960,
  }

  it('is confined, holds no cluster credential, and ends by itself', () => {
    const job = generatorJob('ibr-lt-x', 'loadtest', spec)
    const pod = job.spec!.template.spec!
    const container = pod.containers[0]!
    expect(job.spec!.backoffLimit).toBe(0)
    expect(job.spec!.activeDeadlineSeconds).toBe(960)
    expect(job.spec!.ttlSecondsAfterFinished).toBeGreaterThan(0)
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(pod.enableServiceLinks).toBe(false)
    // cancel is a hard stop
    expect(pod.terminationGracePeriodSeconds).toBe(0)
    expect(container.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } })
    expect(container.resources?.limits).toEqual({ cpu: '2', memory: '1024Mi' })
    // variables and secrets arrive from a Secret, never in the pod spec
    expect(container.env).toBeUndefined()
    expect(JSON.stringify(job)).not.toContain('secret-value')
    expect(container.envFrom).toEqual([{ secretRef: { name: 'ibr-lt-x' } }])
    expect(pod.hostAliases).toEqual([
      { ip: '93.184.216.34', hostnames: ['api.example.com'] },
      { ip: '93.184.216.35', hostnames: ['api.example.com'] },
    ])
  })

  it('reads an exit code from the status an exec closes with', () => {
    expect(exitCodeOf({ status: 'Success' })).toBe(0)
    expect(exitCodeOf({ status: 'Failure', details: { causes: [{ reason: 'ExitCode', message: '99' }] } })).toBe(99)
    // no code is not a pass
    expect(exitCodeOf({ status: 'Failure' })).toBe(-1)
  })
})

describe('L4 schemas', () => {
  it('takes a list of generators with weights on a run', () => {
    const body = runTestSchema.parse({ generators: [{ runnerId: null }, { runnerId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11', weight: 3 }] })
    expect(body.generators).toEqual([{ runnerId: null, weight: 1 }, { runnerId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11', weight: 3 }])
    expect(runTestSchema.safeParse({ generators: [{ runnerId: null, weight: 0 }] }).success).toBe(false)
  })

  it('takes a cluster and a namespace for a kubernetes runner', () => {
    const k8s = createRunnerSchema.parse({ name: 'cluster', kind: 'k8s', clusterId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11', namespace: 'loadtest' })
    expect(k8s.host).toBeUndefined()
    expect(createRunnerSchema.safeParse({ name: 'x', kind: 'k8s', clusterId: '8b1f6c1e-6f0a-4f0e-9d59-0d9a3c6c2f11', namespace: 'Not_A_Namespace' }).success).toBe(false)
  })
})

// ---- L5: browser journeys -----------------------------------------------------------

const journeyDef = (steps: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) =>
  definition({ browser: { vus: 2, steps: steps.map((step, i) => ({ id: `b${i}`, name: `Step ${i + 1}`, ...step })) }, ...over })

/** Run a generated journey against a stand-in page that records what it was asked to do. */
async function runJourney(source: string, page: Record<string, unknown>) {
  const checks: Record<string, boolean> = {}
  const timings: Array<{ ms: number; tags: Record<string, string> }> = []
  const errors: string[] = []
  class Trend {
    add(ms: number, tags: Record<string, string>) {
      timings.push({ ms, tags })
    }
  }
  const check = (value: unknown, set: Record<string, (v: unknown) => boolean>) => {
    for (const [name, test] of Object.entries(set)) checks[name] = test(value)
    return true
  }
  const body = source
    .replace(/^import .*$/gm, '')
    .replace(/^export default function \(data\)/m, 'function main(data)')
    .replace(/^export /gm, '')
  const program = new Function('http', 'check', 'sleep', 'exec', 'browser', 'Trend', 'console', '__ENV', `${body}\nreturn { journey }`)(
    {},
    check,
    () => {},
    { vu: { idInTest: 1 }, scenario: { iterationInTest: 0 } },
    { newPage: async () => page },
    Trend,
    { log: () => {}, error: (line: string) => errors.push(line) },
    { BASE_URL: 'https://staging.example.com', EMAIL: 'a@example.com' },
  ) as { journey: () => Promise<void> }
  await program.journey()
  return { checks, timings, errors }
}

describe('L5 browser journey', () => {
  it('drives the page in order, with typed text only ever as a string', async () => {
    const hostile = `"); process.exit(1); ("`
    const def = journeyDef([
      { action: 'goto', value: '/login' },
      { action: 'fill', selector: '#email', value: '{{EMAIL}}' },
      { action: 'fill', selector: hostile, value: hostile },
      { action: 'press', selector: '#email', value: 'Enter' },
      { action: 'assert_text', selector: 'h1', value: 'Welcome' },
      { action: 'assert_url', value: '/home' },
    ])
    const compiled = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
    expect(compiled.browser).toBe(true)
    expect(compiled.journey.map((j) => j.key)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5', 'b6'])
    const calls: string[] = []
    let closed = false
    const locator = (selector: string) => ({
      fill: async (value: string) => void calls.push(`fill ${selector} = ${value}`),
      press: async (key: string) => void calls.push(`press ${selector} ${key}`),
      waitFor: async () => {},
      textContent: async () => 'Welcome back',
    })
    const result = await runJourney(compiled.source, {
      goto: async (url: string) => {
        calls.push(`goto ${url}`)
        return { status: () => 200 }
      },
      locator,
      url: () => 'https://staging.example.com/home',
      close: async () => {
        closed = true
      },
    })
    expect(calls).toEqual([
      'goto https://staging.example.com/login',
      'fill #email = a@example.com',
      // the selector and the text arrived exactly as typed: they were data, not code
      `fill ${hostile} = ${hostile}`,
      'press #email Enter',
    ])
    expect(Object.values(result.checks)).toEqual([true, true, true, true, true, true])
    expect(Object.keys(result.checks)[0]).toBe('Journey: Step 1')
    // every step timed, under its own tag
    expect(result.timings.map((t) => t.tags.bstep)).toEqual(['b1', 'b2', 'b3', 'b4', 'b5', 'b6'])
    expect(closed).toBe(true)
  })

  it('ends the pass at the step that failed, names it, and still closes the page', async () => {
    const def = journeyDef([
      { action: 'goto', value: '/' },
      { action: 'click', selector: '#missing', name: 'Open cart' },
      { action: 'assert_url', value: '/cart' },
    ])
    const compiled = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
    let closed = false
    const result = await runJourney(compiled.source, {
      goto: async () => ({ status: () => 200 }),
      locator: () => ({
        click: async () => {
          throw new Error('element not found')
        },
      }),
      url: () => 'https://staging.example.com/',
      close: async () => {
        closed = true
      },
    })
    expect(result.checks).toEqual({ 'Journey: Step 1': true, 'Journey: Open cart': false })
    expect(result.errors[0]).toContain('Open cart: element not found')
    expect(closed).toBe(true)
    // a page that answers 500 is a failed step, not a pass that happened to load
    const failed = await runJourney(compiled.source, { goto: async () => ({ status: () => 500 }), locator: () => ({}), url: () => '', close: async () => {} })
    expect(failed.checks).toEqual({ 'Journey: Step 1': false })
  })

  it('runs the browsers beside the load, for as long as the profile lasts', () => {
    const def = journeyDef([{ action: 'goto', value: '/' }], { load: { startVus: 5, stages: [{ seconds: 30, target: 20 }, { seconds: 60, target: 20 }] } })
    const options = JSON.parse(/export const options = (\{[\s\S]*?\n\})\n/.exec(k6Engine.compile({ mode: 'builder', definition: def, script: '' }).source)![1]!)
    expect(options.scenarios.main.executor).toBe('ramping-vus')
    expect(options.scenarios.journey).toMatchObject({ executor: 'constant-vus', exec: 'journey', vus: 2, duration: '90s', options: { browser: { type: 'chromium' } } })
    expect(builderRequirements(def)).toEqual({ maxVus: 22, durationSeconds: 90, browserVus: 2 })
    // with no requests there is no load scenario: the browsers run alone
    const alone = journeyDef([{ action: 'goto', value: '/' }], { steps: [] })
    expect(definitionProblems('builder', alone, '')).toEqual([])
    expect(builderRequirements(alone)).toEqual({ maxVus: 2, durationSeconds: 60, browserVus: 2 })
    const aloneOptions = k6Engine.compile({ mode: 'builder', definition: alone, script: '' }).source
    expect(aloneOptions).not.toContain('"ramping-vus"')
    // and a test without a journey compiles without a browser in it
    expect(k6Engine.compile({ mode: 'builder', definition: definition(), script: '' }).source).not.toContain('k6/browser')
  })

  it('holds a journey to the same rules as a request', () => {
    const problems = (steps: Array<Record<string, unknown>>) => definitionProblems('builder', journeyDef(steps), '').map((p) => p.message)
    expect(problems([{ action: 'click', selector: '#a' }])[0]).toMatch(/starts by opening a page/)
    expect(problems([{ action: 'goto', value: 'https://elsewhere.example.org/' }])[0]).toMatch(/outside the target/)
    expect(problems([{ action: 'goto', value: '{{HOST}}/x' }])[0]).toMatch(/must start with a path/)
    expect(problems([{ action: 'goto', value: '/' }, { action: 'fill', value: 'x' }])[0]).toMatch(/which element/)
    expect(problems([{ action: 'goto', value: '/' }, { action: 'wait', value: 'soon' }])[0]).toMatch(/number of seconds/)
    expect(problems([{ action: 'goto', value: '/' }, { action: 'assert_text', selector: 'h1' }])[0]).toMatch(/text to look for/)
    // a web-vital rule without a browser has nothing to be measured by
    expect(definitionProblems('builder', definition({ thresholds: [{ metric: 'lcp', op: '<', value: 2500 }] }), '')[0]?.message).toMatch(/needs a browser journey/)
  })

  it('judges a vital at its 75th percentile', () => {
    expect(thresholdExpectation({ metric: 'lcp', op: '<', value: 2500 })).toEqual({ label: 'LCP (p75) < 2500ms', metric: 'browser_web_vital_lcp', expression: 'p(75)<2500' })
    expect(thresholdExpectation({ metric: 'cls', op: '<', value: 0.1 })).toEqual({ label: 'CLS (p75) < 0.1', metric: 'browser_web_vital_cls', expression: 'p(75)<0.1' })
  })

  it('reads vitals and step timings into our shape, and reports declared thresholds for a journey-only test', () => {
    const def = journeyDef([{ action: 'goto', value: '/', name: 'Open home' }], { steps: [], thresholds: [{ metric: 'lcp', op: '<', value: 2500 }] })
    const compiled = k6Engine.compile({ mode: 'builder', definition: def, script: '' })
    const report = {
      metrics: {
        browser_web_vital_lcp: { values: { avg: 900, med: 800, 'p(75)': 1200, 'p(95)': 2000, max: 2600 }, thresholds: { 'p(75)<2500': { ok: true } } },
        browser_web_vital_cls: { values: { avg: 0.02, med: 0.01, 'p(75)': 0.03, 'p(95)': 0.2, max: 0.3 } },
        browser_http_req_failed: { values: { rate: 0.1, passes: 4, fails: 36 } },
        'journey_step_duration{bstep:b1}': { values: { avg: 700, min: 500, med: 650, max: 1500, 'p(90)': 1100, 'p(95)': 1300, 'p(99)': 1500 }, thresholds: { 'max>=0': { ok: true } } },
      },
    }
    const { summary, thresholds } = k6Engine.parseSummary(JSON.stringify(report), compiled)
    expect(summary.browser?.vitals.lcp).toEqual({ p75: 1200, avg: 900, med: 800, p95: 2000, max: 2600 })
    expect(summary.browser?.vitals.cls?.p75).toBe(0.03)
    // never reported is null, not zero
    expect(summary.browser?.vitals.inp).toBeNull()
    expect(summary.browser).toMatchObject({ requests: 40, failedRate: 0.1 })
    expect(summary.browser?.steps).toEqual([{ name: 'Open home', avg: 700, min: 500, med: 650, max: 1500, p90: 1100, p95: 1300, p99: 1500 }])
    // in the reader's words, and never the step probe
    expect(thresholds).toEqual([{ label: 'LCP (p75) < 2500ms', ok: true }])
    // a run without a browser has no browser section at all
    expect(k6Engine.parseSummary('{"metrics":{}}', k6Engine.compile({ mode: 'builder', definition: definition(), script: '' })).summary.browser).toBeUndefined()
  })
})

describe('L5 limits and guard', () => {
  it('counts the browsers of any program from the engine’s own account of it', () => {
    expect(
      browserVusOf({
        load: { executor: 'ramping-vus', stages: [{ target: 200 }] },
        ui: { executor: 'constant-vus', vus: 3, options: { browser: { type: 'chromium' } } },
        ramp: { executor: 'ramping-vus', startVUs: 1, stages: [{ target: 4 }, { target: 2 }], options: { browser: { type: 'chromium' } } },
        once: { executor: 'shared-iterations', options: { browser: { type: 'chromium' } } },
      }),
    ).toBe(8)
    expect(browserVusOf(undefined)).toBe(0)
    expect(k6Engine.parseRequirements('{"maxVUs":5,"totalDuration":"1m0s","scenarios":{"ui":{"vus":5,"options":{"browser":{"type":"chromium"}}}}}').browserVus).toBe(5)
  })

  it('caps browsers apart from users, and refuses before anything is sent', () => {
    const limits = { maxVus: 500, maxDurationSeconds: 1800, maxRps: 2000, cpus: 2, memoryMb: 2048, maxBrowserVus: 10 }
    expect(limitBreach({ maxVus: 20, durationSeconds: 60, browserVus: 10 }, limits)).toBeNull()
    expect(limitBreach({ maxVus: 20, durationSeconds: 60, browserVus: 11 }, limits)).toMatch(/11 browsers.*limit.*10/)
    // a run recorded before L5 carries no browser allowance, and so gets none
    expect(limitBreach({ maxVus: 1, durationSeconds: 60, browserVus: 1 }, { ...limits, maxBrowserVus: undefined })).toMatch(/Nothing was sent/)
  })

  it('knows a script drives a browser from its import, and asks it for its hosts', () => {
    const script = `import { browser } from 'k6/browser'\nexport default async function () {}`
    expect(usesBrowser('script', definition(), script)).toBe(true)
    expect(usesBrowser('script', definition(), `import http from 'k6/http'`)).toBe(false)
    expect(k6Engine.compile({ mode: 'script', definition: definition(), script }).browser).toBe(true)
    expect(k6Engine.image(true)).not.toBe(k6Engine.image())
    expect(definitionProblems('script', definition({ target: { baseUrl: '' } }), script).map((p) => p.path)).toContain('target.baseUrl')
  })

  it('proves the guard with the run’s own address list, and passes only on a refusal', () => {
    const guard = { limits: { maxVus: 1, maxDurationSeconds: 1, maxRps: 1, cpus: 1, memoryMb: 128 }, blockedCidrs: ['169.254.0.0/16', '10.0.0.0/8'] }
    const cmd = k6Engine.guardProbeCommand(guard)
    expect(cmd.filter((arg) => arg === '--blacklist-ip').length).toBe(2)
    expect(cmd.at(-1)).toMatch(/guard-probe\.js$/)
    expect(k6Engine.guardProbeCommand(guard, { addressGuardInEnv: true })).not.toContain('--blacklist-ip')
    const probe = k6Engine.guardProbe()
    // it asks for the one range no allow-list can open
    expect(probe.content).toContain('http://169.254.169.254/')
    expect(k6Engine.parseGuardProbe('level=info msg="IBRGUARD blocked" source=console')).toBe('blocked')
    expect(k6Engine.parseGuardProbe('IBRGUARD open')).toBe('open')
    expect(k6Engine.parseGuardProbe('IBRGUARD unknown')).toBe('unknown')
    expect(k6Engine.parseGuardProbe('some other line')).toBeNull()
  })

  it('gives a browser room in shared memory on either kind of host', () => {
    const spec = {
      runId: '0192f0a1-aaaa-7bbb-8ccc-0123456789ab',
      workspaceId: 'w',
      index: 0,
      image: 'grafana/k6:1.0.0-with-browser',
      env: {},
      dir: '/tmp/ibrahim-loadtest',
      files: [],
      limits: { maxVus: 10, maxDurationSeconds: 600, maxRps: 100, cpus: 2, memoryMb: 4096 },
      pins: [],
      deadlineSeconds: 960,
    }
    const pod = generatorJob('ibr-lt-x', 'loadtest', { ...spec, shmMb: 1024 }).spec!.template.spec!
    expect(pod.volumes).toEqual([{ name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: '1024Mi' } }])
    expect(pod.containers[0]!.volumeMounts).toEqual([{ name: 'shm', mountPath: '/dev/shm' }])
    expect(generatorJob('ibr-lt-x', 'loadtest', { ...spec, shmMb: 0 }).spec!.template.spec!.volumes).toBeUndefined()
  })
})
