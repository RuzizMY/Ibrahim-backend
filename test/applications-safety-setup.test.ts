import { describe, expect, it } from 'vitest'
import { planScan, planTests, pipelineCarries, type Ctx } from '../src/modules/applications/safety-setup.js'
import { normalizePipelineDef, validateDag, type PipelineDef } from '../src/modules/pipelines/schemas.js'

/**
 * Release readiness setup — the planners behind "Set up" on the overview's Tests and
 * Security gate rows. Pure: a stored pipeline in, the edited pipeline + its sentences
 * out. Every edited pipeline must still pass the normalizer and the DAG check, because
 * apply writes it through the same path the canvas save uses.
 */

const def = (raw: unknown): PipelineDef => normalizePipelineDef(raw)

const ctx = (over: Partial<Ctx> & { files?: Record<string, string> } = {}): Ctx => ({
  app: {} as Ctx['app'],
  cfg: {},
  detected: {},
  rootDir: '',
  readFile: async (path) => over.files?.[path] ?? null,
  ...over,
})

const steps = (d: PipelineDef, job = 0) => d.jobs[job]!.steps
const valid = (d: PipelineDef) => {
  const again = normalizePipelineDef(d)
  validateDag(again)
  return again
}

const imagePipeline = () =>
  def({
    jobs: [
      {
        id: 'build',
        steps: [
          { uses: 'checkout', name: 'Get the code' },
          { name: 'Install dependencies', run: 'npm ci' },
          { name: 'Run tests', run: 'npm test' },
          { uses: 'docker-build', name: 'Package', with: { tags: 'shop:{version}' } },
          { uses: 'docker-push', name: 'Publish', with: { tags: 'shop:{version}' } },
        ],
      },
      { id: 'ship', needs: ['build'], steps: [{ uses: 'deploy', with: { environment: 'production' } }] },
    ],
  })

describe('security scan setup', () => {
  it('scans the image between build and push, and the checkout for dependencies and secrets', () => {
    const out = planScan(imagePipeline(), 'high')
    if (out === 'already') throw new Error('expected a change')
    const uses = steps(out.def).map((s) => `${s.uses ?? 'run'}${s.with?.kind ? `:${s.with.kind}` : ''}`)
    expect(uses).toEqual(['checkout', 'scan:dependencies', 'scan:secrets', 'run', 'run', 'docker-build', 'scan:container', 'docker-push'])
    expect(steps(out.def).filter((s) => s.uses === 'scan').every((s) => s.with?.failOn === 'high')).toBe(true)
    expect(out.sentences.join(' ')).toMatch(/before it is published/)
    valid(out.def)
  })

  it('"only warn me" is failOn none, and says it never stops a release', () => {
    const out = planScan(imagePipeline(), 'warn')
    if (out === 'already') throw new Error('expected a change')
    expect(steps(out.def).filter((s) => s.uses === 'scan').map((s) => s.with?.failOn)).toEqual(['none', 'none', 'none'])
    expect(out.notes).toEqual(['If the scanner itself cannot run, the build carries on without a report rather than stopping.'])
    expect(out.sentences.at(-1)).toMatch(/never stops/)
  })

  it('is already done at the same level, and only changes strictness at another', () => {
    const first = planScan(imagePipeline(), 'critical')
    if (first === 'already') throw new Error('expected a change')
    expect(planScan(first.def, 'critical')).toBe('already')
    const stricter = planScan(first.def, 'high')
    if (stricter === 'already') throw new Error('expected a change')
    expect(steps(stricter.def).filter((s) => s.uses === 'scan')).toHaveLength(3)
    expect(steps(stricter.def).filter((s) => s.uses === 'scan').every((s) => s.with?.failOn === 'high')).toBe(true)
  })

  it('a host-run app is scanned as code, before the release is published', () => {
    const out = planScan(
      def({
        jobs: [
          {
            id: 'build',
            steps: [
              { uses: 'checkout' },
              { run: 'npm ci' },
              { uses: 'upload-artifact', with: { name: 'release', path: '.' } },
            ],
          },
        ],
      }),
      'critical',
    )
    if (out === 'already') throw new Error('expected a change')
    const uses = steps(out.def).map((s) => `${s.uses ?? 'run'}${s.with?.kind ? `:${s.with.kind}` : ''}`)
    expect(uses).toEqual(['checkout', 'scan:dependencies', 'scan:secrets', 'run', 'scan:filesystem', 'upload-artifact'])
    valid(out.def)
  })
})

describe('tests setup', () => {
  it('keeps the results after an existing test step, asking vitest (behind npm test) for JUnit', async () => {
    const out = await planTests(ctx({ files: { 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }) } }), imagePipeline())
    if (typeof out === 'string') throw new Error(out)
    const s = steps(out.def)
    const at = s.findIndex((x) => x.uses === 'test-report')
    expect(s[at - 1]!.run).toBe('npm test -- --reporter=default --reporter=junit --outputFile.junit=junit.xml')
    expect(s[at]).toMatchObject({ always: true, with: { path: 'junit.xml' } })
    expect(out.repoChange).toBeNull()
    valid(out.def)
  })

  it('pytest gets --junitxml; go test runs through gotestsum; a cd prefix is kept', async () => {
    const py = await planTests(ctx({ rootDir: 'api' }), def({ jobs: [{ id: 'b', steps: [{ uses: 'checkout' }, { run: 'cd api && pytest -q' }] }] }))
    if (typeof py === 'string') throw new Error(py)
    expect(steps(py.def)[1]!.run).toBe('cd api && pytest -q --junitxml=junit.xml')
    const go = await planTests(ctx(), def({ jobs: [{ id: 'b', steps: [{ uses: 'checkout' }, { run: 'go test ./...' }] }] }))
    if (typeof go === 'string') throw new Error(go)
    expect(steps(go.def)[1]!.run).toBe('go run gotest.tools/gotestsum@v1.12.0 --junitfile junit.xml -- ./...')
  })

  it('jest without jest-junit: the command is left alone, the report may be missing, and the repo change is named', async () => {
    const out = await planTests(
      ctx({ files: { 'package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '29' } }) } }),
      imagePipeline(),
    )
    if (typeof out === 'string') throw new Error(out)
    const s = steps(out.def)
    expect(s.find((x) => x.name === 'Run tests')!.run).toBe('npm test')
    expect(s.find((x) => x.uses === 'test-report')!.with).toMatchObject({ allowMissing: true })
    expect(out.repoChange?.command).toBe('npm install --save-dev jest-junit')
  })

  it('jest with jest-junit installed gets the reporters', async () => {
    const out = await planTests(
      ctx({ files: { 'package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { 'jest-junit': '16' } }) } }),
      imagePipeline(),
    )
    if (typeof out === 'string') throw new Error(out)
    expect(steps(out.def).find((x) => x.name === 'Run tests')!.run).toBe('npm test -- --reporters=default --reporters=jest-junit')
  })

  it('a chained command is never rewritten', async () => {
    const out = await planTests(ctx(), def({ jobs: [{ id: 'b', steps: [{ uses: 'checkout' }, { run: 'pytest && echo done' }] }] }))
    if (typeof out === 'string') throw new Error(out)
    expect(steps(out.def)[1]!.run).toBe('pytest && echo done')
    expect(steps(out.def)[2]!.with).toMatchObject({ allowMissing: true })
    expect(out.notes[0]).toMatch(/could not tell/)
  })

  it('a Dockerfile-owned build gets a Test stage that the build waits for', async () => {
    const out = await planTests(
      ctx({ cfg: { installCommand: 'npm ci' }, detected: { testCommand: 'npx vitest run' } }),
      def({
        jobs: [
          {
            id: 'build',
            steps: [{ uses: 'checkout' }, { uses: 'docker-build', with: { tags: 'x' } }, { uses: 'docker-push', with: { tags: 'x' } }],
          },
        ],
      }),
    )
    if (typeof out === 'string') throw new Error(out)
    const d = valid(out.def)
    expect(d.jobs.map((j) => j.id)).toEqual(['test', 'build'])
    expect(d.jobs[1]!.needs).toEqual(['test'])
    expect(d.jobs[0]!.steps.map((s) => s.uses ?? s.run)).toEqual([
      'checkout',
      'npm ci',
      'npx vitest run --reporter=default --reporter=junit --outputFile.junit=junit.xml',
      'test-report',
    ])
    expect(out.sentences[1]).toMatch(/wait for it/)
  })

  it('no test step and no test command is "no tests", never a green check over nothing', async () => {
    expect(await planTests(ctx(), def({ jobs: [{ id: 'b', steps: [{ uses: 'checkout' }, { run: 'npm run build' }] }] }))).toBe('no_tests')
  })

  it('a pipeline that already keeps results is already done', async () => {
    const first = await planTests(ctx(), imagePipeline())
    if (typeof first === 'string') throw new Error(first)
    expect(await planTests(ctx(), first.def)).toBe('already')
    expect(pipelineCarries(first.def)).toEqual({ tests: true, scan: false, scanGate: null })
  })
})

describe('load test after every staging deploy', () => {
  const twoStage = () =>
    def({
      jobs: [
        { id: 'build', steps: [{ uses: 'checkout' }, { uses: 'docker-build', with: { tags: 'x' } }, { uses: 'docker-push', with: { tags: 'x' } }] },
        { id: 'staging', needs: ['build'], steps: [{ uses: 'deploy', with: { environment: 'staging' } }] },
        { id: 'production', needs: ['staging'], steps: [{ uses: 'deploy', with: { environment: 'production' } }] },
      ],
    })
  const test = { id: '3f0c2b3a-4d6e-4f7a-8b9c-0d1e2f3a4b5c', name: 'Shop — everyday traffic' }

  it('runs the test right after the staging deploy, by id, so production waits for it', async () => {
    const { addLoadTestGate } = await import('../src/modules/applications/loadtest-setup.js')
    const out = addLoadTestGate(twoStage(), 'staging', test)
    if (typeof out === 'string') throw new Error(out)
    const d = valid(out)
    expect(d.jobs[1]!.steps.map((s) => s.uses)).toEqual(['deploy', 'load-test'])
    expect(d.jobs[1]!.steps[1]!.with).toEqual({ test: test.id })
    expect(d.jobs[2]!.steps.map((s) => s.uses)).toEqual(['deploy'])
    expect(addLoadTestGate(d, 'staging', test)).toBe('already')
  })

  it('says so when nothing deploys to that environment', async () => {
    const { addLoadTestGate } = await import('../src/modules/applications/loadtest-setup.js')
    expect(addLoadTestGate(twoStage(), 'dev', test)).toBe('no_deploy')
  })
})

describe('phase 3 — report first, block once builds are clean', () => {
  it('gives every non-enterprise template an advisory scan that cannot stop a release', async () => {
    const { generatePipeline } = await import('../src/modules/applications/templates.js')
    const input = {
      imageRef: 'registry.example.com/ws/app:{version}',
      config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand: 'node server.js', port: 3000 },
      detected: { language: 'javascript', framework: 'express' },
      environment: 'production',
      branches: ['main'],
      rootDir: '',
    }
    for (const t of ['simple', 'automatic', 'safe'] as const) {
      const d = valid(def(generatePipeline(t, input).definition))
      const all = d.jobs.flatMap((j) => j.steps)
      const scan = all.find((s) => s.uses === 'scan')!
      expect(scan.with).toMatchObject({ kind: 'container', failOn: 'none' })
      expect(scan.continueOnError).toBe(true)
      const at = all.indexOf(scan)
      expect(all[at - 1]!.uses).toBe('docker-build')
      expect(all[at + 1]!.uses).toBe('docker-push')
      expect(pipelineCarries(d)).toMatchObject({ scan: true, scanGate: 'none' })
    }
    const ent = valid(def(generatePipeline('enterprise', input).definition))
    expect(pipelineCarries(ent)?.scanGate).toBe('critical')
    expect(ent.jobs.flatMap((j) => j.steps).filter((s) => s.uses === 'scan').every((s) => !s.continueOnError)).toBe(true)
  })

  it('a host-run app scans the code before it is published, also advisory', async () => {
    const { generatePipeline } = await import('../src/modules/applications/templates.js')
    const d = valid(
      def(
        generatePipeline('simple', {
          imageRef: '',
          config: { installCommand: 'npm ci', startCommand: 'node server.js', port: 3000 },
          detected: { language: 'javascript' },
          environment: 'production',
          branches: ['main'],
          rootDir: '',
          runtime: 'script',
        }).definition,
      ),
    )
    const s = steps(d).map((x) => x.uses ?? '')
    expect(s.indexOf('scan')).toBe(s.indexOf('upload-artifact') - 1)
    expect(steps(d)[s.indexOf('scan')]!.with).toMatchObject({ kind: 'filesystem', failOn: 'none' })
  })

  it('makes an "only warn me" scan tolerate a scanner outage, and blocking undoes that', () => {
    const warn = planScan(imagePipeline(), 'warn')
    if (warn === 'already') throw new Error('expected a change')
    const d = valid(warn.def)
    expect(d.jobs[0]!.steps.filter((s) => s.uses === 'scan').every((s) => s.continueOnError)).toBe(true)
    const block = planScan(d, 'high')
    if (block === 'already') throw new Error('expected a change')
    const b = valid(block.def)
    expect(b.jobs[0]!.steps.filter((s) => s.uses === 'scan').every((s) => !s.continueOnError && s.with?.failOn === 'high')).toBe(true)
    expect(pipelineCarries(b)?.scanGate).toBe('high')
  })

  it('suggests blocking only after enough clean builds', async () => {
    const { suggestScanLevel, READINESS_MIN_BUILDS } = await import('../src/modules/applications/safety-setup.js')
    const clean = { critical: 0, high: 0 }
    expect(suggestScanLevel('none', [clean, clean]).suggest).toBeNull()
    expect(suggestScanLevel('none', [clean, clean]).sentence).toContain(`${READINESS_MIN_BUILDS} scanned builds`)
    expect(suggestScanLevel('none', [clean, clean, clean]).suggest).toBe('high')
    // high findings but never critical → block on critical only
    const r = suggestScanLevel('none', [clean, { critical: 0, high: 2 }, clean])
    expect(r.suggest).toBe('critical')
    expect(r.withHigh).toBe(1)
    // a critical in the window → nothing suggested, and the sentence says why
    const c = suggestScanLevel('none', [clean, { critical: 1, high: 0 }, clean])
    expect(c.suggest).toBeNull()
    expect(c.sentence).toContain('fix those')
    // already blocking on critical: tighten only when clean of high too
    expect(suggestScanLevel('critical', [clean, clean, clean]).suggest).toBe('high')
    expect(suggestScanLevel('critical', [clean, { critical: 0, high: 1 }, clean]).suggest).toBeNull()
    // already strict, or not scanning at all: nothing to say
    expect(suggestScanLevel('high', [clean, clean, clean]).suggest).toBeNull()
    expect(suggestScanLevel(null, [clean, clean, clean]).sentence).toBeNull()
  })
})
