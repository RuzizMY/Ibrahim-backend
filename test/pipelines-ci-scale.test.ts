import { describe, expect, it } from 'vitest'
import { pipelineToYaml, readPipelineSource } from '../src/modules/applications/pipeline-source.js'
import { expandJobs, groupEnv, matrixCells, substituteMatrix } from '../src/modules/pipelines/fanout.js'
import { parseJUnitXml, mergeSummaries, timingKey } from '../src/modules/pipelines/junit.js'
import { cacheRefFor, registryRepository, splitRef } from '../src/modules/pipelines/layercache.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'
import { knownDuration, parseFileListing, parseTestSplitConfig, planSplit } from '../src/modules/pipelines/testsplit.js'

/**
 * docs/CI_GAPS.md phase 2 — G2 layer cache, G5 matrix, G6 test splitting.
 * The guarantees pinned here: a fanned-out job never ships N times, every node
 * of a split arrives at the same partition, and a PR never names a cache it
 * could write to a registry nobody configured.
 */

const def = (jobs: Record<string, unknown>) => normalizePipelineDef({ jobs })

describe('G5 — matrix', () => {
  it('expands one job into a cell per combination, with names and env', () => {
    const run = expandJobs(
      def({
        test: { runsOn: 'node-${{ matrix.node }}', matrix: { node: [18, 20, 22] }, steps: [{ run: 'npm test' }] },
      }),
    )
    expect(run.jobs.map((j) => [j.id, j.name, j.runsOn])).toEqual([
      ['test-18', 'test (18)', 'node-18'],
      ['test-20', 'test (20)', 'node-20'],
      ['test-22', 'test (22)', 'node-22'],
    ])
    expect(groupEnv(run.jobs[1]!.group)).toEqual(['IBRAHIM_MATRIX_NODE=20'])
    expect(run.jobs.every((j) => j.matrix === undefined)).toBe(true)
  })

  it('takes the GitHub `strategy.matrix` spelling and `exclude`', () => {
    const run = expandJobs(
      def({
        test: {
          strategy: { matrix: { node: [18, 20], os: ['linux', 'alpine'], exclude: [{ node: 18, os: 'alpine' }] } },
          steps: [{ run: 'echo ${{ matrix.os }}', env: { V: '${{ matrix.node }}' } }],
        },
      }),
    )
    expect(run.jobs.map((j) => j.id)).toEqual(['test-18-linux', 'test-20-linux', 'test-20-alpine'])
    expect(run.jobs[2]!.steps[0]).toMatchObject({ run: 'echo alpine', env: { V: '20' } })
  })

  it('makes `needs: test` wait for every cell', () => {
    const run = expandJobs(
      def({
        test: { matrix: { v: ['a', 'b'] }, steps: [{ run: 'true' }] },
        build: { needs: 'test', steps: [{ run: 'true' }] },
      }),
    )
    expect(run.jobs.find((j) => j.id === 'build')!.needs).toEqual(['test-a', 'test-b'])
  })

  it('leaves non-matrix expressions alone', () => {
    expect(substituteMatrix('${{ secrets.X }} ${{matrix.v}}', { v: '1' })).toBe('${{ secrets.X }} 1')
  })

  it('refuses a fanned-out job that ships, persists, or names an unknown axis', () => {
    expect(() => def({ rel: { matrix: { v: [1, 2] }, steps: [{ uses: 'deploy' }] } })).toThrow(/once per copy/)
    expect(() => def({ rel: { parallelism: 2, steps: [{ uses: 'docker-push', with: { tags: 'x' } }] } })).toThrow(/once per copy/)
    expect(() => def({ t: { matrix: { v: [1, 2] }, persist: ['dist'], steps: [{ run: 'true' }] } })).toThrow(/same paths/)
    expect(() => def({ t: { matrix: { v: [1] }, steps: [{ run: 'echo ${{ matrix.w }}' }] } })).toThrow(/does not define/)
    expect(() => def({ t: { steps: [{ run: 'echo ${{ matrix.w }}' }] } })).toThrow(/has no matrix/)
    expect(() => def({ t: { matrix: { v: [1], exclude: [{ v: 1 }] }, steps: [{ run: 'true' }] } })).toThrow(/every combination/)
  })

  it('caps copies per job', () => {
    expect(matrixCells({ a: [1, 2, 3, 4], b: [1, 2, 3, 4] })).toHaveLength(16)
    expect(() => def({ t: { matrix: { a: [1, 2, 3, 4, 5], b: [1, 2, 3, 4] }, steps: [{ run: 'true' }] } })).toThrow(/at most 16/)
  })

  it('keeps the matrix in the stored definition and the YAML', () => {
    const stored = def({ test: { matrix: { node: [18, 20] }, parallelism: 2, steps: [{ run: 'true' }] } })
    expect(stored.jobs[0]!.matrix).toEqual({ node: [18, 20] })
    const yaml = pipelineToYaml(stored)
    expect(yaml).toMatch(/matrix:/)
    expect(yaml).toMatch(/parallelism: 2/)
    const parsed = readPipelineSource(yaml)
    expect(parsed.warnings).toEqual([])
    expect(parsed.definition).toEqual(stored)
  })
})

describe('G6 — parallelism', () => {
  it('runs N numbered copies with 0-based node env', () => {
    const run = expandJobs(def({ test: { parallelism: 3, steps: [{ uses: 'test-split', with: { glob: '**/*.test.ts' } }] } }))
    expect(run.jobs.map((j) => [j.id, j.name])).toEqual([
      ['test-1', 'test (1/3)'],
      ['test-2', 'test (2/3)'],
      ['test-3', 'test (3/3)'],
    ])
    expect(groupEnv(run.jobs[2]!.group)).toEqual(['IBRAHIM_NODE_INDEX=2', 'IBRAHIM_NODE_TOTAL=3'])
  })

  it('combines with a matrix', () => {
    const run = expandJobs(def({ t: { matrix: { v: ['a', 'b'] }, parallelism: 2, steps: [{ run: 'true' }] } }))
    expect(run.jobs.map((j) => j.id)).toEqual(['t-a-1', 't-a-2', 't-b-1', 't-b-2'])
    expect(run.jobs[1]!.name).toBe('t (a, 2/2)')
  })
})

describe('G6 — splitting', () => {
  const files = [
    { path: 'src/a.test.ts', sizeBytes: 100 },
    { path: 'src/b.test.ts', sizeBytes: 100 },
    { path: 'src/c.test.ts', sizeBytes: 100 },
    { path: 'src/d.test.ts', sizeBytes: 100 },
  ]

  it('balances by last-known duration, longest first', () => {
    const timings = { 'src/a.test.ts': 9000, 'src/b.test.ts': 5000, 'src/c.test.ts': 4000, 'src/d.test.ts': 1000 }
    const plan = planSplit(files, timings, 2)
    expect(plan.basis).toBe('timings')
    expect(plan.nodes.map((n) => n.files)).toEqual([['src/a.test.ts', 'src/d.test.ts'], ['src/b.test.ts', 'src/c.test.ts']])
    expect(plan.nodes.map((n) => n.expectedMs)).toEqual([10000, 9000])
  })

  it('is deterministic and covers every file exactly once', () => {
    const many = Array.from({ length: 37 }, (_, i) => ({ path: `t/${String(i).padStart(2, '0')}.py`, sizeBytes: (i * 7) % 13 }))
    const a = planSplit(many, { 't/03.py': 4000 }, 4)
    const b = planSplit([...many].reverse(), { 't/03.py': 4000 }, 4)
    expect(a).toEqual(b)
    expect(a.nodes.flatMap((n) => n.files).sort()).toEqual(many.map((f) => f.path))
  })

  it('round-robins equal weights instead of piling onto node 0', () => {
    const plan = planSplit(files, {}, 4)
    expect(plan.basis).toBe('size')
    expect(plan.nodes.map((n) => n.files.length)).toEqual([1, 1, 1, 1])
  })

  it('weighs an untimed file by size at the median observed rate', () => {
    const plan = planSplit(
      [
        { path: 'a.test.ts', sizeBytes: 1000 },
        { path: 'new.test.ts', sizeBytes: 3000 },
      ],
      { 'a.test.ts': 2000 },
      1,
    )
    expect(plan.basis).toBe('timings+size')
    expect(plan.nodes[0]!.expectedMs).toBe(8000)
    expect(plan.nodes[0]!.estimated).toBe(1)
  })

  it('matches classname-keyed timings to Java and Python files', () => {
    expect(knownDuration('src/test/java/com/acme/CartTest.java', { 'com.acme.CartTest': 1200 })).toBe(1200)
    expect(knownDuration('tests/test_cart.py', { 'tests.test_cart.TestCart': 300, 'tests.test_cart.TestPay': 200 })).toBe(500)
    expect(knownDuration('tests/test_cart.py', { 'tests.test_carts.X': 1 })).toBeNull()
  })

  it('reads the listing and the step config', () => {
    const out = parseFileListing('120 ./src/b.test.ts\n80 ./src/a.test.ts\n10 ./src/a.ts\ngarbage', ['src/**/*.test.ts'])
    expect(out).toEqual([
      { path: 'src/a.test.ts', sizeBytes: 80 },
      { path: 'src/b.test.ts', sizeBytes: 120 },
    ])
    expect(parseTestSplitConfig({ glob: 'a/**, ./b/*.py' })).toEqual({ globs: ['a/**', 'b/*.py'], impact: true })
    // docs/CI_GAPS.md B1 — impact ordering is on unless turned off
    expect(parseTestSplitConfig({ glob: 'a/**', impact: false })).toEqual({ globs: ['a/**'], impact: false })
    expect(parseTestSplitConfig({})).toHaveProperty('error')
    expect(parseTestSplitConfig({ glob: '../x/**' })).toHaveProperty('error')
  })

  it('records per-file timings from JUnit, by file when written, else classname', () => {
    const jest = parseJUnitXml(`<testsuites><testsuite name="cart" file="/workspace/src/cart.test.ts">
      <testcase name="a" classname="cart" time="1.5"/><testcase name="b" classname="cart" time="0.5"/>
    </testsuite></testsuites>`)
    expect(jest.fileTimings).toEqual({ 'src/cart.test.ts': 2000 })
    const surefire = parseJUnitXml(`<testsuite name="x"><testcase name="t" classname="com.acme.CartTest" time="0.25"/></testsuite>`)
    expect(surefire.fileTimings).toEqual({ 'com.acme.CartTest': 250 })
    expect(mergeSummaries([jest, surefire]).fileTimings).toEqual({ 'src/cart.test.ts': 2000, 'com.acme.CartTest': 250 })
    expect(timingKey('./tests/test_a.py')).toBe('tests/test_a.py')
  })
})

describe('G2 — layer cache reference', () => {
  it('names `<repository>:buildcache` for a registry tag', () => {
    expect(cacheRefFor('ghcr.io/acme/web:abc123', undefined)).toBe('ghcr.io/acme/web:buildcache')
    expect(cacheRefFor('registry.local:5000/web:1@sha256:00', undefined)).toBe('registry.local:5000/web:buildcache')
    expect(cacheRefFor('localhost/web', undefined)).toBe('localhost/web:buildcache')
  })

  it('never reaches for Docker Hub on a local tag', () => {
    expect(registryRepository('web:abc')).toBeNull()
    expect(registryRepository('acme/web:abc')).toBeNull()
    expect(cacheRefFor('web:abc', undefined)).toBeNull()
    expect(cacheRefFor('ghcr.io/a/b:1', 'acme/cache')).toBeNull()
    expect(cacheRefFor('web:abc', 'ghcr.io/a/cache:main')).toBe('ghcr.io/a/cache:main')
  })

  it('splits a reference for tagging', () => {
    expect(splitRef('registry.local:5000/web:buildcache')).toEqual({ repo: 'registry.local:5000/web', tag: 'buildcache' })
  })
})
