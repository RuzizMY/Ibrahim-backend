import { z } from 'zod'
import { config } from '../../config.js'

/**
 * K6_TESTING L0 + L1 — the engine-independent test definition.
 *
 * Nothing in this file knows what will execute it. `loadtests/k6.ts` compiles a
 * definition into a k6 program; another engine would compile the same document.
 *
 * L1 made steps depend on each other (a value read out of one response is used
 * by the next), and every addition is DECLARATIVE for that reason: an extraction
 * is `{ var, from, path }`, an assertion is `{ from, path, op, value }`. There is
 * no field anywhere in this document that holds code.
 */

export const TEST_MODES = ['builder', 'script'] as const
export type TestMode = (typeof TEST_MODES)[number]

export const ENVIRONMENTS = ['development', 'staging', 'production', 'custom'] as const
export type TestEnvironment = (typeof ENVIRONMENTS)[number]

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

/** A variable becomes a process environment variable in the load generator. */
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/**
 * Names a variable may not take. `K6_*` is how the engine reads its own options
 * from the environment — a variable called K6_OUT would reconfigure the engine
 * rather than parameterize the test. The rest belong to the container or to us.
 */
const RESERVED_VAR = /^(K6_.*|PATH|HOME|HOSTNAME|USER|PWD|SHELL|BASE_URL|IBRAHIM_.*)$/i

export const variableName = z
  .string()
  .regex(VAR_NAME, 'Use letters, digits and underscores, starting with a letter or underscore')
  .refine((name) => !RESERVED_VAR.test(name), 'This name is reserved')

/**
 * `{{name}}` reads a value; `{{$name}}` generates one. A name may carry dots
 * because a dataset column key may (`user.email`).
 */
export const TEMPLATE_REF = /\{\{\s*(\$?[A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g

/** Every reference in a piece of typed text, `$` included for a generator. */
export function templateRefs(text: string): string[] {
  return [...text.matchAll(TEMPLATE_REF)].map((m) => m[1]!)
}

/**
 * Values made up per use, written `{{$uuid}}`. A fixed list: a generator is a
 * name the engine maps to its own function, never an expression.
 */
export const GENERATORS = ['uuid', 'email', 'int', 'alpha', 'timestamp', 'isoTimestamp', 'vu', 'iteration'] as const

/**
 * `data.items[0].id` → `["data", "items", 0, "id"]`. Null when the text is not a
 * path. Deliberately small — keys, indexes, quoted keys — with no wildcard and no
 * filter: a path names ONE value, and anything richer is what script mode is for.
 */
export function parseJsonPath(input: string): Array<string | number> | null {
  let s = input.trim()
  if (s === '' || s === '$') return []
  if (s.startsWith('$')) s = s.slice(1)
  const out: Array<string | number> = []
  let i = 0
  let first = true
  while (i < s.length) {
    if (s[i] === '[') {
      const close = s.indexOf(']', i)
      if (close === -1) return null
      const inner = s.slice(i + 1, close).trim()
      if (/^\d+$/.test(inner)) out.push(Number(inner))
      else if (inner.length >= 2 && (inner[0] === '"' || inner[0] === "'") && inner.at(-1) === inner[0]) out.push(inner.slice(1, -1))
      else return null
      i = close + 1
      first = false
      continue
    }
    if (s[i] === '.') i += 1
    else if (!first) return null
    let j = i
    while (j < s.length && s[j] !== '.' && s[j] !== '[') j += 1
    if (j === i) return null
    out.push(s.slice(i, j))
    i = j
    first = false
  }
  return out.length > 32 ? null : out
}

const pair = z.object({
  key: z.string().max(200),
  value: z.string().max(4000),
  enabled: z.boolean().default(true),
})

const bodySchema = z.object({
  mode: z.enum(['none', 'json', 'raw', 'form']).default('none'),
  /** json · raw: the payload as typed, `{{name}}` references included */
  content: z.string().max(200_000).default(''),
  /** form: sent urlencoded */
  form: z.array(pair).max(100).default([]),
})

export const EXTRACT_SOURCES = ['body', 'header', 'status'] as const
export const ASSERT_SOURCES = ['body', 'header', 'status', 'duration'] as const
export const ASSERT_OPS = ['equals', 'not_equals', 'contains', 'not_contains', 'exists', 'not_exists', 'lt', 'gt'] as const
export type AssertOp = (typeof ASSERT_OPS)[number]

/**
 * A value read out of a response and kept, per virtual user, for the steps that
 * follow. The name is not an environment variable, but it is held to the same
 * rules so `{{token}}` means one thing whichever of the two supplied it.
 */
const extractSchema = z.object({
  var: variableName,
  from: z.enum(EXTRACT_SOURCES).default('body'),
  /** body: a JSON path, blank for the whole body · header: its name · status: unused */
  path: z.string().max(500).default(''),
})
export type StepExtract = z.infer<typeof extractSchema>

const assertionSchema = z.object({
  from: z.enum(ASSERT_SOURCES).default('body'),
  /** as for an extraction; unused for status and duration */
  path: z.string().max(500).default(''),
  op: z.enum(ASSERT_OPS).default('equals'),
  /** what to compare against, `{{name}}` references included; unused for exists / not_exists */
  value: z.string().max(4000).default(''),
})
export type StepAssertion = z.infer<typeof assertionSchema>

const stepSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  method: z.enum(HTTP_METHODS).default('GET'),
  /** a path under the target's base URL, or an absolute URL on the same origin */
  url: z.string().min(1).max(2000),
  headers: z.array(pair).max(50).default([]),
  query: z.array(pair).max(50).default([]),
  body: bodySchema.default({ mode: 'none', content: '', form: [] }),
  /** the status that counts as a pass; null = anything below 400 */
  expectStatus: z.number().int().min(100).max(599).nullable().default(null),
  /** pause after the step, per virtual user — what makes a "user" behave like one */
  thinkSeconds: z.number().min(0).max(60).default(0),
  /** `none` sends this step without the test's authentication — a login step, a public page */
  auth: z.enum(['inherit', 'none']).default('inherit'),
  extract: z.array(extractSchema).max(20).default([]),
  assertions: z.array(assertionSchema).max(20).default([]),
})
export type TestStep = z.infer<typeof stepSchema>

/**
 * Load as a list of stages, whatever the profile was called in the UI: constant,
 * ramp, spike, soak and stress are all "start at N, then move to a target over a
 * duration", so they are presets over this one shape and not seven executors.
 */
const loadSchema = z.object({
  startVus: z.number().int().min(0).max(100_000).default(1),
  stages: z
    .array(
      z.object({
        seconds: z.number().int().min(1).max(86_400),
        target: z.number().int().min(0).max(100_000),
      }),
    )
    .min(1)
    .max(20),
})
export type LoadProfile = z.infer<typeof loadSchema>

/** L5: what a real browser measured — judged at the 75th percentile, the Core Web Vitals convention. */
export const VITAL_METRICS = ['lcp', 'fcp', 'ttfb', 'inp', 'cls'] as const
export type VitalMetric = (typeof VITAL_METRICS)[number]
export const isVitalMetric = (metric: string): metric is VitalMetric => (VITAL_METRICS as readonly string[]).includes(metric)

export const THRESHOLD_METRICS = ['p50', 'p90', 'p95', 'p99', 'avg', 'max', 'error_rate', 'checks_rate', 'rps', ...VITAL_METRICS] as const
export type ThresholdMetric = (typeof THRESHOLD_METRICS)[number]

const thresholdSchema = z.object({
  metric: z.enum(THRESHOLD_METRICS),
  op: z.enum(['<', '<=', '>', '>=']),
  /** milliseconds for a latency metric or a web vital, percent for a rate, requests/second for rps, a bare score for cls */
  value: z.number().min(0).max(10_000_000),
})
export type TestThreshold = z.infer<typeof thresholdSchema>

const variableSchema = z.object({ key: variableName, value: z.string().max(4000) })

/**
 * L5 — what a person does in a page, as a fixed list of verbs. Like a request
 * step it is declarative: a selector and a value, never a function. Anything a
 * verb here cannot say is script mode, where the reader owns the code.
 */
export const BROWSER_ACTIONS = ['goto', 'click', 'fill', 'select', 'press', 'wait_for', 'assert_text', 'assert_url', 'wait'] as const
export type BrowserAction = (typeof BROWSER_ACTIONS)[number]
/** the verbs that act on an element */
export const SELECTOR_ACTIONS: readonly BrowserAction[] = ['click', 'fill', 'select', 'press', 'wait_for', 'assert_text']

const browserStepSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  action: z.enum(BROWSER_ACTIONS).default('goto'),
  /** a CSS selector (or `//xpath`) — for the verbs that act on an element */
  selector: z.string().max(1000).default(''),
  /**
   * goto: a path under the target, or a URL on its origin · fill: the text ·
   * select: the option's value · press: the key (`Enter`) · assert_text and
   * assert_url: text it must contain · wait: seconds. `{{name}}` references allowed.
   */
  value: z.string().max(4000).default(''),
})
export type BrowserStep = z.infer<typeof browserStepSchema>

/**
 * A journey runs in a few real browsers BESIDE the requests, for as long as the
 * load profile lasts: the requests make the load, the browsers say what a
 * person saw while it was there. With no requests it runs alone.
 */
const browserSchema = z
  .object({
    /** browsers kept open for the whole run, each repeating the journey */
    vus: z.number().int().min(1).max(100).default(1),
    steps: z.array(browserStepSchema).max(50).default([]),
  })
  .default({ vus: 1, steps: [] })
export type BrowserJourney = z.infer<typeof browserSchema>

const authText = z.string().max(4000).default('')

/**
 * Authentication applied to every step that does not opt out. The shape is the
 * one `/api/request` stores on a collection item, so one editor serves both and
 * an imported collection keeps its auth without a translation table.
 *
 * `oauth2` with an access token is a bearer token; without one it is the client
 * credentials grant against `tokenUrl`, fetched once before the load starts.
 */
const authSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('none') }),
    z.object({ type: z.literal('bearer'), token: authText }),
    z.object({ type: z.literal('basic'), username: authText, password: authText }),
    z.object({ type: z.literal('apiKey'), key: authText, value: authText, in: z.enum(['header', 'query']).default('header') }),
    z.object({
      type: z.literal('oauth2'),
      accessToken: authText,
      tokenUrl: z.string().max(2000).default(''),
      clientId: authText,
      clientSecret: authText,
      scope: authText,
    }),
  ])
  .default({ type: 'none' })
export type TestAuth = z.infer<typeof authSchema>

export const DATA_ASSIGN = ['per_user', 'shared'] as const

/**
 * Test data: an uploaded file (the `dataset_uploads` row PLAN_12 D0.2 already
 * stores), one row per virtual user or handed out across all of them. A column
 * is read as `{{column}}`.
 *
 * The definition holds a REFERENCE, never the rows: a file of test accounts is
 * credentials, and a run snapshots its definition.
 */
const dataSchema = z
  .object({
    uploadRef: z.string().uuid(),
    filename: z.string().max(300).default(''),
    /** per_user: a user keeps one row for the whole test · shared: every iteration takes the next row */
    assign: z.enum(DATA_ASSIGN).default('per_user'),
    /** column keys as the upload reported them — what the editor shows; the file is the authority at run time */
    columns: z.array(z.string().max(128)).max(512).default([]),
  })
  .nullable()
  .default(null)
export type TestData = z.infer<typeof dataSchema>

const baseUrl = z
  .string()
  .max(2000)
  .refine((value) => {
    if (value === '') return true
    try {
      const url = new URL(value)
      return (url.protocol === 'http:' || url.protocol === 'https:') && !value.includes('{{')
    } catch {
      return false
    }
  }, 'Enter an http(s) URL — the target is fixed, it cannot be a variable')

/**
 * L2 — what this test puts load ON, in the platform's own terms. Every field is
 * optional and none of them changes what executes: they say where the run page
 * looks while the numbers move (traces and logs of a service, an application's
 * metrics, a host's) and whose charts get a marker when a run starts and ends.
 *
 * The ids are not checked against the workspace here. Nothing is read through
 * them on the server except by a workspace-scoped query, and a marker is an
 * event written under the RUN's workspace — a foreign id finds nothing and
 * annotates nothing.
 */
const watchSchema = z
  .object({
    /** telemetry `service.name` — scopes the traces and logs panels */
    service: z.string().max(200).default(''),
    appId: z.string().uuid().nullable().default(null),
    nodeId: z.string().uuid().nullable().default(null),
    /** a monitored service on /observe */
    serviceId: z.string().uuid().nullable().default(null),
  })
  .default({ service: '', appId: null, nodeId: null, serviceId: null })
export type TestWatch = z.infer<typeof watchSchema>

/** A bare hostname or IPv4 address: no scheme, port, path, wildcard or `{{reference}}`. */
const declaredHost = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/, 'Enter a hostname, without a scheme, a port or a path')
  .transform((host) => host.toLowerCase())

export const definitionSchema = z.object({
  environment: z.enum(ENVIRONMENTS).default('staging'),
  target: z
    .object({
      baseUrl,
      /**
       * L4, script mode: the other hosts the script calls. With the target's own
       * host they are the ONLY addresses the load generator may dial — a script
       * names any URL it likes, so the list is enforced where the connection is
       * made. Each is held to the approved-target rule, because each receives load.
       */
      extraHosts: z.array(declaredHost).max(10).default([]),
    })
    .default({ baseUrl: '', extraHosts: [] }),
  steps: z.array(stepSchema).max(50).default([]),
  load: loadSchema.default({ startVus: 1, stages: [{ seconds: 60, target: 1 }] }),
  thresholds: z.array(thresholdSchema).max(20).default([]),
  variables: z.array(variableSchema).max(100).default([]),
  auth: authSchema,
  data: dataSchema,
  watch: watchSchema,
  browser: browserSchema,
})
export type TestDefinition = z.infer<typeof definitionSchema>

export const secretsSchema = z.record(variableName, z.string().max(8000).nullable())

/**
 * L4 — one load generator of a distributed run. `runnerId: null` is the
 * platform's own Docker host. A weight is a share of the virtual users and of
 * the request-rate cap: 2 and 1 means two thirds and one third.
 */
const generatorSchema = z.object({
  runnerId: z.string().uuid().nullable(),
  weight: z.number().int().min(1).max(100).default(1),
})
export type GeneratorChoice = z.infer<typeof generatorSchema>

/** No bound on length here: the ceiling is configuration, and is checked where a run starts. */
export const generatorsSchema = z.array(generatorSchema).max(20)

export const createTestSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  mode: z.enum(TEST_MODES).default('builder'),
  definition: definitionSchema,
  script: z.string().max(400_000).default(''),
  runnerId: z.string().uuid().nullable().optional(),
  /** L4: several generators with a weight each; empty = one, chosen by `runnerId` */
  generators: generatorsSchema.optional(),
  /** write-only: a value stores it, null removes it. Never returned. */
  secrets: secretsSchema.optional(),
})

export const patchTestSchema = createTestSchema.partial()

export const approveTargetSchema = z.object({ host: z.string().min(1).max(2000), note: z.string().max(300).default('') })

export const baselineSchema = z.object({ runId: z.string().uuid().nullable() })

export const runTestSchema = z.object({
  /** this run only; absent follows the test, then the workspace default, then the platform host */
  runnerId: z.string().uuid().nullable().optional(),
  /** this run only: spread it across these generators instead of the test's own choice */
  generators: generatorsSchema.optional(),
  /** required to be `true` when the test's environment is production */
  confirmProduction: z.boolean().optional(),
})

export const RUNNER_KINDS = ['tcp', 'ssh', 'k8s'] as const
export type RunnerKind = (typeof RUNNER_KINDS)[number]

const hostname = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.\-:[\]]+$/, 'Enter a hostname or an IP address, without a scheme or a path')

export const createRunnerSchema = z.object({
  name: z.string().min(1).max(80),
  kind: z.enum(RUNNER_KINDS),
  /** tcp · ssh: the Docker host. Unused for k8s. */
  host: hostname.optional(),
  /** k8s: a cluster from the registry, and the namespace the generator pod is created in */
  clusterId: z.string().uuid().optional(),
  namespace: z
    .string()
    .max(63)
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'Enter a namespace name')
    .optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  username: z.string().max(64).optional(),
  isDefault: z.boolean().optional(),
  /**
   * tcp: `ca` + `cert` + `key` (all three, or none for a plaintext daemon)
   * ssh: `sshKey` (+ `sshPassphrase`)
   * Write-only, stored in the vault.
   */
  secrets: z
    .object({
      ca: z.string().max(20_000).optional(),
      cert: z.string().max(20_000).optional(),
      key: z.string().max(20_000).optional(),
      sshKey: z.string().max(20_000).optional(),
      sshPassphrase: z.string().max(500).optional(),
    })
    .optional(),
})

export const patchRunnerSchema = createRunnerSchema.partial()

// ---- limits -------------------------------------------------------------------------

export interface RunLimits {
  maxVus: number
  maxDurationSeconds: number
  maxRps: number
  cpus: number
  memoryMb: number
  /** L5 — absent on a run recorded before it */
  maxBrowserVus?: number
  browserMemoryMb?: number
}

/** The ceiling a run is held to. Production gets the tighter pair, always. */
export function limitsFor(environment: TestEnvironment): RunLimits {
  const production = environment === 'production'
  return {
    maxVus: production ? Math.min(config.LOADTEST_PRODUCTION_MAX_VUS, config.LOADTEST_MAX_VUS) : config.LOADTEST_MAX_VUS,
    maxDurationSeconds: production
      ? Math.min(config.LOADTEST_PRODUCTION_MAX_DURATION_SECONDS, config.LOADTEST_MAX_DURATION_SECONDS)
      : config.LOADTEST_MAX_DURATION_SECONDS,
    maxRps: production ? Math.min(config.LOADTEST_PRODUCTION_MAX_RPS, config.LOADTEST_MAX_RPS) : config.LOADTEST_MAX_RPS,
    cpus: config.LOADTEST_CPUS,
    memoryMb: config.LOADTEST_MEMORY_MB,
    maxBrowserVus: production
      ? Math.min(config.LOADTEST_PRODUCTION_BROWSER_MAX_VUS, config.LOADTEST_BROWSER_MAX_VUS)
      : config.LOADTEST_BROWSER_MAX_VUS,
    browserMemoryMb: Math.max(config.LOADTEST_BROWSER_MEMORY_MB, config.LOADTEST_MEMORY_MB),
  }
}

/** What a builder load profile asks for — the same two numbers the engine's own inspection reports. */
export function loadRequirements(load: LoadProfile): { maxVus: number; durationSeconds: number } {
  return {
    maxVus: Math.max(load.startVus, ...load.stages.map((s) => s.target)),
    durationSeconds: load.stages.reduce((sum, s) => sum + s.seconds, 0),
  }
}

export interface DefinitionProblem {
  path: string
  message: string
}

/**
 * What the schema cannot say: rules that span fields. Returned as a list rather
 * than thrown one at a time, so the editor can show every problem at once.
 */
export function definitionProblems(mode: TestMode, def: TestDefinition, script: string): DefinitionProblem[] {
  const problems: DefinitionProblem[] = []
  const seen = new Set<string>()
  for (const [i, variable] of def.variables.entries()) {
    if (seen.has(variable.key)) problems.push({ path: `variables.${i}.key`, message: `"${variable.key}" is defined twice` })
    seen.add(variable.key)
  }

  if (mode === 'script') {
    if (!script.trim()) problems.push({ path: 'script', message: 'The script is empty' })
    // a browser is held to the declared hosts whatever the flag says: a page asks
    // other machines for things on its own, and that list is all that bounds it
    if ((config.LOADTEST_SCRIPT_HOST_ALLOWLIST || usesBrowser(mode, def, script)) && declaredHosts(def).length === 0) {
      problems.push({
        path: 'target.baseUrl',
        message: 'Say which hosts this script calls: a base URL, or a host under "Other hosts". The load generator can reach nothing else.',
      })
    }
    return problems
  }

  if (!def.target.baseUrl) problems.push({ path: 'target.baseUrl', message: 'Say what to test: a base URL is required' })
  const journey = def.browser.steps
  if (def.steps.length === 0 && journey.length === 0) {
    problems.push({ path: 'steps', message: 'Add at least one request, or a browser step' })
  }

  let origin: string | null = null
  try {
    origin = def.target.baseUrl ? new URL(def.target.baseUrl).origin : null
  } catch {
    origin = null
  }
  const ids = new Set<string>()
  for (const [i, step] of def.steps.entries()) {
    if (ids.has(step.id)) problems.push({ path: `steps.${i}.id`, message: 'Two steps share an id' })
    ids.add(step.id)
    const url = step.url.trim()
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      // An absolute URL is allowed only on the target's own origin: the target is
      // what was reviewed and capped, and a step must not quietly aim elsewhere.
      let stepOrigin: string | null = null
      try {
        stepOrigin = new URL(url.replace(/\{\{[^}]*\}\}/g, 'x')).origin
      } catch {
        stepOrigin = null
      }
      if (!origin || stepOrigin !== origin) {
        problems.push({
          path: `steps.${i}.url`,
          message: `"${step.name}" points outside the target (${origin ?? 'no base URL'}). Use a path, or a URL on the same origin`,
        })
      }
    } else if (url.startsWith('{{') || url.startsWith('//')) {
      problems.push({
        path: `steps.${i}.url`,
        message: `"${step.name}": a URL must start with a path — the host comes from the target and cannot be a variable`,
      })
    }
  }

  for (const [i, step] of def.steps.entries()) {
    for (const [j, rule] of step.extract.entries()) {
      const where = `steps.${i}.extract.${j}`
      if (rule.from === 'body' && parseJsonPath(rule.path) === null) {
        problems.push({ path: where, message: `"${step.name}": "${rule.path}" is not a path — write it like data.items[0].id` })
      }
      if (rule.from === 'header' && !rule.path.trim()) {
        problems.push({ path: where, message: `"${step.name}": say which header {{${rule.var}}} is read from` })
      }
    }
    for (const [j, rule] of step.assertions.entries()) {
      const where = `steps.${i}.assertions.${j}`
      if (rule.from === 'body' && parseJsonPath(rule.path) === null) {
        problems.push({ path: where, message: `"${step.name}": "${rule.path}" is not a path — write it like data.items[0].id` })
      }
      if (rule.from === 'header' && !rule.path.trim()) {
        problems.push({ path: where, message: `"${step.name}": an assertion on a header needs the header's name` })
      }
      const numeric = rule.op === 'lt' || rule.op === 'gt'
      if (numeric && !rule.value.includes('{{') && !Number.isFinite(Number(rule.value.trim() || 'x'))) {
        problems.push({ path: where, message: `"${step.name}": "${rule.value}" is not a number to compare against` })
      }
      if (rule.from === 'duration' && !numeric) {
        problems.push({ path: where, message: `"${step.name}": a response time can only be compared as below or above a number of milliseconds` })
      }
    }
  }

  for (const [i, step] of journey.entries()) {
    const where = `browser.steps.${i}`
    const value = step.value.trim()
    if (ids.has(`b:${step.id}`)) problems.push({ path: where, message: 'Two browser steps share an id' })
    ids.add(`b:${step.id}`)
    if (i === 0 && step.action !== 'goto') {
      problems.push({ path: where, message: 'A browser journey starts by opening a page: make the first step "Open page"' })
    }
    if (SELECTOR_ACTIONS.includes(step.action) && !step.selector.trim()) {
      problems.push({ path: where, message: `"${step.name}": say which element, as a CSS selector` })
    }
    if (step.action === 'goto') {
      if (!value) problems.push({ path: where, message: `"${step.name}": say which page to open` })
      else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        let stepOrigin: string | null = null
        try {
          stepOrigin = new URL(value.replace(/\{\{[^}]*\}\}/g, 'x')).origin
        } catch {
          stepOrigin = null
        }
        if (!origin || stepOrigin !== origin) {
          problems.push({ path: where, message: `"${step.name}" opens a page outside the target (${origin ?? 'no base URL'}). Use a path, or a URL on the same origin` })
        }
      } else if (value.startsWith('{{') || value.startsWith('//')) {
        problems.push({ path: where, message: `"${step.name}": a page address must start with a path — the host comes from the target` })
      }
    }
    if ((step.action === 'press' || step.action === 'select' || step.action === 'assert_text' || step.action === 'assert_url') && !value) {
      const what = { press: 'which key to press', select: 'which option to choose', assert_text: 'the text to look for', assert_url: 'what the address must contain' }[step.action]
      problems.push({ path: where, message: `"${step.name}": say ${what}` })
    }
    if (step.action === 'wait') {
      const seconds = Number(value || 'x')
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60) {
        problems.push({ path: where, message: `"${step.name}": a pause is a number of seconds, up to 60` })
      }
    }
  }
  if (journey.length === 0 && def.thresholds.some((t) => isVitalMetric(t.metric))) {
    problems.push({ path: 'thresholds', message: 'A rule on LCP, FCP, TTFB, INP or CLS needs a browser journey — only a real browser measures those' })
  }

  const auth = def.auth
  if (auth.type === 'bearer' && !auth.token.trim()) problems.push({ path: 'auth', message: 'Authentication: the bearer token is empty' })
  if (auth.type === 'basic' && !auth.username.trim()) problems.push({ path: 'auth', message: 'Authentication: the username is empty' })
  if (auth.type === 'apiKey' && (!auth.key.trim() || !auth.value.trim())) {
    problems.push({ path: 'auth', message: 'Authentication: an API key needs both a name and a value' })
  }
  if (auth.type === 'oauth2' && !auth.accessToken.trim()) {
    // no token given, so it has to be fetched: the token endpoint is the one
    // address besides the target a builder test may call, and like the target it
    // is fixed text that was reviewed, never a variable
    let ok = false
    try {
      const url = new URL(auth.tokenUrl)
      ok = (url.protocol === 'http:' || url.protocol === 'https:') && !auth.tokenUrl.includes('{{')
    } catch {
      ok = false
    }
    if (!ok) problems.push({ path: 'auth', message: 'Authentication: give an access token, or an http(s) token URL to fetch one from (it cannot be a variable)' })
    else if (!auth.clientId.trim()) problems.push({ path: 'auth', message: 'Authentication: the client ID is empty' })
  }

  const known = new Set<string>(GENERATORS)
  const unknown = new Set<string>()
  for (const text of definitionTexts(def)) {
    for (const ref of templateRefs(text)) if (ref.startsWith('$') && !known.has(ref.slice(1))) unknown.add(ref)
  }
  for (const ref of unknown) {
    problems.push({ path: 'steps', message: `{{${ref}}} is not a generated value. Available: ${GENERATORS.map((g) => `$${g}`).join(', ')}` })
  }

  const { maxVus } = loadRequirements(def.load)
  if (maxVus === 0 && def.steps.length > 0) problems.push({ path: 'load', message: 'The load profile never has a virtual user' })
  return problems
}

/** Every piece of typed text a `{{reference}}` may appear in. */
function definitionTexts(def: TestDefinition): string[] {
  const out: string[] = []
  for (const step of def.steps) {
    out.push(step.url, step.body.content)
    for (const row of [...step.headers, ...step.query, ...step.body.form]) out.push(row.key, row.value)
    for (const rule of step.assertions) out.push(rule.value)
  }
  for (const step of def.browser.steps) out.push(step.value, step.selector)
  const auth = def.auth
  if (auth.type === 'bearer') out.push(auth.token)
  if (auth.type === 'basic') out.push(auth.username, auth.password)
  if (auth.type === 'apiKey') out.push(auth.key, auth.value)
  if (auth.type === 'oauth2') out.push(auth.accessToken, auth.clientId, auth.clientSecret, auth.scope)
  return out
}

/**
 * The address a test will fetch a token from before it generates load, or null.
 * The run start checks it against the egress guard the way it checks the target.
 */
export function tokenUrlOf(def: TestDefinition): string | null {
  const auth = def.auth
  return auth.type === 'oauth2' && !auth.accessToken.trim() && auth.tokenUrl ? auth.tokenUrl : null
}

/**
 * L4 — every host a test says it calls: the target's own, then `extraHosts`,
 * lowercased and without duplicates. In script mode this list is what the load
 * generator may dial.
 */
export function declaredHosts(def: TestDefinition): string[] {
  const out: string[] = []
  try {
    if (def.target.baseUrl) out.push(new URL(def.target.baseUrl).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase())
  } catch {
    // an unparseable base URL is reported by the schema, not here
  }
  for (const host of def.target.extraHosts) if (!out.includes(host)) out.push(host)
  return out.filter(Boolean)
}

/**
 * L5 — whether a run of this test starts a browser. A builder test says so by
 * having a journey; a script says so by importing the engine's browser module,
 * which is read off the text. A script that hides the import gets the plain
 * engine image, where there is no browser to start.
 */
export function usesBrowser(mode: TestMode, def: TestDefinition, script: string): boolean {
  if (mode === 'script') return /['"]k6\/(experimental\/)?browser['"]/.test(script)
  return def.browser.steps.length > 0
}

/** What a builder test asks for in all: the load profile's users plus the journey's browsers. */
export function builderRequirements(def: TestDefinition): { maxVus: number; durationSeconds: number; browserVus: number } {
  const load = loadRequirements(def.load)
  const browserVus = def.browser.steps.length > 0 ? def.browser.vus : 0
  // with no requests the profile's users never start: only the browsers run, for its duration
  return { maxVus: (def.steps.length > 0 ? load.maxVus : 0) + browserVus, durationSeconds: load.durationSeconds, browserVus }
}
