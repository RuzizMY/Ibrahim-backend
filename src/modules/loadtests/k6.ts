import { config } from '../../config.js'
import type {
  BrowserSummary,
  CheckSummary,
  CompileInput,
  EngineWindow,
  CompiledTest,
  EngineSnapshot,
  ExecutionRequirements,
  ExitClass,
  GuardArgs,
  GuardProbeVerdict,
  LatencyStats,
  PerformanceEngine,
  RunSummary,
  StepSummary,
  ThresholdExpectation,
  ThresholdResult,
  VitalStats,
} from './engine.js'
import {
  TEMPLATE_REF,
  isVitalMetric,
  parseJsonPath,
  type AssertOp,
  type BrowserStep,
  type StepAssertion,
  type TestAuth,
  type TestDefinition,
  type TestStep,
  type TestThreshold,
  usesBrowser,
} from './schemas.js'

/**
 * K6_TESTING §17 — the k6 engine (L0, with L1's scenarios).
 *
 * The one rule of the code generator: **user text never becomes JavaScript**.
 * Every string a reader typed — a URL, a header, a body, a step name — reaches
 * the program through `JSON.stringify`, as a string literal. `{{name}}` becomes a
 * call to `v("name")`, with the name itself a literal. There is no path by which
 * a step's URL can close a quote and start a statement.
 */

const WORK_DIR = '/tmp/ibrahim-loadtest'
const SUMMARY_PATH = '/tmp/ibrahim-summary.json'
const TREND_STATS = ['avg', 'min', 'med', 'max', 'p(75)', 'p(90)', 'p(95)', 'p(99)']
const PROBE_FILE = 'guard-probe.js'
const PROBE_MARK = 'IBRGUARD'
/** the cloud metadata address: never opened by any allow-list, so a browser that reaches for it must be refused */
const PROBE_ADDRESS = 'http://169.254.169.254/'
const VITAL_LABEL: Record<string, string> = { lcp: 'LCP', fcp: 'FCP', ttfb: 'TTFB', inp: 'INP', cls: 'CLS' }
const JOURNEY_METRIC = 'journey_step_duration'
/** k6's own exit code for "the test ran and a threshold was crossed" */
const EXIT_THRESHOLDS_FAILED = 99

const lit = (value: string): string => JSON.stringify(value)

/**
 * `"/users/{{id}}"` → `"/users/" + v("id")`, `{{$uuid}}` → `gen("uuid")`.
 * Always a string expression, and the name is itself a literal.
 */
export function templateExpr(text: string): string {
  const parts: string[] = []
  const re = new RegExp(TEMPLATE_REF.source, 'g')
  let last = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) parts.push(lit(text.slice(last, m.index)))
    const name = m[1]!
    parts.push(name.startsWith('$') ? `gen(${lit(name.slice(1))})` : `v(${lit(name)})`)
    last = re.lastIndex
  }
  if (last < text.length) parts.push(lit(text.slice(last)))
  if (parts.length === 0) return '""'
  return parts.join(' + ')
}

const LATENCY_STAT: Record<string, string> = {
  p50: 'med',
  p90: 'p(90)',
  p95: 'p(95)',
  p99: 'p(99)',
  avg: 'avg',
  max: 'max',
}

const LATENCY_LABEL: Record<string, string> = { p50: 'p50', p90: 'p90', p95: 'p95', p99: 'p99', avg: 'average', max: 'max' }

/** One declared threshold → where k6 evaluates it, and how the reader wrote it. */
export function thresholdExpectation(t: TestThreshold, share = 1): ThresholdExpectation {
  if (t.metric === 'error_rate') {
    return {
      label: `error rate ${t.op} ${t.value}%`,
      metric: 'http_req_failed',
      expression: `rate${t.op}${t.value / 100}`,
    }
  }
  if (t.metric === 'checks_rate') {
    return { label: `checks passing ${t.op} ${t.value}%`, metric: 'checks', expression: `rate${t.op}${t.value / 100}` }
  }
  if (isVitalMetric(t.metric)) {
    // a vital is judged at its 75th percentile; CLS is a score, the rest are milliseconds
    return {
      label: `${VITAL_LABEL[t.metric]} (p75) ${t.op} ${t.value}${t.metric === 'cls' ? '' : 'ms'}`,
      metric: `browser_web_vital_${t.metric}`,
      expression: `p(75)${t.op}${t.value}`,
    }
  }
  if (t.metric === 'rps') {
    // The one threshold on a quantity that adds across generators. A generator
    // carrying a third of the run is held to a third of the figure — if every
    // one holds its part, the total holds the whole. The label keeps the
    // reader's number: it is the same threshold, asked of a slice.
    const part = Math.round(t.value * share * 1000) / 1000
    return { label: `requests/s ${t.op} ${t.value}`, metric: 'http_reqs', expression: `rate${t.op}${part}` }
  }
  return {
    label: `${LATENCY_LABEL[t.metric]} ${t.op} ${t.value}ms`,
    metric: 'http_req_duration',
    expression: `${LATENCY_STAT[t.metric]}${t.op}${t.value}`,
  }
}

const stepKey = (index: number): string => `s${index + 1}`
const journeyKey = (index: number): string => `b${index + 1}`

/**
 * Sub-metrics per step. k6 only reports a tagged slice of a metric at the end of
 * a test when a threshold names it, so each step gets three thresholds that can
 * never fail. They are how "slowest endpoint" exists without streaming every
 * sample out of the container; `parseSummary` never reports them as thresholds.
 */
const STEP_PROBES: Array<[string, string]> = [
  ['http_req_duration', 'max>=0'],
  ['http_reqs', 'count>=0'],
  ['http_req_failed', 'rate>=0'],
]

function buildOptions(def: TestDefinition, expectations: ThresholdExpectation[]): Record<string, unknown> {
  const thresholds: Record<string, string[]> = {}
  for (const e of expectations) {
    const list = (thresholds[e.metric] ??= [])
    if (!list.includes(e.expression)) list.push(e.expression)
  }
  def.steps.forEach((_, i) => {
    for (const [metric, expression] of STEP_PROBES) thresholds[`${metric}{step:${stepKey(i)}}`] = [expression]
  })
  // the same trick for a journey: a never-failing threshold per step is what puts its timing in the report
  def.browser.steps.forEach((_, i) => {
    thresholds[`${JOURNEY_METRIC}{bstep:${journeyKey(i)}}`] = ['max>=0']
  })
  const scenarios: Record<string, unknown> = {}
  if (def.steps.length > 0) {
    scenarios.main = {
      executor: 'ramping-vus',
      startVUs: def.load.startVus,
      stages: def.load.stages.map((s) => ({ duration: `${s.seconds}s`, target: s.target })),
      gracefulRampDown: '10s',
      gracefulStop: '10s',
    }
  }
  if (def.browser.steps.length > 0) {
    // a few real browsers for as long as the profile lasts — beside the load, not instead of it
    scenarios.journey = {
      executor: 'constant-vus',
      exec: 'journey',
      vus: def.browser.vus,
      duration: `${def.load.stages.reduce((sum, s) => sum + s.seconds, 0)}s`,
      gracefulStop: '30s',
      options: { browser: { type: 'chromium' } },
    }
  }
  return {
    scenarios,
    thresholds,
    summaryTrendStats: TREND_STATS,
  }
}

const DATA_FILE = 'data.json'

/**
 * L2 — the live window. Each virtual user keeps a small histogram of its own
 * response times and a count per status code, and prints them as ONE line every
 * couple of seconds; the worker merges the lines of every user into a window.
 *
 * It travels as a log line because that channel already exists: no socket from
 * the container back to the platform (which the address guard would have to be
 * opened for), no token, no file that grows with every request. The line is
 * digits, colons, commas and a bar — nothing a log formatter escapes.
 *
 * Buckets are logarithmic, 10% wide: bucket i holds times up to 1.1^i ms, so a
 * percentile read from them is high by at most 10%.
 */
const WINDOW_MARK = 'IBRWIN'
const WINDOW_BASE = 1.1
const WINDOW_MAX_BUCKET = 199
const WINDOW_FLUSH_MS = 2000
const WINDOW_LINE = new RegExp(`${WINDOW_MARK} ([0-9:,]*)\\|([0-9:,]*)(?:\\|([a-z0-9=:,;]*))?`)

function pairsOf(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const part of text.split(',')) {
    const [k, c] = part.split(':')
    const key = Number(k)
    const count = Number(c)
    if (part && Number.isInteger(key) && Number.isInteger(count) && count > 0) out.push([key, count])
  }
  return out
}

const bucketsOf = (text: string): Array<[number, number]> =>
  pairsOf(text)
    .filter(([bucket]) => bucket >= 0 && bucket <= WINDOW_MAX_BUCKET)
    .map(([bucket, count]) => [Math.round(WINDOW_BASE ** bucket * 100) / 100, count])

export function parseWindowLine(line: string): EngineWindow | null {
  const m = WINDOW_LINE.exec(line)
  if (!m) return null
  const window: EngineWindow = {
    latency: bucketsOf(m[1]!),
    statuses: Object.fromEntries(pairsOf(m[2]!).map(([status, count]) => [String(status), count])),
  }
  // the third part is per step: `s1=0:2,49:5;s2=51:1`. Absent on a line printed
  // by a program compiled before L4.
  if (m[3]) {
    const steps: Record<string, Array<[number, number]>> = {}
    for (const part of m[3].split(';')) {
      const eq = part.indexOf('=')
      const key = part.slice(0, eq)
      if (eq > 0 && /^s\d+$/.test(key)) steps[key] = bucketsOf(part.slice(eq + 1))
    }
    window.steps = steps
  }
  return window
}

const OP_WORDS: Record<AssertOp, string> = {
  equals: 'is',
  not_equals: 'is not',
  contains: 'contains',
  not_contains: 'does not contain',
  exists: 'exists',
  not_exists: 'is absent',
  lt: 'is below',
  gt: 'is above',
}

/** Where a rule reads from, as the second and third arguments of the runtime's `pick`. */
function pickArgs(from: string, path: string): string {
  if (from === 'body') return `"body", ${JSON.stringify(parseJsonPath(path) ?? [])}`
  if (from === 'header') return `"header", ${lit(path.trim())}`
  return `${lit(from)}, null`
}

function assertionLabel(stepName: string, rule: StepAssertion): string {
  const subject =
    rule.from === 'status'
      ? 'status'
      : rule.from === 'duration'
        ? 'response time'
        : rule.from === 'header'
          ? `header ${rule.path.trim()}`
          : rule.path.trim()
            ? `body ${rule.path.trim()}`
            : 'body'
  const valued = rule.op !== 'exists' && rule.op !== 'not_exists'
  return `${stepName}: ${subject} ${OP_WORDS[rule.op]}${valued ? ` ${rule.value}${rule.from === 'duration' ? 'ms' : ''}` : ''}`
}

interface AuthPlan {
  /** helper source placed before the scenario; empty when nothing is needed */
  prelude: string
  /** `[name expression, value expression]` added to a step's headers */
  header: [string, string] | null
  /** the same, for the query string */
  query: [string, string] | null
  /** the static header name, lowercased — a step that sets it itself wins */
  headerName: string | null
  needsEncoding: boolean
  needsSetup: boolean
}

const NO_AUTH: AuthPlan = { prelude: '', header: null, query: null, headerName: null, needsEncoding: false, needsSetup: false }

/**
 * Authentication as expressions evaluated PER REQUEST, not once: a bearer token
 * written `{{token}}` is whatever the login step extracted for this user.
 */
function authPlan(auth: TestAuth): AuthPlan {
  const bearer = (token: string): AuthPlan => ({
    ...NO_AUTH,
    header: ['"Authorization"', `"Bearer " + ${templateExpr(token)}`],
    headerName: 'authorization',
  })
  if (auth.type === 'bearer') return bearer(auth.token)
  if (auth.type === 'basic') {
    return {
      ...NO_AUTH,
      header: ['"Authorization"', `"Basic " + encoding.b64encode(${templateExpr(auth.username)} + ":" + ${templateExpr(auth.password)})`],
      headerName: 'authorization',
      needsEncoding: true,
    }
  }
  if (auth.type === 'apiKey') {
    const entry: [string, string] = [templateExpr(auth.key), templateExpr(auth.value)]
    return auth.in === 'query'
      ? { ...NO_AUTH, query: entry }
      : { ...NO_AUTH, header: entry, headerName: auth.key.trim().toLowerCase() }
  }
  if (auth.type === 'oauth2') {
    if (auth.accessToken.trim()) return bearer(auth.accessToken)
    // Client credentials. One token is fetched in setup() and shared; a user
    // fetches its own only once that one is about to expire, so a 500-user test
    // does not open with 500 calls to somebody's identity provider. The
    // credentials go in the form body — the placement every major provider
    // accepts.
    const form = [
      `grant_type: "client_credentials"`,
      `client_id: ${templateExpr(auth.clientId)}`,
      `client_secret: ${templateExpr(auth.clientSecret)}`,
      ...(auth.scope.trim() ? [`scope: ${templateExpr(auth.scope)}`] : []),
    ]
    const prelude = `function fetchToken() {
  const r = http.post(${lit(auth.tokenUrl)}, { ${form.join(', ')} }, { tags: { step: "auth" } })
  let doc = null
  try { doc = r.json() } catch (e) { doc = null }
  if (r.status !== 200 || !doc || !doc.access_token) throw new Error("the token request failed with status " + r.status)
  const life = Number(doc.expires_in) > 0 ? Number(doc.expires_in) : 3600
  return { token: String(doc.access_token), until: Date.now() + life * 1000 }
}
let ownToken = null
const bearerToken = (data) => {
  const current = ownToken || data.auth
  if (current.until - Date.now() > 30000) return current.token
  ownToken = fetchToken()
  return ownToken.token
}

export function setup() {
  return { auth: fetchToken() }
}
`
    return { ...NO_AUTH, prelude, header: ['"Authorization"', `"Bearer " + bearerToken(data)`], headerName: 'authorization', needsSetup: true }
  }
  return NO_AUTH
}

function stepSource(step: TestStep, index: number, auth: AuthPlan): string {
  const key = stepKey(index)
  const enabled = <T extends { enabled: boolean; key: string }>(rows: T[]): T[] =>
    rows.filter((r) => r.enabled && r.key.trim() !== '')

  const own = enabled(step.headers)
  const headers: string[] = []
  const query = enabled(step.query).map((q) => `[${templateExpr(q.key)}, ${templateExpr(q.value)}]`)
  if (step.auth === 'inherit') {
    // listed first, so a header the step sets under another spelling still wins
    if (auth.header && !own.some((h) => h.key.trim().toLowerCase() === auth.headerName)) {
      headers.push(`[${auth.header[0]}]: ${auth.header[1]}`)
    }
    if (auth.query) query.push(`[${auth.query[0]}, ${auth.query[1]}]`)
  }
  headers.push(...own.map((h) => `[${templateExpr(h.key)}]: ${templateExpr(h.value)}`))
  const hasContentType = own.some((h) => h.key.trim().toLowerCase() === 'content-type')

  let body = 'null'
  if (step.body.mode === 'json' || step.body.mode === 'raw') {
    body = templateExpr(step.body.content)
    if (step.body.mode === 'json' && !hasContentType) headers.push(`"Content-Type": "application/json"`)
  } else if (step.body.mode === 'form') {
    // an object body is sent urlencoded by the engine, which also sets the content type
    body = `{ ${enabled(step.body.form)
      .map((f) => `[${templateExpr(f.key)}]: ${templateExpr(f.value)}`)
      .join(', ')} }`
  }
  // the correlation handle L2 reads back out of traces — sent from day one so
  // every run already carries it
  headers.push(`"X-Ibrahim-Test-Run": RUN_ID`)

  const target = `url(${templateExpr(step.url.trim())})${query.length ? ` + qs([${query.join(', ')}])` : ''}`
  const checks: Array<[string, string]> = [
    step.expectStatus === null
      ? [`${step.name}: status below 400`, '(r) => r.status > 0 && r.status < 400']
      : [`${step.name}: status is ${step.expectStatus}`, `(r) => r.status === ${step.expectStatus}`],
  ]

  const lines = [
    `  // step ${index + 1}`,
    `  res = http.request(${lit(step.method)}, ${target}, ${body}, { headers: { ${headers.join(', ')} }, tags: { step: ${lit(key)} } })`,
    `  seen(res, ${lit(key)})`,
  ]
  // Extraction runs BEFORE the checks, so an assertion on this step can compare
  // against a value it just read. A value that was not there is a failed check,
  // not a silent empty string three steps later.
  for (const rule of step.extract) {
    lines.push(`  vars[${lit(rule.var)}] = text(pick(res, ${pickArgs(rule.from, rule.path)}))`)
    checks.push([`${step.name}: found ${rule.var}`, `() => vars[${lit(rule.var)}] !== ""`])
  }
  for (const rule of step.assertions) {
    checks.push([
      assertionLabel(step.name, rule),
      `(r) => holds(pick(r, ${pickArgs(rule.from, rule.path)}), ${lit(rule.op)}, ${templateExpr(rule.value)})`,
    ])
  }
  lines.push(`  check(res, { ${checks.map(([label, test]) => `[${lit(label)}]: ${test}`).join(', ')} }, { step: ${lit(key)} })`)
  if (step.thinkSeconds > 0) lines.push(`  sleep(${step.thinkSeconds})`)
  // after the pause, so a user that mostly waits still reports on time
  lines.push(`  report()`)
  return lines.join('\n')
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
const fraction = (n: number, d: number): string => {
  if (n === 0) return '0'
  if (n === d) return '1'
  const g = gcd(n, d)
  return `${n / g}/${d / g}`
}

/**
 * L4 — one generator's slice of the run, in the engine's own terms. The
 * sequence names every boundary, which is what makes the generators agree on
 * who gets which virtual user: with it, the slices add up to exactly the
 * profile, and user and iteration numbers are unique across all of them.
 */
export function executionSegment(index: number, weights: number[]): string[] {
  const total = weights.reduce((sum, w) => sum + w, 0)
  const edges = [0]
  for (const w of weights) edges.push(edges.at(-1)! + w)
  return [
    '--execution-segment',
    `${fraction(edges[index]!, total)}:${fraction(edges[index + 1]!, total)}`,
    '--execution-segment-sequence',
    edges.map((e) => fraction(e, total)).join(','),
  ]
}

/**
 * L5 — the journey's half of the runtime. Every step runs inside `act`, which
 * times it, turns "it threw" into a failed check with the step's own name, and
 * says why on the log. A step that fails ends that pass: the page it expected
 * is not there, and the steps after it would only fail for the same reason.
 */
const JOURNEY_RUNTIME = `const journeyStep = new Trend(${lit(JOURNEY_METRIC)}, true)
const act = async (key, label, fn) => {
  const began = Date.now()
  let passed = true
  try {
    passed = (await fn()) !== false
  } catch (e) {
    passed = false
    console.error(label + ': ' + String(e && e.message ? e.message : e).slice(0, 300))
  }
  journeyStep.add(Date.now() - began, { bstep: key })
  check(passed, { [label]: (ok) => ok === true })
  return passed
}`

function journeyAction(step: BrowserStep): string {
  const selector = templateExpr(step.selector.trim())
  const value = templateExpr(step.value)
  switch (step.action) {
    case 'goto':
      return `const r = await page.goto(url(${templateExpr(step.value.trim())}), { waitUntil: "load" }); return !r || r.status() < 400`
    case 'click':
      return `await page.locator(${selector}).click()`
    case 'fill':
      return `await page.locator(${selector}).fill(${value})`
    case 'select':
      return `await page.locator(${selector}).selectOption(${value})`
    case 'press':
      return `await page.locator(${selector}).press(${templateExpr(step.value.trim())})`
    case 'wait_for':
      return `await page.locator(${selector}).waitFor()`
    case 'assert_text':
      return `await page.locator(${selector}).waitFor(); return text(await page.locator(${selector}).textContent()).indexOf(${value}) !== -1`
    case 'assert_url':
      return `return String(page.url()).indexOf(${value}) !== -1`
    case 'wait':
      return `await page.waitForTimeout(${Math.round(Number(step.value) * 1000) || 0})`
  }
}

function journeySource(def: TestDefinition, rowExpr: string): string {
  const lines = def.browser.steps.map(
    (step, i) =>
      `    // ${step.action}\n    if (!(await act(${lit(journeyKey(i))}, ${lit(`Journey: ${step.name}`)}, async () => { ${journeyAction(step)} }))) return`,
  )
  return `export async function journey() {
  vars = {}
  row = ${rowExpr}
  const page = await browser.newPage()
  try {
${lines.join('\n')}
  } finally {
    await page.close()
  }
}
`
}

/**
 * The program that proves the guard on the host about to run. It asks the
 * browser for an address nothing may reach and prints what happened: refused
 * by the engine, reached for, or something it cannot name. Only the first lets
 * a run go ahead.
 */
const GUARD_PROBE = `import { browser } from 'k6/browser'

export const options = {
  scenarios: {
    probe: { executor: 'shared-iterations', vus: 1, iterations: 1, maxDuration: '60s', options: { browser: { type: 'chromium' } } },
  },
}

export default async function () {
  const page = await browser.newPage()
  let verdict = 'open'
  try {
    await page.goto(${lit(PROBE_ADDRESS)}, { timeout: 8000 })
  } catch (e) {
    verdict = /BLOCKED_BY_CLIENT/i.test(String(e && e.message ? e.message : e)) ? 'blocked' : 'unknown'
  } finally {
    await page.close()
  }
  console.log(${lit(`${PROBE_MARK} `)} + verdict)
}
`
const PROBE_LINE = new RegExp(`${PROBE_MARK} (blocked|open|unknown)`)

const SUMMARY_HOOK = `export function handleSummary(data) {
  return { ${lit(SUMMARY_PATH)}: JSON.stringify(data) }
}`

/**
 * The fixed half of every generated program. Nothing in it is typed by a reader.
 *
 * `vars` and `row` are module-level, which in this engine means PER VIRTUAL
 * USER: each one has its own runtime. Both are reset at the top of an iteration,
 * so a value extracted in one pass never leaks into the next.
 *
 * `v` resolves a name in the order a reader would expect to override it:
 * extracted from a response, then the data row, then a variable or secret.
 */
const RUNTIME = `const BASE = String(__ENV.BASE_URL || '').replace(/\\/+$/, '')
const RUN_ID = String(__ENV.IBRAHIM_TEST_RUN_ID || '')
let vars = {}
let row = {}
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const text = (x) => (x === undefined || x === null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x))
const v = (name) => (has(vars, name) ? vars[name] : has(row, name) ? text(row[name]) : __ENV[name] === undefined ? '' : String(__ENV[name]))
const rnd = (n) => Math.floor(Math.random() * n)
const hex = (n) => { let s = ''; for (let i = 0; i < n; i++) s += rnd(16).toString(16); return s }
const alpha = (n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(97 + rnd(26)); return s }
const gen = (name) => {
  switch (name) {
    case 'uuid': return hex(8) + '-' + hex(4) + '-4' + hex(3) + '-' + (8 + rnd(4)).toString(16) + hex(3) + '-' + hex(12)
    case 'email': return 'user-' + hex(10) + '@example.com'
    case 'int': return String(rnd(1000000))
    case 'alpha': return alpha(8)
    case 'timestamp': return String(Math.floor(Date.now() / 1000))
    case 'isoTimestamp': return new Date().toISOString()
    case 'vu': return String(exec.vu.idInTest)
    case 'iteration': return String(exec.scenario.iterationInTest)
    default: return ''
  }
}
const url = (path) => (/^https?:\\/\\//i.test(path) ? path : BASE + (path.startsWith('/') ? path : '/' + path))
const qs = (pairs) => (pairs.length ? '?' + pairs.map(([k, val]) => encodeURIComponent(k) + '=' + encodeURIComponent(val)).join('&') : '')
const pick = (r, from, path) => {
  if (from === 'status') return r.status
  if (from === 'duration') return r.timings.duration
  if (from === 'header') {
    const want = path.toLowerCase()
    for (const name in r.headers) if (name.toLowerCase() === want) return r.headers[name]
    return undefined
  }
  if (path.length === 0) return r.body
  let node
  try { node = r.json() } catch (e) { return undefined }
  for (const part of path) {
    if (node === null || node === undefined) return undefined
    node = node[part]
  }
  return node
}
let win = { b: {}, s: {}, k: {}, at: Date.now() }
const seen = (r, key) => {
  const ms = r.timings.duration
  const i = ms <= 1 ? 0 : Math.min(${WINDOW_MAX_BUCKET}, Math.ceil(Math.log(ms) / ${Math.log(WINDOW_BASE)}))
  win.b[i] = (win.b[i] || 0) + 1
  win.s[r.status] = (win.s[r.status] || 0) + 1
  const own = win.k[key] || (win.k[key] = {})
  own[i] = (own[i] || 0) + 1
}
const report = () => {
  const now = Date.now()
  if (now - win.at < ${WINDOW_FLUSH_MS}) return
  const enc = (o) => Object.keys(o).map((k) => k + ':' + o[k]).join(',')
  console.log(${lit(`${WINDOW_MARK} `)} + enc(win.b) + '|' + enc(win.s) + '|' + Object.keys(win.k).map((k) => k + '=' + enc(win.k[k])).join(';'))
  win = { b: {}, s: {}, k: {}, at: now }
}
const holds = (actual, op, expected) => {
  const present = actual !== undefined && actual !== null
  switch (op) {
    case 'exists': return present
    case 'not_exists': return !present
    case 'equals': return text(actual) === expected
    case 'not_equals': return text(actual) !== expected
    case 'contains': return text(actual).indexOf(expected) !== -1
    case 'not_contains': return text(actual).indexOf(expected) === -1
    case 'lt': return present && Number(actual) < Number(expected)
    case 'gt': return present && Number(actual) > Number(expected)
    default: return false
  }
}`

function builderSource(def: TestDefinition, expectations: ThresholdExpectation[]): string {
  const auth = authPlan(def.auth)
  const journey = def.browser.steps.length > 0
  const imports = [
    `import http from 'k6/http'`,
    `import { check, sleep } from 'k6'`,
    `import exec from 'k6/execution'`,
    ...(auth.needsEncoding ? [`import encoding from 'k6/encoding'`] : []),
    ...(def.data ? [`import { SharedArray } from 'k6/data'`] : []),
    ...(journey ? [`import { browser } from 'k6/browser'`, `import { Trend } from 'k6/metrics'`] : []),
  ]
  // per_user: a user keeps one row for the whole test. shared: rows are handed
  // out in order across every user, so two never hold the same one at once
  // until the file runs out and wraps.
  const rowIndex = def.data?.assign === 'shared' ? 'exec.scenario.iterationInTest' : 'exec.vu.idInTest - 1'
  const data = def.data
    ? `const ROWS = new SharedArray('rows', () => JSON.parse(open(${lit(`./${DATA_FILE}`)})))\n\n`
    : ''
  const rowExpr = def.data ? `ROWS.length ? ROWS[(${rowIndex}) % ROWS.length] : {}` : '{}'
  return `${imports.join('\n')}

export const options = ${JSON.stringify(buildOptions(def, expectations), null, 2)}

${RUNTIME}

${data}${auth.prelude ? `${auth.prelude}\n` : ''}export default function (data) {
  let res
  vars = {}
  row = ${rowExpr}
${def.steps.map((step, i) => stepSource(step, i, auth)).join('\n\n')}
}
${journey ? `\n${JOURNEY_RUNTIME}\n\n${journeySource(def, rowExpr)}` : ''}
${SUMMARY_HOOK}
`
}

/**
 * Script mode keeps the reader's file untouched and wraps it: an explicit export
 * wins over `export *`, so our summary hook replaces theirs without editing a
 * line they wrote. The report is how a run gets a result at all.
 */
const SCRIPT_ENTRY = `export * from './scenario.js'
export { default } from './scenario.js'

${SUMMARY_HOOK}
`

// ---- reading what k6 wrote --------------------------------------------------------

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function latency(values: Record<string, unknown> | undefined): LatencyStats {
  const v = values ?? {}
  return {
    avg: num(v.avg),
    min: num(v.min),
    med: num(v.med),
    max: num(v.max),
    p90: num(v['p(90)']),
    p95: num(v['p(95)']),
    p99: num(v['p(99)']),
  }
}

/** Go duration text (`1m30s`, `250ms`) → seconds. k6 prints durations this way. */
export function goDurationSeconds(value: unknown): number {
  if (typeof value === 'number') return value / 1e9 // nanoseconds, the other form it uses
  if (typeof value !== 'string') return 0
  const unit: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, µs: 1e-6, ns: 1e-9 }
  let total = 0
  const re = /(\d+(?:\.\d+)?)(h|ms|us|µs|ns|m|s)/g
  for (let m = re.exec(value); m; m = re.exec(value)) total += Number(m[1]) * unit[m[2]!]!
  return total
}

const MAX_CHECK_ITEMS = 300

/**
 * Every check by name, groups flattened. The report lists them as an array in
 * some engine versions and as a name-keyed object in others; both are read.
 */
function checkItems(group: unknown, out: CheckSummary[] = []): CheckSummary[] {
  if (!group || typeof group !== 'object') return out
  const g = group as { checks?: unknown; groups?: unknown }
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [])
  for (const c of list(g.checks)) {
    const item = c as { name?: unknown; passes?: unknown; fails?: unknown }
    if (typeof item?.name !== 'string' || out.length >= MAX_CHECK_ITEMS) continue
    out.push({ name: item.name.slice(0, 300), passes: num(item.passes) ?? 0, fails: num(item.fails) ?? 0 })
  }
  for (const child of list(g.groups)) checkItems(child, out)
  return out
}

type MetricDoc = { values?: Record<string, unknown>; thresholds?: Record<string, { ok?: boolean }> }

/**
 * How many users of a program are browsers: every scenario that asks for one,
 * at the most users it ever holds. Read from the engine's own account of the
 * options, so it is true of a script as well as of a generated program.
 */
export function browserVusOf(scenarios: unknown): number {
  if (!scenarios || typeof scenarios !== 'object') return 0
  let total = 0
  for (const scenario of Object.values(scenarios as Record<string, Record<string, unknown>>)) {
    const options = scenario?.options as { browser?: unknown } | undefined
    if (!options?.browser) continue
    const stages = Array.isArray(scenario.stages) ? (scenario.stages as Array<{ target?: unknown }>).map((s) => num(s?.target) ?? 0) : []
    total += Math.max(
      num(scenario.vus) ?? 0,
      num(scenario.maxVUs) ?? 0,
      num(scenario.preAllocatedVUs) ?? 0,
      num(scenario.startVUs) ?? 0,
      ...stages,
      // an executor that names no count runs one user
      1,
    )
  }
  return total
}

function vital(doc: MetricDoc | undefined): VitalStats | null {
  const v = doc?.values
  if (!v) return null
  return { p75: num(v['p(75)']), avg: num(v.avg), med: num(v.med), p95: num(v['p(95)']), max: num(v.max) }
}

function browserSummary(metrics: Record<string, MetricDoc>, compiled: CompiledTest): BrowserSummary {
  const failed = metrics.browser_http_req_failed?.values ?? {}
  return {
    vitals: {
      lcp: vital(metrics.browser_web_vital_lcp),
      fcp: vital(metrics.browser_web_vital_fcp),
      ttfb: vital(metrics.browser_web_vital_ttfb),
      inp: vital(metrics.browser_web_vital_inp),
      cls: vital(metrics.browser_web_vital_cls),
    },
    requests: (num(failed.passes) ?? 0) + (num(failed.fails) ?? 0),
    failedRate: num(failed.rate),
    steps: compiled.journey.map(({ key, name }) => ({ name, ...latency(metrics[`${JOURNEY_METRIC}{bstep:${key}}`]?.values) })),
  }
}

export const k6Engine: PerformanceEngine = {
  id: 'k6',
  image: (browser = false) => (browser ? config.LOADTEST_K6_BROWSER_IMAGE : config.LOADTEST_K6_IMAGE),
  workDir: WORK_DIR,
  summaryPath: SUMMARY_PATH,

  compile(input: CompileInput): CompiledTest {
    if (input.mode === 'script') {
      return {
        mode: 'script',
        browser: usesBrowser('script', input.definition, input.script),
        journey: [],
        files: [
          { name: 'scenario.js', content: input.script },
          { name: 'entry.js', content: SCRIPT_ENTRY },
        ],
        entry: 'entry.js',
        source: input.script,
        expectations: [],
        steps: [],
        dataFile: null,
      }
    }
    const expectations = input.definition.thresholds.map((t) => thresholdExpectation(t, input.share ?? 1))
    const source = builderSource(input.definition, expectations)
    return {
      mode: 'builder',
      browser: input.definition.browser.steps.length > 0,
      journey: input.definition.browser.steps.map((step, i) => ({ key: journeyKey(i), name: step.name })),
      files: [{ name: 'entry.js', content: source }],
      entry: 'entry.js',
      source,
      expectations,
      steps: input.definition.steps.map((step, i) => ({ key: stepKey(i), name: step.name })),
      dataFile: input.definition.data ? DATA_FILE : null,
    }
  },

  inspectCommand: (entry) => ['k6', 'inspect', '--execution-requirements', '--include-system-env-vars', `${WORK_DIR}/${entry}`],

  parseRequirements(stdout: string): ExecutionRequirements {
    const start = stdout.indexOf('{')
    if (start === -1) throw new Error('the engine reported no execution requirements')
    const doc = JSON.parse(stdout.slice(start)) as Record<string, unknown>
    return {
      maxVus: num(doc.maxVUs) ?? 0,
      durationSeconds: Math.ceil(goDurationSeconds(doc.totalDuration)),
      browserVus: browserVusOf(doc.scenarios),
    }
  },

  /**
   * Every cap here is a CLI flag on purpose: k6 resolves options as
   * script < environment < command line, so nothing a script exports and no
   * variable a test defines can lift one.
   */
  runCommand(entry: string, guard: GuardArgs, opts: { addressGuardInEnv?: boolean } = {}): string[] {
    return [
      'k6',
      'run',
      '--quiet',
      '--no-color',
      '--no-usage-report',
      '--include-system-env-vars',
      '--address',
      '127.0.0.1:6565',
      '--rps',
      String(guard.limits.maxRps),
      '--summary-trend-stats',
      TREND_STATS.join(','),
      ...(opts.addressGuardInEnv ? [] : guard.blockedCidrs.flatMap((cidr) => ['--blacklist-ip', cidr])),
      ...(guard.shard ? executionSegment(guard.shard.index, guard.shard.weights) : []),
      `${WORK_DIR}/${entry}`,
    ]
  },

  // The engine reads its own options from the environment, and the environment
  // outranks anything a script exports. A test's variables cannot use these
  // names (`K6_*` is reserved), so nothing a reader typed can replace them.
  guardEnv: (guard: GuardArgs) => ({ K6_BLACKLIST_IPS: guard.blockedCidrs.join(',') }),

  // busybox wget ships in the engine image; the REST API listens on loopback only
  pollCommand: () => ['wget', '-q', '-T', '2', '-O', '-', 'http://127.0.0.1:6565/v1/metrics'],

  parsePoll(stdout: string): EngineSnapshot | null {
    let doc: { data?: Array<{ id?: string; attributes?: { sample?: Record<string, unknown> } }> }
    try {
      doc = JSON.parse(stdout)
    } catch {
      return null
    }
    if (!Array.isArray(doc.data)) return null
    const sample = (id: string): Record<string, unknown> => doc.data!.find((m) => m.id === id)?.attributes?.sample ?? {}
    return {
      vus: num(sample('vus').value) ?? 0,
      requests: num(sample('http_reqs').count) ?? 0,
      failedRate: num(sample('http_req_failed').rate) ?? 0,
      avgMs: num(sample('http_req_duration').avg) ?? 0,
      p95Ms: num(sample('http_req_duration')['p(95)']),
    }
  },

  parseWindow: parseWindowLine,

  parseSummary(text: string, compiled: CompiledTest): { summary: RunSummary; thresholds: ThresholdResult[] } {
    const doc = JSON.parse(text) as {
      metrics?: Record<string, MetricDoc>
      state?: { testRunDurationMs?: number }
      root_group?: unknown
    }
    const metrics = doc.metrics ?? {}
    const values = (name: string): Record<string, unknown> => metrics[name]?.values ?? {}

    const steps: StepSummary[] = compiled.steps.map(({ key, name }) => ({
      name,
      requests: num(values(`http_reqs{step:${key}}`).count) ?? 0,
      failedRate: num(values(`http_req_failed{step:${key}}`).rate),
      ...latency(metrics[`http_req_duration{step:${key}}`]?.values),
    }))

    const summary: RunSummary = {
      durationMs: num(doc.state?.testRunDurationMs) ?? 0,
      requests: num(values('http_reqs').count) ?? 0,
      rps: num(values('http_reqs').rate) ?? 0,
      failedRate: num(values('http_req_failed').rate) ?? 0,
      latency: latency(metrics.http_req_duration?.values),
      vusMax: num(values('vus_max').max) ?? num(values('vus_max').value) ?? 0,
      iterations: num(values('iterations').count) ?? 0,
      checks: {
        passes: num(values('checks').passes) ?? 0,
        fails: num(values('checks').fails) ?? 0,
        items: checkItems(doc.root_group),
      },
      dataReceivedBytes: num(values('data_received').count) ?? 0,
      dataSentBytes: num(values('data_sent').count) ?? 0,
      steps,
    }

    if (compiled.browser) summary.browser = browserSummary(metrics, compiled)

    let thresholds: ThresholdResult[]
    if (compiled.mode === 'builder') {
      // builder: report what the reader declared, in their words and their order.
      // A threshold the engine did not evaluate is a failure — "no verdict" must
      // never read as a pass.
      thresholds = compiled.expectations.map((e) => ({
        label: e.label,
        ok: metrics[e.metric]?.thresholds?.[e.expression]?.ok === true,
      }))
    } else {
      // script: whatever the script declared, named the way the script named it
      thresholds = []
      for (const [metric, body] of Object.entries(metrics)) {
        for (const [expression, result] of Object.entries(body.thresholds ?? {})) {
          thresholds.push({ label: `${metric}: ${expression}`, ok: result?.ok === true })
        }
      }
    }
    return { summary, thresholds }
  },

  classifyExit(code: number): ExitClass {
    if (code === 0) return 'completed'
    if (code === EXIT_THRESHOLDS_FAILED) return 'threshold_failed'
    return 'failed'
  },

  guardProbe: () => ({ name: PROBE_FILE, content: GUARD_PROBE }),

  // the same address list, by the same route, as the run that follows
  guardProbeCommand(guard: GuardArgs, opts: { addressGuardInEnv?: boolean } = {}): string[] {
    return [
      'k6',
      'run',
      '--quiet',
      '--no-color',
      '--no-usage-report',
      ...(opts.addressGuardInEnv ? [] : guard.blockedCidrs.flatMap((cidr) => ['--blacklist-ip', cidr])),
      `${WORK_DIR}/${PROBE_FILE}`,
    ]
  },

  parseGuardProbe(line: string): GuardProbeVerdict | null {
    const m = PROBE_LINE.exec(line)
    return m ? (m[1] as GuardProbeVerdict) : null
  },
}

export function engineFor(id: string): PerformanceEngine {
  if (id === 'k6') return k6Engine
  throw new Error(`unknown performance engine "${id}"`)
}
