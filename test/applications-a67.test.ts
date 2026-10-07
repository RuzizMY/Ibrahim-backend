import { describe, expect, it } from 'vitest'
import { cpuToMillicores, memoryToBytes } from '../src/modules/applications/metrics.js'
import {
  diffPipelines,
  generatePipeline,
  PIPELINE_TEMPLATES,
  TEMPLATE_COPY,
  type TemplateInput,
} from '../src/modules/applications/templates.js'
import { pipelineDefSchema, validateDag } from '../src/modules/pipelines/schemas.js'

/**
 * PLAN_6 A6 + A7 acceptance for the parts that must hold without a cluster: the
 * quantity parsing every runtime gauge depends on, and the four templates —
 * which must produce definitions the SHIPPED runner accepts, or the builder is
 * an editor for pipelines that cannot run.
 */

const input: TemplateInput = {
  imageRef: 'registry.example.com/ws-1/checkout:{version}',
  config: {
    installCommand: 'npm ci',
    buildCommand: 'npm run build',
    startCommand: 'node server.js',
    port: 3000,
    rootDir: '',
  },
  detected: { language: 'node', testCommand: 'npm test', nodeVersion: '20' },
  environment: 'production',
  branches: ['main'],
  rootDir: '',
}

describe('metric quantities', () => {
  it('parses every CPU unit kubernetes reports into millicores', () => {
    expect(cpuToMillicores('250m')).toBe(250)
    expect(cpuToMillicores('1')).toBe(1000)
    expect(cpuToMillicores('1500000n')).toBe(1.5)
    expect(cpuToMillicores('2500u')).toBe(2.5)
    // an unparseable quantity is 0, never NaN — NaN would poison the whole sum
    expect(cpuToMillicores('garbage')).toBe(0)
  })

  it('parses binary and decimal memory suffixes into bytes', () => {
    expect(memoryToBytes('512Mi')).toBe(512 * 1024 * 1024)
    expect(memoryToBytes('1Gi')).toBe(1024 ** 3)
    expect(memoryToBytes('1000')).toBe(1000)
    expect(memoryToBytes('1M')).toBe(1e6)
    expect(memoryToBytes('nonsense')).toBe(0)
  })
})

describe('pipeline templates (§11)', () => {
  it('every template produces a definition the shipped runner accepts', () => {
    for (const template of PIPELINE_TEMPLATES) {
      const { definition } = generatePipeline(template, { ...input, stagingEnvironment: 'staging' })
      const parsed = pipelineDefSchema.parse(definition)
      expect(() => validateDag(parsed), template).not.toThrow()
      // a template that never deploys is not a deploy template
      const deploys = parsed.jobs.flatMap((j) => j.steps).filter((s) => s.uses === 'deploy')
      expect(deploys.length, template).toBeGreaterThan(0)
    }
  })

  it('every template has copy a non-DevOps user can choose between', () => {
    for (const template of PIPELINE_TEMPLATES) {
      expect(TEMPLATE_COPY[template].title.length).toBeGreaterThan(0)
      expect(TEMPLATE_COPY[template].summary.length).toBeGreaterThan(0)
      expect(TEMPLATE_COPY[template].audience.length).toBeGreaterThan(0)
    }
  })

  it('simple is one job; automatic splits tests into their own', () => {
    const simple = generatePipeline('simple', input).definition
    expect(simple.jobs).toHaveLength(1)
    expect(simple.jobs[0]!.steps.some((s) => s.name === 'Run tests')).toBe(true)

    const automatic = generatePipeline('automatic', input).definition
    expect(automatic.jobs.map((j) => j.id)).toEqual(['test', 'build'])
    // the build must WAIT for the test job, otherwise splitting them changed nothing
    expect(automatic.jobs.find((j) => j.id === 'build')!.needs).toEqual(['test'])
  })

  it('safe keeps the pipeline shape and moves the gate onto the environment', () => {
    const automatic = generatePipeline('automatic', input)
    const safe = generatePipeline('safe', input)
    expect(safe.definition).toEqual(automatic.definition)
    expect(automatic.environment.requiresApproval).toBe(false)
    // the whole difference between Automatic and Safe — a human before the release
    expect(safe.environment.requiresApproval).toBe(true)
  })

  it('enterprise runs quality jobs in parallel and promotes through staging', () => {
    const { definition, environment } = generatePipeline('enterprise', { ...input, stagingEnvironment: 'staging' })
    const ids = definition.jobs.map((j) => j.id)
    expect(ids).toContain('lint')
    expect(ids).toContain('audit')
    expect(ids).toContain('release-staging')
    // lint/test/audit have no dependencies on each other — that is the parallelism
    for (const id of ['test', 'lint', 'audit']) {
      expect(definition.jobs.find((j) => j.id === id)!.needs).toEqual([])
    }
    expect(definition.jobs.find((j) => j.id === 'release')!.needs).toEqual(['release-staging'])
    expect(environment.requiresApproval).toBe(true)
  })

  it('a Java app builds on a JDK image and is never asked for an npm lint', () => {
    const java = {
      ...input,
      config: { buildCommand: 'mvn -B package -DskipTests', startCommand: 'java -jar target/quarkus-app/quarkus-run.jar', port: 8080 },
      detected: { language: 'java', framework: 'quarkus-maven', testCommand: 'mvn -B test' },
    } as typeof input
    const { definition } = generatePipeline('enterprise', java)
    // no wrapper in the commands, so the image has to bring Maven itself
    expect(new Set(definition.jobs.map((j) => j.runsOn))).toEqual(new Set(['maven-21']))
    const runs = definition.jobs.flatMap((j) => j.steps).map((s) => s.run ?? '')
    expect(runs.some((r) => r.includes('npm'))).toBe(false)
    expect(runs).toContain('mvn -B test')
    expect(runs.find((r) => r.includes('IBRAHIM_EOF'))).toContain('CMD exec java -jar target/quarkus-app/quarkus-run.jar')
  })

  it('smoke-tests the health endpoint an application is known to serve', () => {
    const staged = { ...input, stagingEnvironment: 'staging', stagingUrl: 'https://staging.example.test' }
    const probe = (over: Partial<typeof input>) =>
      generatePipeline('enterprise', { ...staged, ...over })
        .definition.jobs.find((j) => j.id === 'release-staging')!
        .steps.find((s) => s.uses === 'http-test')!.with as { waitFor: { path: string }; requests: { path: string }[] }

    const known = probe({ detected: { ...input.detected, healthPath: '/q/health/ready' } })
    expect(known.waitFor.path).toBe('/q/health/ready')
    // an API has no home page — the health endpoint is what gets asserted
    expect(known.requests.map((r) => r.path)).toEqual(['/q/health/ready'])
    // the reviewed config outranks detection
    expect(probe({ config: { ...input.config, healthPath: '/ready' } }).waitFor.path).toBe('/ready')
    // nothing known: exactly what it always was
    expect(probe({}).waitFor.path).toBe('/health')
    expect(probe({}).requests.map((r) => r.path)).toEqual(['/'])
  })

  it('a repo with a Dockerfile is not rebuilt inside the job container', () => {
    const { definition } = generatePipeline('simple', {
      ...input,
      detected: { ...input.detected, dockerfilePath: 'Dockerfile' },
    })
    const names = definition.jobs[0]!.steps.map((s) => s.name)
    expect(names).not.toContain('Install dependencies')
    expect(names).not.toContain('Prepare container image')
    expect(definition.jobs[0]!.steps.some((s) => s.uses === 'docker-build')).toBe(true)
  })

  it('diffs a switch so the user sees what changes before it is applied', () => {
    const before = generatePipeline('simple', input).definition
    const after = generatePipeline('enterprise', { ...input, stagingEnvironment: 'staging' }).definition
    const diff = diffPipelines(before, after)
    expect(diff.addedJobs).toContain('Test')
    expect(diff.addedJobs).toContain('Security scan')
    expect(diff.addedJobs.length).toBeGreaterThan(0)
  })

  it('reports no job churn when the template is unchanged', () => {
    const definition = generatePipeline('automatic', input).definition
    const diff = diffPipelines(definition, generatePipeline('automatic', input).definition)
    expect(diff.addedJobs).toEqual([])
    expect(diff.removedJobs).toEqual([])
    expect(diff.changedJobs).toEqual([])
  })
})
