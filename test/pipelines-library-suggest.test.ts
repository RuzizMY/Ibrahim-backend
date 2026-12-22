import { describe, expect, it } from 'vitest'
import { readPipelineSource } from '../src/modules/applications/pipeline-source.js'
import { checkVersionBody, libraryVersionBodySchema } from '../src/modules/pipelines/library.js'
import { findDuplicates, generalize, previewExtract, stepShape } from '../src/modules/pipelines/library-suggest.js'
import { normalizePipelineDef, type PipelineDef } from '../src/modules/pipelines/schemas.js'

/**
 * docs/CI_GAPS.md G8 for people who arrive with pipelines already written:
 * repeated steps are found across pipelines, selected steps are turned into an
 * item with the differing values as inputs, and GitHub Actions spellings are
 * named for what they were read as. Pure — no database.
 */

const pipeline = (id: string, steps: unknown[], extraJobs: Record<string, unknown> = {}) => ({
  id,
  name: id,
  def: normalizePipelineDef({ jobs: { build: { steps }, ...extraJobs } }) as PipelineDef,
})

const nodeSteps = (dir: string, warnings = 0) => [
  { uses: 'checkout' },
  { name: 'Install', run: `cd ${dir} && npm ci` },
  { name: 'Lint', run: `cd ${dir} && npx eslint . --max-warnings=${warnings}` },
  { name: 'Test', run: `cd ${dir} && npm test` },
]

describe('generalize', () => {
  it('turns the words that differ into inputs and keeps the rest literally', () => {
    const [a, b] = [nodeSteps('apps/web', 0), nodeSteps('apps/api', 10)].map((s) => pipeline('x', s).def.jobs[0]!.steps)
    const g = generalize([a!, b!], ['web', 'api'])!
    expect(g.inputs.map((i) => i.name)).toEqual(['dir', 'maxWarnings'])
    expect(g.steps[2]!.run).toBe('cd ${{ inputs.dir }} && npx eslint . --max-warnings=${{ inputs.maxWarnings }}')
    // one `dir` input, used by every step that cds into the same folder
    expect(g.steps.filter((s) => s.run?.includes('inputs.dir'))).toHaveLength(3)
    expect(g.values).toEqual([
      { dir: 'apps/web', maxWarnings: '0' },
      { dir: 'apps/api', maxWarnings: '10' },
    ])
    // and the item it proposes is one publishing would accept
    expect(() => checkVersionBody('step', libraryVersionBodySchema.parse({ inputs: g.inputs, definition: { steps: g.steps } }))).not.toThrow()
  })

  it('offers the folder as an input even with nothing to compare against', () => {
    const g = generalize([pipeline('x', nodeSteps('apps/web')).def.jobs[0]!.steps])!
    expect(g.inputs).toEqual([expect.objectContaining({ name: 'dir', default: 'apps/web' })])
  })

  it('refuses runs that only look alike, and never cuts into a ${{ }}', () => {
    const words = (n: number) => ({ run: Array.from({ length: 8 }, (_, i) => `w${i}${n}`).join(' ') })
    expect(generalize([[words(1)], [words(2)]] as never)).toBeNull()
    expect(generalize([[{ run: 'echo ${{ matrix.node }}' }], [{ run: 'echo ${{ matrix.os }}' }]] as never)).toBeNull()
  })

  it('treats names as decoration, not shape', () => {
    expect(stepShape({ name: 'Test', run: 'npm test' } as never)).toBe(stepShape({ name: 'Run tests', run: 'npm test' } as never))
    expect(stepShape({ run: 'npm test' } as never)).not.toBe(stepShape({ run: 'npm run test' } as never))
  })
})

describe('findDuplicates', () => {
  it('proposes the longest repeated block once, across pipelines', () => {
    const rows = [pipeline('web', nodeSteps('apps/web')), pipeline('api', nodeSteps('apps/api')), pipeline('docs', [{ run: 'mkdocs build' }])]
    const dups = findDuplicates(rows)
    expect(dups).toHaveLength(1)
    expect(dups[0]).toMatchObject({ pipelines: 2 })
    expect(dups[0]!.steps.map((s) => s.uses ?? s.name)).toEqual(['checkout', 'Install', 'Lint', 'Test'])
    expect(dups[0]!.occurrences.map((o) => [o.projectName, o.jobId, o.from])).toEqual([
      ['web', 'build', 0],
      ['api', 'build', 0],
    ])
  })

  it('needs two pipelines, real work, and no library reference', () => {
    expect(findDuplicates([pipeline('web', nodeSteps('a'), { again: { steps: nodeSteps('b') } })])).toEqual([])
    expect(findDuplicates([pipeline('a', [{ uses: 'checkout' }, { uses: 'install' }]), pipeline('b', [{ uses: 'checkout' }, { uses: 'install' }])])).toEqual([])
  })
})

describe('previewExtract', () => {
  it('compares the selection with the same steps elsewhere and names where they are', () => {
    const rows = [pipeline('web', nodeSteps('apps/web')), pipeline('api', nodeSteps('apps/api', 5))]
    const selected = rows[0]!.def.jobs[0]!.steps.slice(1, 3)
    const p = previewExtract(selected, rows, 'web')!
    expect(p.inputs.map((i) => i.name)).toEqual(['dir', 'maxWarnings'])
    expect(p.values).toEqual({ dir: 'apps/web', maxWarnings: '0' })
    expect(p.matches).toEqual([{ projectId: 'api', projectName: 'api', jobId: 'build', jobName: 'build' }])
  })
})

describe('GitHub Actions spellings', () => {
  it('reads actions/checkout as the built-in and says what every GH key turned into', () => {
    const { definition, spellings, warnings } = readPipelineSource(`on:
  pull_request: {}
  workflow_dispatch: {}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
        timeout-minutes: 5
        continue-on-error: true
      - run: echo done
        if: always()
`)
    expect(definition.jobs[0]!.steps[0]!.uses).toBe('checkout')
    expect(definition.jobs[0]!.steps[1]!.timeoutSeconds).toBe(300)
    expect(warnings).toEqual([])
    expect(spellings.map((s) => s.message.split(' ')[0])).toEqual([
      '`on`',
      '`pull_request`',
      '`workflow_dispatch`',
      '`runs-on`',
      '`actions/checkout@v4`',
      '`timeout-minutes:',
      '`continue-on-error`',
      '`if:',
    ])
    expect(spellings.every((s) => s.line !== null)).toBe(true)
  })

  it('explains self-hosted runs-on as placement on your own hosts', () => {
    const { spellings } = readPipelineSource(`jobs:
  gpu:
    runs-on: [self-hosted, gpu]
    steps:
      - run: nvidia-smi
`)
    expect(spellings[0]!.message).toMatch(/Fleet Agent hosts tagged “gpu”/)
  })
})
