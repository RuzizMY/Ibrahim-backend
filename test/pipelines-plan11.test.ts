import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  describeSummary,
  matchesGlob,
  mergeSummaries,
  parseJUnitXml,
  reportGlob,
} from '../src/modules/pipelines/junit.js'
import { collectTestReport, parseTestReportConfig, staticPrefixOf } from '../src/modules/pipelines/testreport.js'
import { parseHttpTestConfig } from '../src/modules/pipelines/httptest.js'
import { envPrefix, startJobServices } from '../src/modules/pipelines/jobservices.js'
import { defaultVersion } from '../src/modules/pipelines/releases.js'
import { clampJobResources, expandStepTemplates, withStepWatchdog } from '../src/modules/pipelines/runner.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'
import { judge, emptyObservation, type CanaryObservation } from '../src/modules/deployments/canary.js'
import { canaryAnalysisSchema, drainSchema } from '../src/modules/deployments/schemas.js'
import { canaryIngressName, deployDrivers, deploymentPatchBody, routingFromControllers } from '../src/modules/deployments/drivers.js'
import { vercelTargetFor } from '../src/modules/deployments/providers.js'
import { swarmUpdateSpec } from '../src/modules/deployments/swarm.js'
import { artifactEnv, newDeploymentBody } from '../src/modules/deployments/drivers.js'
import { deployConfigFor } from '../src/modules/applications/provision.js'
import { validateTargetInput } from '../src/modules/deployments/schemas.js'
import {
  breaches,
  describeScan,
  parseScanConfig,
  parseTrivyReport,
  rollUpScans,
  trivyArgs,
  type ScanRunRow,
} from '../src/modules/pipelines/scan.js'
import { generatePipeline, type TemplateInput } from '../src/modules/applications/templates.js'
import { docker, ensureImage } from '../src/modules/pipelines/dockerhost.js'

/**
 * PLAN_11 items 1–4.
 *
 * The first half is pure — parsers and the definition surface, no Postgres, no
 * Redis, no Docker. The second half drives real containers (report extraction,
 * sidecar lifecycle) and self-skips when the local docker daemon is down, the
 * same convention pipelines.test.ts uses. Neither half touches the job queue,
 * so nothing here can be disturbed by a worker running beside it.
 */

describe('JUnit XML → counts (§17)', () => {
  it('counts a surefire report, failures and errors apart from skips', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <testsuite name="com.acme.OrderTest" tests="4" failures="1" errors="1" skipped="1" time="1.5">
        <testcase name="creates" classname="com.acme.OrderTest" time="0.25"/>
        <testcase name="rejectsEmpty" classname="com.acme.OrderTest" time="0.5">
          <failure message="expected &lt;0&gt; but was &lt;1&gt;" type="AssertionError">at OrderTest.java:42</failure>
        </testcase>
        <testcase name="explodes" classname="com.acme.OrderTest" time="0.25">
          <error message="NPE" type="NullPointerException">stack</error>
        </testcase>
        <testcase name="later" classname="com.acme.OrderTest"><skipped/></testcase>
      </testsuite>`
    const s = parseJUnitXml(xml)
    expect(s.suites).toBe(1)
    expect(s.total).toBe(4)
    expect(s.passed).toBe(1)
    expect(s.failed).toBe(2)
    expect(s.skipped).toBe(1)
    expect(s.durationMs).toBe(1500)
    expect(s.failures).toHaveLength(2)
    expect(s.failures[0]).toMatchObject({ name: 'rejectsEmpty', type: 'failure' })
    // the entity in the attribute is decoded, not passed through raw
    expect(s.failures[0]!.message).toContain('expected <0> but was <1>')
    expect(s.failures[1]).toMatchObject({ name: 'explodes', type: 'error' })
  })

  it('walks a <testsuites> wrapper and sums the suites', () => {
    const xml = `<testsuites>
      <testsuite name="a" time="1"><testcase name="one"/></testsuite>
      <testsuite name="b" time="2"><testcase name="two"><failure message="no"/></testcase></testsuite>
    </testsuites>`
    const s = parseJUnitXml(xml)
    expect(s.suites).toBe(2)
    expect(s.total).toBe(2)
    expect(s.passed).toBe(1)
    expect(s.failed).toBe(1)
    expect(s.durationMs).toBe(3000)
  })

  it('trusts the testcases over the suite attributes when they disagree', () => {
    // surefire has been known to under-report; the cases are the ground truth
    const xml = `<testsuite name="x" tests="1" failures="0">
        <testcase name="a"/>
        <testcase name="b"><failure message="boom"/></testcase>
      </testsuite>`
    const s = parseJUnitXml(xml)
    expect(s.total).toBe(2)
    expect(s.failed).toBe(1)
  })

  it('falls back to the attributes for a summary-only suite', () => {
    const s = parseJUnitXml('<testsuite name="x" tests="10" failures="2" errors="1" skipped="3" time="4"/>')
    expect(s.total).toBe(10)
    expect(s.failed).toBe(3)
    expect(s.skipped).toBe(3)
    expect(s.passed).toBe(4)
  })

  it('reads CDATA failure bodies', () => {
    const xml = `<testsuite name="x"><testcase name="a"><failure><![CDATA[line one
line two]]></failure></testcase></testsuite>`
    expect(parseJUnitXml(xml).failures[0]!.message).toContain('line one')
  })

  it('never expands an entity declaration (billion laughs is inert)', () => {
    const xml = `<?xml version="1.0"?>
      <!DOCTYPE testsuite [
        <!ENTITY lol "lol">
        <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
      ]>
      <testsuite name="x"><testcase name="&lol2;"/></testsuite>`
    const s = parseJUnitXml(xml)
    expect(s.total).toBe(1)
    // the reference is left literal rather than resolved
    expect(s.passed).toBe(1)
  })

  it('returns zeros for junk instead of throwing', () => {
    expect(parseJUnitXml('not xml at all <<<')).toMatchObject({ total: 0, failed: 0 })
    expect(parseJUnitXml('')).toMatchObject({ total: 0 })
  })

  it('merges per-file summaries', () => {
    const a = parseJUnitXml('<testsuite name="a" time="1"><testcase name="x"/></testsuite>')
    const b = parseJUnitXml('<testsuite name="b" time="1"><testcase name="y"><failure message="m"/></testcase></testsuite>')
    const merged = mergeSummaries([a, b])
    expect(merged).toMatchObject({ suites: 2, total: 2, passed: 1, failed: 1, durationMs: 2000 })
    expect(describeSummary(merged)).toBe('1 passed, 1 failed in 2.0s')
  })
})

describe('report path matching (§17)', () => {
  it('matches globs within and across segments', () => {
    expect(matchesGlob('target/surefire-reports/*.xml', 'target/surefire-reports/TEST-a.xml')).toBe(true)
    expect(matchesGlob('target/surefire-reports/*.xml', 'target/surefire-reports/nested/TEST-a.xml')).toBe(false)
    expect(matchesGlob('build/test-results/**/*.xml', 'build/test-results/test/TEST-a.xml')).toBe(true)
    expect(matchesGlob('build/test-results/**/*.xml', 'build/test-results/TEST-a.xml')).toBe(true)
    expect(matchesGlob('junit.xml', 'junit.xml')).toBe(true)
    expect(matchesGlob('junit.xml', 'other.xml')).toBe(false)
  })

  it('treats a bare directory as "every xml under it"', () => {
    expect(reportGlob('target/surefire-reports')).toBe('target/surefire-reports/**/*.xml')
    expect(reportGlob('junit.xml')).toBe('junit.xml')
    expect(reportGlob('reports/*.xml')).toBe('reports/*.xml')
  })

  it('asks docker only for the directory above the first wildcard', () => {
    expect(staticPrefixOf('target/surefire-reports/*.xml')).toBe('target/surefire-reports')
    expect(staticPrefixOf('build/test-results/**/*.xml')).toBe('build/test-results')
    expect(staticPrefixOf('junit.xml')).toBe('')
  })

  it('defaults to failing the step on a red suite', () => {
    expect(parseTestReportConfig(undefined).failOnError).toBe(true)
    expect(parseTestReportConfig({ failOnError: false }).failOnError).toBe(false)
    expect(parseTestReportConfig({ allowMissing: true }).allowMissing).toBe(true)
    expect(parseTestReportConfig({ path: ' reports/*.xml ' }).path).toBe('reports/*.xml')
  })
})

describe('http-test configuration (§19)', () => {
  it('refuses a step with no target', () => {
    expect(() => parseHttpTestConfig({})).toThrow(/baseUrl/)
    expect(() => parseHttpTestConfig({ baseUrl: 'not a url' })).toThrow(/valid URL/)
    expect(() => parseHttpTestConfig({ baseUrl: 'https://x.test' })).toThrow(/nothing to do/)
  })

  it('normalizes requests and defaults the expected status to 200', () => {
    const cfg = parseHttpTestConfig({
      baseUrl: 'https://staging.example.com/',
      requests: [{ path: '/health' }, { method: 'post', path: '/api/login', body: { u: 1 }, expectStatus: 201 }],
    })
    expect(cfg.baseUrl).toBe('https://staging.example.com')
    expect(cfg.checks[0]).toMatchObject({ method: 'GET', path: '/health', expectStatus: [200] })
    expect(cfg.checks[1]).toMatchObject({ method: 'POST', expectStatus: [201], body: '{"u":1}' })
  })

  it('accepts a wait-only step', () => {
    const cfg = parseHttpTestConfig({ baseUrl: 'https://x.test', waitFor: { path: '/healthz', timeoutSeconds: 30 } })
    expect(cfg.checks).toHaveLength(0)
    expect(cfg.waitFor).toMatchObject({ path: '/healthz', timeoutSeconds: 30 })
  })
})

describe('job services in a definition (§18)', () => {
  it('accepts a service list and exposes it on the job', () => {
    const def = normalizePipelineDef({
      on: { push: { branches: ['main'] } },
      jobs: {
        test: {
          'runs-on': 'node-20',
          services: {
            postgres: { image: 'postgres:16', env: { POSTGRES_PASSWORD: 'ci' }, ports: ['5432:5432'] },
          },
          steps: [{ uses: 'checkout' }, { run: 'npm test' }],
        },
      },
    })
    expect(def.jobs[0]!.services).toHaveLength(1)
    expect(def.jobs[0]!.services[0]).toMatchObject({ id: 'postgres', image: 'postgres:16', ports: [5432] })
  })

  it('rejects a service id that is not a DNS label', () => {
    expect(() =>
      normalizePipelineDef({
        jobs: [{ id: 'a', services: [{ id: 'Not_A_Host', image: 'redis' }], steps: [{ run: 'x' }] }],
      }),
    ).toThrow()
  })

  it('rejects two services sharing a hostname', () => {
    expect(() =>
      normalizePipelineDef({
        jobs: [
          {
            id: 'a',
            services: [
              { id: 'db', image: 'postgres:16' },
              { id: 'db', image: 'mysql:8' },
            ],
            steps: [{ run: 'x' }],
          },
        ],
      }),
    ).toThrow(/twice/)
  })

  it('maps a service id onto its env prefix', () => {
    expect(envPrefix('postgres')).toBe('POSTGRES')
    expect(envPrefix('my-db')).toBe('MY_DB')
  })
})

describe('new builtin steps parse (§17/§19)', () => {
  it('accepts test-report and http-test, and GH `if: always()`', () => {
    const def = normalizePipelineDef({
      jobs: [
        {
          id: 'test',
          steps: [
            { uses: 'checkout' },
            { run: 'mvn test' },
            { uses: 'test-report', if: 'always()', with: { path: 'target/surefire-reports/*.xml' } },
            { uses: 'http-test', with: { baseUrl: 'https://staging.test', requests: [{ path: '/health' }] } },
          ],
        },
      ],
    })
    expect(def.jobs[0]!.steps[2]).toMatchObject({ uses: 'test-report', always: true })
    expect(def.jobs[0]!.steps[3]!.uses).toBe('http-test')
    // a step without `always` stays false — the failure path must be opt-in
    expect(def.jobs[0]!.steps[1]!.always).toBe(false)
  })
})

describe('step control plane (R1 §43/§16)', () => {
  const oneJob = (step: Record<string, unknown>) =>
    normalizePipelineDef({ jobs: [{ id: 'build', steps: [{ uses: 'checkout' }, step] }] })

  it('defaults every new control to today\'s behavior', () => {
    const step = oneJob({ run: 'npm test' }).jobs[0]!.steps[1]!
    expect(step.retry).toBeUndefined()
    expect(step.timeoutSeconds).toBeUndefined()
    expect(step.continueOnError).toBe(false)
  })

  it('parses retry, timeout and continue-on-error, including the GH spellings', () => {
    const def = normalizePipelineDef({
      jobs: [
        {
          id: 'build',
          resources: { cpus: 2, memoryMb: 4096 },
          steps: [
            { uses: 'checkout' },
            { run: 'npm run flaky', retry: { attempts: 3, backoffSeconds: 5 }, timeoutSeconds: 30 },
            { run: 'npm run lint', 'continue-on-error': true, 'timeout-minutes': 2 },
            { run: 'npm run e2e', retry: 2 },
          ],
        },
      ],
    })
    const [, flaky, lint, e2e] = def.jobs[0]!.steps
    expect(flaky).toMatchObject({ timeoutSeconds: 30, retry: { attempts: 3, backoffSeconds: 5 } })
    expect(lint).toMatchObject({ continueOnError: true, timeoutSeconds: 120 })
    // `retry: 3` is the spelling people reach for; backoff still defaults
    expect(e2e!.retry).toEqual({ attempts: 2, backoffSeconds: 0 })
    expect(def.jobs[0]!.resources).toEqual({ cpus: 2, memoryMb: 4096 })
  })

  it('refuses continue-on-error on a step that ships', () => {
    // §20 is not a UI convention: a red build must not be able to reach
    // production by declaring its own failure acceptable
    expect(() => oneJob({ uses: 'deploy', continueOnError: true })).toThrow()
    expect(() => oneJob({ uses: 'docker-push', with: { tags: 'x' }, continueOnError: true })).toThrow()
    expect(() => oneJob({ uses: 'test', continueOnError: true })).not.toThrow()
  })

  it('clamps a job that asks for more than the runner allows, and says so', () => {
    const clamped: string[] = []
    const host = clampJobResources({ cpus: 64, memoryMb: 128, diskMb: 4096 }, (line) => clamped.push(line))
    expect(host.NanoCpus).toBe(4 * 1e9) // PIPELINE_MAX_JOB_CPUS
    expect(host.Memory).toBe(128 * 1024 * 1024) // under the ceiling — untouched
    expect(host.StorageOpt).toEqual({ size: '4096M' })
    expect(clamped).toHaveLength(1)
    expect(clamped[0]).toContain('64')
  })

  it('asks docker for nothing when the definition asks for nothing', () => {
    expect(clampJobResources(undefined, () => {})).toEqual({})
  })

  it('wraps a shell step in a watchdog that reports the step\'s own exit code', () => {
    const script = withStepWatchdog('sleep 60', 5)
    expect(script).toContain('sleep 5;')
    expect(script).toContain('kill -TERM $__ibrahim_step')
    expect(script).toContain('exit $__ibrahim_rc')
    // the script is embedded verbatim — nothing is re-quoted, so nothing can be
    // re-interpreted on the way in
    expect(withStepWatchdog("echo 'it\\'s fine'", 1)).toContain("echo 'it\\'s fine'")
  })
})

describe('generated pipelines pick the new steps up (§17/§19)', () => {
  const input = (over: Partial<TemplateInput> = {}): TemplateInput => ({
    imageRef: 'registry.test/acme/api:{version}',
    config: { installCommand: './mvnw -B dependency:go-offline' } as TemplateInput['config'],
    detected: { language: 'java', testCommand: './mvnw -B test' } as TemplateInput['detected'],
    environment: 'production',
    branches: ['main'],
    rootDir: '',
    ...over,
  })

  it('adds an always-on test-report after the test command, pointed at surefire', () => {
    const { definition } = generatePipeline('automatic', input())
    const testJob = definition.jobs.find((j) => j.id === 'test')!
    const report = testJob.steps.find((s) => s.uses === 'test-report')!
    expect(report.always).toBe(true)
    expect(String(report.with?.path)).toContain('target/surefire-reports/*.xml')
    // a missing report must not invent a second failure on top of the real one
    expect(report.with?.allowMissing).toBe(true)
  })

  it('omits the report step when the app has no test command at all', () => {
    const detected = { language: 'node' } as TemplateInput['detected']
    const { definition } = generatePipeline('automatic', input({ detected }))
    const testJob = definition.jobs.find((j) => j.id === 'test')!
    expect(testJob.steps.some((s) => s.uses === 'test-report')).toBe(false)
  })

  it('smoke-tests staging in the same job as the staging deploy, but only with a URL', () => {
    const withUrl = generatePipeline(
      'enterprise',
      input({ stagingEnvironment: 'staging', stagingUrl: 'https://staging.acme.test' }),
    ).definition
    const staged = withUrl.jobs.find((j) => j.id === 'release-staging')!
    expect(staged.steps.map((s) => s.uses)).toEqual(['deploy', 'http-test'])
    // production waits on the job that both deployed AND verified staging
    expect(withUrl.jobs.find((j) => j.id === 'release')!.needs).toEqual(['release-staging'])

    const withoutUrl = generatePipeline('enterprise', input({ stagingEnvironment: 'staging' })).definition
    expect(withoutUrl.jobs.find((j) => j.id === 'release-staging')!.steps.map((s) => s.uses)).toEqual(['deploy'])
  })

  it('produces a definition the runner schema accepts', () => {
    const { definition } = generatePipeline(
      'enterprise',
      input({ stagingEnvironment: 'staging', stagingUrl: 'https://staging.acme.test' }),
    )
    expect(() => normalizePipelineDef(definition)).not.toThrow()
  })
})

describe('supply chain — scan configuration (R2 §12)', () => {
  it('gates at `high` unless told otherwise, because an off-by-default control is not one', () => {
    const cfg = parseScanConfig(undefined)
    expect(cfg).toMatchObject({ kind: 'filesystem', severity: 'medium', failOn: 'high' })
    expect(cfg.image).toContain('trivy')
  })

  it('accepts every kind and an explicit advisory setting', () => {
    expect(parseScanConfig({ kind: 'container', failOn: 'none' })).toMatchObject({ kind: 'container', failOn: 'none' })
    expect(parseScanConfig({ kind: 'secrets', severity: 'low' })).toMatchObject({ kind: 'secrets', severity: 'low' })
    // an unknown kind falls back rather than throwing at run time, deep inside a build
    expect(parseScanConfig({ kind: 'nonsense' }).kind).toBe('filesystem')
  })

  it('asks the scanner for the severities at or above the reporting floor, plus UNKNOWN', () => {
    const args = trivyArgs(parseScanConfig({ kind: 'dependencies', severity: 'high' }), '/scan')
    const severities = args[args.indexOf('--severity') + 1]!
    expect(severities.split(',')).toEqual(['CRITICAL', 'HIGH', 'UNKNOWN'])
    expect(args.slice(0, 2)).toEqual(['trivy', 'fs'])
    expect(args).toContain('vuln')
    // a container scan reads an exported tar — the docker socket is never mounted
    expect(trivyArgs(parseScanConfig({ kind: 'container' }), '/scan/image.tar')).toContain('--input')
  })

  it('refuses to let a gating scan be excused', () => {
    const step = (over: Record<string, unknown>) =>
      normalizePipelineDef({ jobs: [{ id: 'j', steps: [{ uses: 'checkout' }, { uses: 'scan', ...over }] }] })
    // `always` or `continueOnError` on a gating scan leaves a pipeline that
    // LOOKS gated and ships anyway — worse than no scan at all
    expect(() => step({ continueOnError: true })).toThrow()
    expect(() => step({ always: true })).toThrow()
    // an honestly advisory scan says so, and may then be tolerated
    expect(() => step({ with: { failOn: 'none' }, continueOnError: true })).not.toThrow()
    expect(() => step({ with: { kind: 'secrets', failOn: 'high' } })).not.toThrow()
  })
})

describe('supply chain — reading a scanner report (R2 §12)', () => {
  const report = JSON.stringify({
    Results: [
      {
        Target: 'package-lock.json',
        Vulnerabilities: [
          {
            VulnerabilityID: 'CVE-2024-0001',
            PkgName: 'lodash',
            InstalledVersion: '4.17.20',
            FixedVersion: '4.17.21',
            Severity: 'HIGH',
            Title: 'Prototype pollution',
            PrimaryURL: 'https://example.test/CVE-2024-0001',
          },
          { VulnerabilityID: 'CVE-2024-0002', PkgName: 'tar', Severity: 'CRITICAL', Title: 'Path traversal' },
          { VulnerabilityID: 'CVE-2024-0003', PkgName: 'ms', Severity: 'LOW', Title: 'ReDoS' },
          { VulnerabilityID: 'CVE-2024-0004', PkgName: 'x', Severity: 'NONSENSE', Title: 'Unclassified' },
        ],
      },
      { Target: 'src/config.ts', Secrets: [{ RuleID: 'aws-access-key', Severity: 'CRITICAL', Title: 'AWS key', StartLine: 12 }] },
    ],
  })

  it('counts by severity and names the package and the CVE', () => {
    const summary = parseTrivyReport(report)
    expect(summary).toMatchObject({ critical: 2, high: 1, low: 1, unknown: 1 })
    // worst first, so a clamped list is a list of the worst
    expect(summary.findings[0]!.severity).toBe('critical')
    const lodash = summary.findings.find((f) => f.package === 'lodash')!
    expect(lodash).toMatchObject({ id: 'CVE-2024-0001', version: '4.17.20', fixedVersion: '4.17.21' })
    // a secret finding carries the line it was found on
    expect(summary.findings.find((f) => f.id === 'aws-access-key')!.target).toBe('src/config.ts:12')
  })

  it('a report it cannot read is empty, never a pass', () => {
    // the caller treats an unreadable scan as a failed step; the parser's job is
    // only to not invent findings that were not there
    expect(parseTrivyReport('not json').findings).toEqual([])
    expect(parseTrivyReport('{}').critical).toBe(0)
  })

  it('fails at the configured severity and no lower', () => {
    const summary = parseTrivyReport(report)
    expect(breaches(summary, 'critical')).toBe(2)
    expect(breaches(summary, 'high')).toBe(3)
    expect(breaches(summary, 'medium')).toBe(3)
    // the acceptance case: the same repo passes at `critical` and still records
    expect(breaches(parseTrivyReport(JSON.stringify({ Results: [{ Target: 'x', Vulnerabilities: [{ Severity: 'HIGH' }] }] })), 'critical')).toBe(0)
    // an advisory scan never blocks
    expect(breaches(summary, 'none')).toBe(0)
  })

  it('describes a clean scan as clean rather than as nothing', () => {
    expect(describeScan(parseTrivyReport('{}'))).toBe('no findings')
    expect(describeScan(parseTrivyReport(report))).toContain('2 critical')
  })

  it('rolls scans up for the release, and says null when nothing scanned', () => {
    expect(rollUpScans([])).toBeNull()
    const rows = [
      { critical: 1, high: 2, medium: 0, low: 0, unknown: 0 },
      { critical: 0, high: 1, medium: 3, low: 0, unknown: 1 },
    ] as ScanRunRow[]
    expect(rollUpScans(rows)).toEqual({ critical: 1, high: 3, medium: 3, low: 0, unknown: 1, scans: 2 })
  })
})

describe('supply chain — templates gate for real (R2 §12)', () => {
  const input = (over: Partial<TemplateInput> = {}): TemplateInput => ({
    imageRef: 'registry.test/acme/api:{version}',
    config: { installCommand: 'npm ci' } as TemplateInput['config'],
    detected: { language: 'node', testCommand: 'npm test' } as TemplateInput['detected'],
    environment: 'production',
    branches: ['main'],
    rootDir: '',
    ...over,
  })

  it('enterprise scans dependencies and secrets instead of `npm audit || true`', () => {
    const { definition } = generatePipeline('enterprise', input())
    const audit = definition.jobs.find((j) => j.id === 'audit')!
    expect(audit.steps.filter((s) => s.uses === 'scan').map((s) => s.with?.kind)).toEqual(['dependencies', 'secrets'])
    expect(JSON.stringify(audit.steps)).not.toContain('|| true')
  })

  it('scans the image before it is published, not after', () => {
    const build = generatePipeline('enterprise', input()).definition.jobs.find((j) => j.id === 'build')!
    const uses = build.steps.map((s) => s.uses)
    expect(uses.indexOf('scan')).toBeGreaterThan(uses.indexOf('docker-build'))
    expect(uses.indexOf('scan')).toBeLessThan(uses.indexOf('docker-push'))
  })

  it('still produces a definition the runner schema accepts', () => {
    const { definition } = generatePipeline('enterprise', input({ stagingEnvironment: 'staging' }))
    expect(() => normalizePipelineDef(definition)).not.toThrow()
  })
})

describe('traffic and safety — weighted routing (R3 §27)', () => {
  it('reads the controller off the IngressClasses, and refuses to guess', () => {
    expect(routingFromControllers(['k8s.io/ingress-nginx'])).toBe('ingress-nginx')
    expect(routingFromControllers(['traefik.io/ingress-controller'])).toBe('traefik')
    // an unknown controller is `replicas`, not an assumption — claiming a
    // capability we did not verify is the exact state R3 exists to end
    expect(routingFromControllers(['example.com/some-lb'])).toBe('replicas')
    expect(routingFromControllers([])).toBe('replicas')
  })

  it('derives the canary Ingress by convention, and takes an explicit name over it', () => {
    expect(canaryIngressName({ ingress: 'api' })).toBe('api-canary')
    expect(canaryIngressName({ ingress: 'api', canaryIngress: 'api-preview' })).toBe('api-preview')
    // nothing to derive from is null, so the caller approximates instead of
    // patching an Ingress it invented the name of
    expect(canaryIngressName({})).toBeNull()
  })
})

describe('traffic and safety — canary analysis (R3 §27)', () => {
  const cfg = (over: Record<string, unknown> = {}) => canaryAnalysisSchema.parse(over)
  const obs = (over: Partial<CanaryObservation> = {}): CanaryObservation => ({
    ...emptyObservation(),
    source: 'traces',
    samples: 500,
    ...over,
  })

  it('passes a quiet window that is within every limit', () => {
    const verdict = judge(obs({ errors: 5, errorRatePct: 1, latencyP95Ms: 120 }), null, cfg({ maxLatencyP95Ms: 300 }))
    expect(verdict.outcome).toBe('pass')
    expect(verdict.checks.find((c) => c.name === 'p95 latency')).toMatchObject({ value: 120, limit: 300, ok: true })
  })

  it('fails on error rate with no probe having gone red', () => {
    const verdict = judge(obs({ errors: 60, errorRatePct: 12 }), null, cfg())
    expect(verdict.outcome).toBe('fail')
    expect(verdict.reason).toContain('12%')
    expect(verdict.reason).toContain('5%')
  })

  it('fails on a latency regression against the baseline even when under the ceiling', () => {
    // the case an absolute ceiling misses: 400ms is fine, but it used to be 100ms
    const verdict = judge(
      obs({ latencyP95Ms: 400 }),
      obs({ latencyP95Ms: 100 }),
      cfg({ maxLatencyP95Ms: 1000, maxLatencyIncreasePct: 50 }),
    )
    expect(verdict.outcome).toBe('fail')
    expect(verdict.reason).toContain('300%')
  })

  it('fails on an error-rate rise from an already-imperfect baseline', () => {
    const verdict = judge(
      obs({ errors: 40, errorRatePct: 8 }),
      obs({ errors: 20, errorRatePct: 4 }),
      cfg({ maxErrorRatePct: 10, maxErrorRateIncreasePct: 2 }),
    )
    expect(verdict.outcome).toBe('fail')
  })

  it('is inconclusive below minSamples, and never reads that as healthy', () => {
    expect(judge(obs({ samples: 3 }), null, cfg({ minSamples: 50 })).outcome).toBe('inconclusive')
    // the acceptance case: no traffic at all holds, it does not promote
    const silent = judge(emptyObservation(), null, cfg())
    expect(silent.outcome).toBe('inconclusive')
    expect(silent.reason).toContain('no requests')
  })

  it('ignores a baseline too thin to compare against, rather than failing on it', () => {
    // a service deployed for the first time has no history; that is not a regression
    const verdict = judge(
      obs({ latencyP95Ms: 400 }),
      obs({ samples: 2, latencyP95Ms: 10 }),
      cfg({ maxLatencyP95Ms: 1000, maxLatencyIncreasePct: 10 }),
    )
    expect(verdict.outcome).toBe('pass')
  })

  it('defaults to refusing to promote what it could not verify', () => {
    expect(cfg().onInconclusive).toBe('fail')
    expect(cfg().minSamples).toBe(50)
    // a genuinely low-traffic service opts out on purpose
    expect(cfg({ onInconclusive: 'promote' }).onInconclusive).toBe('promote')
  })
})

describe('traffic and safety — graceful shutdown (R3 §29)', () => {
  it('renders drain into the grace period and a preStop hook', () => {
    const drain = drainSchema.parse({ gracePeriodSeconds: 60, preStopSleepSeconds: 10 })
    const body = deploymentPatchBody('app', 'registry.test/app:abc', undefined, drain)
    const spec = body.spec!.template.spec!
    expect(spec.terminationGracePeriodSeconds).toBe(60)
    expect(spec.containers[0]!.lifecycle?.preStop?.exec?.command).toEqual(['/bin/sh', '-c', 'sleep 10'])
  })

  it('changes nothing at all when drain is not configured', () => {
    const body = deploymentPatchBody('app', 'registry.test/app:abc')
    const spec = body.spec!.template.spec!
    expect(spec.terminationGracePeriodSeconds).toBeUndefined()
    expect(spec.containers[0]!.lifecycle).toBeUndefined()
    // and a zero sleep writes no hook rather than `sleep 0`
    expect(
      deploymentPatchBody('app', 'i', undefined, drainSchema.parse({ preStopSleepSeconds: 0 })).spec!.template.spec!
        .containers[0]!.lifecycle,
    ).toBeUndefined()
  })
})

describe('more deployment targets (R4)', () => {
  it('has a real driver for every target type', () => {
    // the acceptance test for R4: nothing throws "not implemented yet" any more
    for (const type of ['kubernetes', 'ssh', 'docker_swarm', 'vercel', 'railway'] as const) {
      expect(typeof deployDrivers[type].test).toBe('function')
      expect(typeof deployDrivers[type].deploy).toBe('function')
    }
  })

  it('reports honestly that the hosted providers cannot split traffic', async () => {
    // R3's contract: a driver says what it DID. A silent no-op here would put
    // the canary strip back to implying a weight nothing is honouring.
    for (const type of ['vercel', 'railway'] as const) {
      expect(await deployDrivers[type].probeTrafficRouting!({} as never, {})).toBe('none')
      const logged: string[] = []
      const shift = await deployDrivers[type].setTrafficWeight!(
        { log: (_s: string, line: string) => logged.push(line) } as never,
        30,
      )
      expect(shift).toMatchObject({ weightPct: 30, routing: 'none', honored: false })
      expect(logged[0]).toContain('30%')
    }
  })

  it('swarm approximates by task count and says so', async () => {
    // no canaryService configured: it must not silently claim to have shifted
    const logged: string[] = []
    const shift = await deployDrivers.docker_swarm.setTrafficWeight!(
      { service: { deployConfig: {} }, log: (_s: string, line: string) => logged.push(line) } as never,
      40,
    )
    expect(shift).toMatchObject({ routing: 'replicas', honored: false })
    expect(String((shift as { detail: string }).detail)).toContain('nothing to scale')
    expect(await deployDrivers.docker_swarm.probeTrafficRouting!({} as never, {})).toBe('replicas')
  })

  it('sends a Vercel preview for anything that is not production', () => {
    // preview IS the model: the deployment that gets aliased later
    expect(vercelTargetFor('production', null)).toBe('production')
    expect(vercelTargetFor('staging', null)).toBeNull()
    expect(vercelTargetFor('dev', null)).toBeNull()
    expect(vercelTargetFor('staging', 'staging')).toBe('staging')
  })

  it('edits the existing swarm spec rather than replacing it', () => {
    // swarm's update endpoint replaces the WHOLE spec — anything not carried
    // forward is deleted, which for a real service means its networks and mounts
    const current = {
      Name: 'api',
      Networks: [{ Target: 'app-net' }],
      TaskTemplate: {
        Placement: { Constraints: ['node.role==worker'] },
        ContainerSpec: { Image: 'registry.test/api:old', Env: ['LOG_LEVEL=info'], Mounts: [{ Source: 'data' }] },
      },
    }
    const next = swarmUpdateSpec(current, 'registry.test/api:new', {
      labels: { 'ibrahim.app_id': 'app-1' },
      env: { OTEL_SERVICE_NAME: 'api', LOG_LEVEL: 'debug' },
    })
    expect(next.Networks).toEqual([{ Target: 'app-net' }])
    expect(next.TaskTemplate!.Placement).toEqual({ Constraints: ['node.role==worker'] })
    expect(next.TaskTemplate!.ContainerSpec!.Image).toBe('registry.test/api:new')
    expect((next.TaskTemplate!.ContainerSpec as Record<string, unknown>).Mounts).toEqual([{ Source: 'data' }])
    expect(next.TaskTemplate!.ContainerSpec!.Labels).toMatchObject({ 'ibrahim.app_id': 'app-1' })
    // identity env merges by NAME — a variable the service already declares wins
    expect(next.TaskTemplate!.ContainerSpec!.Env).toEqual(['LOG_LEVEL=info', 'OTEL_SERVICE_NAME=api'])
  })

  it('renders the drain grace period into swarm nanoseconds', () => {
    const next = swarmUpdateSpec({ TaskTemplate: { ContainerSpec: {} } }, 'i', undefined, {
      gracePeriodSeconds: 45,
      preStopSleepSeconds: 5,
    })
    expect(next.TaskTemplate!.ContainerSpec!.StopGracePeriod).toBe(45_000_000_000)
  })

  it('refuses a half-configured swarm TLS client up front', () => {
    // the failure that costs an afternoon: docker refuses the connection with an
    // error that names neither TLS nor which file is missing
    expect(() => validateTargetInput('docker_swarm', { host: 'swarm.test' }, { dockerCert: 'x' }, true)).toThrow()
    expect(() =>
      validateTargetInput('docker_swarm', { host: 'swarm.test' }, { dockerCa: 'a', dockerCert: 'b', dockerKey: 'c' }, true),
    ).not.toThrow()
    // no TLS at all is a legitimate (plain-http) swarm
    expect(() => validateTargetInput('docker_swarm', { host: 'swarm.test' }, {}, true)).not.toThrow()
    expect(() => validateTargetInput('docker_swarm', {}, {}, true)).toThrow()
  })
})

describe('release versions (§22)', () => {
  it('names a release by the same 12 chars `{version}` expands to', () => {
    // this MUST match expandStepTemplates' `{version}` — the deploy config's
    // image reference is templated with it, so a divergence would make a
    // promotion pull a tag that was never pushed
    const sha = 'abc123def4567890abcdef'
    expect(defaultVersion(sha)).toBe('abc123def456')
    expect(expandStepTemplates({ tags: 'reg/app:{version}' }, { sha, branch: 'main' })).toEqual({
      tags: `reg/app:${defaultVersion(sha)}`,
    })
  })
})


// ---- container-backed halves (skipped when the local docker daemon is down) -------

describe('reading reports out of a job container (§17)', () => {
  let dockerUp = false
  const created: Array<{ remove: (o?: unknown) => Promise<unknown> }> = []

  beforeAll(async () => {
    dockerUp = await docker()
      .ping()
      .then(() => true)
      .catch(() => false)
    if (dockerUp) await ensureImage('alpine:3')
  }, 120_000)

  afterAll(async () => {
    for (const c of created) await c.remove({ force: true }).catch(() => {})
  })

  /** An idle alpine with two report files written into the workspace. */
  async function containerWithReports() {
    const container = await docker().createContainer({
      Image: 'alpine:3',
      Cmd: [
        '/bin/sh',
        '-c',
        'mkdir -p /workspace/target/surefire-reports && ' +
          `printf '%s' '<testsuite name="A" time="1"><testcase name="ok"/></testsuite>' > /workspace/target/surefire-reports/TEST-A.xml && ` +
          `printf '%s' '<testsuite name="B" time="1"><testcase name="bad"><failure message="boom"/></testcase></testsuite>' > /workspace/target/surefire-reports/TEST-B.xml && ` +
          `printf '%s' 'not a report' > /workspace/target/surefire-reports/notes.txt && ` +
          'tail -f /dev/null',
      ],
      WorkingDir: '/workspace',
    })
    created.push(container as never)
    await container.start()
    // the shell writes before it idles; give it a beat rather than racing the tar
    await new Promise((r) => setTimeout(r, 500))
    return container
  }

  it('tars the report directory back, matches the glob and sums the files', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    const container = await containerWithReports()
    const { summary, files } = await collectTestReport(
      container,
      { path: 'target/surefire-reports/*.xml', format: 'junit', failOnError: true, allowMissing: false },
      () => {},
    )
    // the .txt in the same directory is read past, not parsed
    expect(files.sort()).toEqual([
      'target/surefire-reports/TEST-A.xml',
      'target/surefire-reports/TEST-B.xml',
    ])
    expect(summary).toMatchObject({ total: 2, passed: 1, failed: 1 })
    expect(summary.failures[0]).toMatchObject({ name: 'bad' })
  }, 120_000)

  it('fetches a concrete path directly instead of tarring the whole workspace', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    const container = await containerWithReports()
    const { summary, files } = await collectTestReport(
      container,
      {
        path: 'target/surefire-reports/TEST-B.xml',
        format: 'junit',
        failOnError: true,
        allowMissing: false,
      },
      () => {},
    )
    expect(files).toEqual(['target/surefire-reports/TEST-B.xml'])
    expect(summary).toMatchObject({ total: 1, failed: 1 })
  }, 120_000)

  it('reports "no files" for a directory that does not exist rather than throwing', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    const container = await containerWithReports()
    const { files, summary } = await collectTestReport(
      container,
      { path: 'build/test-results/**/*.xml', format: 'junit', failOnError: true, allowMissing: false },
      () => {},
    )
    expect(files).toEqual([])
    expect(summary.total).toBe(0)
  }, 120_000)
})

describe('job services (§18)', () => {
  let dockerUp = false

  beforeAll(async () => {
    dockerUp = await docker()
      .ping()
      .then(() => true)
      .catch(() => false)
    if (dockerUp) await ensureImage('alpine:3')
  }, 120_000)

  it('starts a sidecar on its own network and tears it down again', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    const services = await startJobServices({
      services: [
        {
          id: 'sidecar',
          image: 'alpine:3',
          env: { GREETING: 'hi' },
          ports: [6379],
          command: ['/bin/sh', '-c', 'echo ready-now && tail -f /dev/null'],
          ready: { logContains: 'ready-now', timeoutSeconds: 30 },
        },
      ],
      runId: '01a04300-0000-7000-8000-00000000dead',
      jobId: 'test',
      labels: { 'ibrahim.test': 'plan11' },
      onLog: () => {},
    })
    try {
      expect(services.networkName).toMatch(/^ibrahim-ci-/)
      expect(services.containers.size).toBe(1)
      // the job container learns where to reach it
      expect(services.env).toContain('SIDECAR_HOST=sidecar')
      expect(services.env).toContain('SIDECAR_PORT=6379')
    } finally {
      await services.stop()
    }
    // the network must not survive the job
    await expect(docker().getNetwork(services.networkName!).inspect()).rejects.toThrow()
  }, 180_000)

  it('fails the job when a sidecar never becomes ready, and leaves nothing behind', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    await expect(
      startJobServices({
        services: [
          {
            id: 'never',
            image: 'alpine:3',
            env: {},
            ports: [],
            command: ['/bin/sh', '-c', 'tail -f /dev/null'],
            ready: { logContains: 'this never appears', timeoutSeconds: 3 },
          },
        ],
        runId: '01a04300-0000-7000-8000-00000000beef',
        jobId: 'test',
        labels: { 'ibrahim.test': 'plan11' },
        onLog: () => {},
      }),
    ).rejects.toThrow(/not ready/)
  }, 180_000)
})

describe('first deploy into an empty target', () => {
  it('builds a Deployment the image patch can then own', () => {
    const body = newDeploymentBody('checkout', 'apps', 'checkout', 'registry.test/checkout:v1', {
      port: 8080,
      imagePullSecret: 'ibrahim-registry',
      identity: { labels: { 'ibrahim.app-id': 'app-1' }, env: { IBRAHIM_APP_ID: 'app-1' } },
    })
    const selector = body.spec!.selector.matchLabels!
    // the selector is immutable, so the identity must NOT be in it — a redeploy
    // rewrites those labels and an immutable field cannot follow
    expect(selector['app.kubernetes.io/name']).toBe('checkout')
    expect(selector['ibrahim.app-id']).toBeUndefined()
    expect(body.spec!.template.metadata!.labels!['ibrahim.app-id']).toBe('app-1')

    const container = body.spec!.template.spec!.containers[0]!
    expect(container.image).toBe('registry.test/checkout:v1')
    expect(container.ports?.[0]?.containerPort).toBe(8080)
    expect(container.readinessProbe?.tcpSocket?.port).toBe(8080)
    expect(body.spec!.template.spec!.imagePullSecrets?.[0]?.name).toBe('ibrahim-registry')
    expect(body.spec!.replicas).toBe(1)
  })

  it('writes no probe and no port when the port was never detected', () => {
    const container = newDeploymentBody('worker', 'apps', 'worker', 'i', {}).spec!.template.spec!.containers[0]!
    // a queue worker listens on nothing; a readiness probe against a made-up
    // port would fail a healthy rollout
    expect(container.ports).toBeUndefined()
    expect(container.readinessProbe).toBeUndefined()
  })

  it('provisions a swarm target with the config the swarm driver actually reads', () => {
    const app = { slug: 'checkout' } as never
    const cfg = deployConfigFor('docker_swarm', app, 'registry.test/checkout', { port: 8080 }, 'default')
    // the driver requires { service, image } and threw on the ssh shape this
    // used to write, so an app on a swarm target could never deploy
    expect(cfg.service).toBe('checkout')
    expect(cfg.image).toBe('registry.test/checkout:{version}')
    expect(cfg.publishPort).toBe(8080)
    expect(cfg.deployScript).toBeUndefined()
  })

  it('provisions the hosted providers with WHERE to deploy, not a shell script', () => {
    const app = { slug: 'checkout' } as never
    // Vercel builds the repository itself and Railway points a service it owns
    // at a reference — neither runs the image, so neither reads a script
    const vercel = deployConfigFor('vercel', app, 'r/c', {}, 'default', { project: 'acme-web', teamId: 'team_1' })
    expect(vercel).toEqual({ project: 'acme-web', teamId: 'team_1' })

    const railway = deployConfigFor('railway', app, 'registry.test/checkout', {}, 'default', {
      serviceId: 'svc_1',
      environmentId: 'env_1',
    })
    expect(railway.serviceId).toBe('svc_1')
    expect(railway.environmentId).toBe('env_1')
    expect(railway.image).toBe('registry.test/checkout:{version}')
    expect(railway.deployScript).toBeUndefined()
  })

  it('falls back to the app slug for a vercel project, and omits ids nobody supplied', () => {
    const app = { slug: 'checkout' } as never
    expect(deployConfigFor('vercel', app, 'r/c', {}, 'default').project).toBe('checkout')
    // an id we do not have is left out rather than invented — the driver's own
    // message then names exactly what is missing
    expect(deployConfigFor('railway', app, 'r/c', {}, 'default').serviceId).toBeUndefined()
  })

  it('still gives ssh and agent targets a shell script, and kubernetes a deployment', () => {
    const app = { slug: 'checkout' } as never
    expect(deployConfigFor('ssh', app, 'r/c', { port: 3000 }, 'default').deployScript).toContain('docker run -d')
    expect(deployConfigFor('agent', app, 'r/c', { port: 3000 }, 'default').deployScript).toContain('docker run -d')
    expect(deployConfigFor('kubernetes', app, 'r/c', { port: 3000 }, 'apps').deployment).toBe('checkout')
  })
})

describe('deploying without a container (script targets)', () => {
  const one = { name: 'bundle', url: 'https://s3.test/bundle.tgz?sig=abc', sha256: 'aa', sizeBytes: 12 }

  it('gives a script the one artifact by name, url and checksum', () => {
    const env = artifactEnv([one])
    expect(env.IBRAHIM_ARTIFACT_NAME).toBe('bundle')
    expect(env.IBRAHIM_ARTIFACT_URL).toBe(one.url)
    expect(env.IBRAHIM_ARTIFACT_SHA256).toBe('aa')
    // the complete answer is always there too, so one script shape works for both
    expect(JSON.parse(env.IBRAHIM_ARTIFACTS!)).toEqual([one])
  })

  it('refuses to name "the" artifact when a build produced several', () => {
    const env = artifactEnv([one, { ...one, name: 'assets' }])
    // picking the first would silently deploy whichever one was uploaded first
    expect(env.IBRAHIM_ARTIFACT_URL).toBeUndefined()
    expect(env.IBRAHIM_ARTIFACT_NAME).toBeUndefined()
    expect(JSON.parse(env.IBRAHIM_ARTIFACTS!)).toHaveLength(2)
  })

  it('exports nothing at all when the release uploaded no artifacts', () => {
    // a container deploy does not care, so an absent artifact is not an error
    expect(artifactEnv(undefined)).toEqual({})
    expect(artifactEnv([])).toEqual({})
  })
})
