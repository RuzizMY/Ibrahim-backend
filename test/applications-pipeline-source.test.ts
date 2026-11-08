import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import {
  canonicalDefinition,
  definitionHash,
  pipelineToYaml,
  readPipelineSource,
  shownSource,
} from '../src/modules/applications/pipeline-source.js'
import { generatePipeline, PIPELINE_TEMPLATES, type TemplateInput } from '../src/modules/applications/templates.js'

/**
 * The pipeline YAML tier: one stored definition, two editors. The guarantees
 * pinned here are the ones the UI leans on — the rendering parses back to the
 * same definition, the user's own text is shown only while it still matches,
 * and a refusal says WHERE.
 */

const input = (over: Partial<TemplateInput> = {}): TemplateInput => ({
  imageRef: 'app:{version}',
  runtime: 'container',
  config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand: 'npm start', port: 3000 },
  detected: { language: 'node', framework: 'next' },
  environment: 'production',
  branches: ['main'],
  rootDir: '',
  stagingEnvironment: 'staging',
  stagingUrl: 'https://staging.example.com',
  ...over,
})

const expectRefusal = (text: string) => {
  try {
    readPipelineSource(text)
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    return err as AppError & { details: { issues: { message: string; line: number | null; path: string | null }[] } }
  }
  throw new Error('expected a refusal')
}

describe('pipelineToYaml', () => {
  it.each(PIPELINE_TEMPLATES)('round-trips the %s template exactly', (template) => {
    for (const runtime of ['container', 'script', 'static'] as const) {
      const { definition } = generatePipeline(template, input({ runtime }))
      const parsed = readPipelineSource(pipelineToYaml(definition))
      expect(canonicalDefinition(parsed.definition)).toBe(canonicalDefinition(definition))
      expect(parsed.warnings).toEqual([])
    }
  })

  it('leaves defaults out and writes jobs as a map', () => {
    const yaml = pipelineToYaml(generatePipeline('simple', input()).definition)
    expect(yaml).not.toContain('always: false')
    expect(yaml).not.toContain('continueOnError: false')
    expect(yaml).not.toContain('manual: true')
    expect(yaml).toMatch(/^jobs:\n {2}[a-zA-Z0-9_-]+:\n/m)
  })

  it('writes a multi-line run as a block, never folded', () => {
    const def = {
      jobs: [{ id: 'build', steps: [{ run: 'echo one\necho two' }, { run: `echo ${'x'.repeat(300)}` }] }],
    }
    const yaml = pipelineToYaml(def)
    expect(yaml).toContain('run: |')
    expect(yaml).toContain(`echo ${'x'.repeat(300)}`)
  })
})

describe('readPipelineSource', () => {
  it('reads GitHub Actions spellings into the same definition', () => {
    const gh = readPipelineSource(`
on:
  push:
    branches: [main]
jobs:
  test:
    runs-on: node-20
    steps:
      - uses: checkout
      - run: npm test
        timeout-minutes: 5
        continue-on-error: true
      - uses: test-report
        if: always()
`).definition
    expect(gh.triggers.push?.branches).toEqual(['main'])
    expect(gh.jobs[0]!.steps[1]).toMatchObject({ timeoutSeconds: 300, continueOnError: true })
    expect(gh.jobs[0]!.steps[2]!.always).toBe(true)
  })

  it('points a YAML syntax error at its line', () => {
    const err = expectRefusal('jobs:\n  build:\n    steps:\n      - run: "unterminated\n')
    expect(err.code).toBe('invalid_pipeline_yaml')
    expect(err.details.issues[0]!.line).toBeGreaterThanOrEqual(4)
  })

  it('points a schema error at the step that caused it, through a jobs map', () => {
    const err = expectRefusal(`jobs:
  first:
    steps:
      - run: echo ok
  second:
    needs: first
    steps:
      - run: echo ok
      - uses: actions/checkout@v4
`)
    expect(err.code).toBe('invalid_pipeline_def')
    expect(err.details.issues[0]!.path).toBe('jobs.1.steps.1.uses')
    expect(err.details.issues[0]!.line).toBe(9)
  })

  it('refuses a deploy that tolerates failure, at the step', () => {
    const err = expectRefusal(`jobs:
  ship:
    steps:
      - uses: deploy
        continueOnError: true
`)
    expect(err.details.issues[0]!.line).toBe(4)
  })

  it('refuses a needs cycle without inventing a line', () => {
    const err = expectRefusal(`jobs:
  a:
    needs: b
    steps: [{ run: echo }]
  b:
    needs: a
    steps: [{ run: echo }]
`)
    expect(err.code).toBe('needs_cycle')
    expect(err.details.issues[0]!.line).toBeNull()
  })

  it('refuses a duplicate key rather than keeping the last one', () => {
    const err = expectRefusal('jobs:\n  a:\n    steps: [{ run: one }]\n  a:\n    steps: [{ run: two }]\n')
    expect(err.code).toBe('invalid_pipeline_yaml')
  })

  it('warns about keys it would drop, and keeps a G9 condition', () => {
    const { warnings, definition } = readPipelineSource(`name: CI
jobs:
  build:
    env:
      CI: "1"
    steps:
      - run: npm test
        timeoutSecond: 30
      - run: npm run lint
        if: github.ref == 'refs/heads/main'
`)
    expect(warnings.map((w) => [w.line, w.message.split(' ')[0]])).toEqual([
      [1, '`name`'],
      [4, '`env`'],
      [8, '`timeoutSecond`'],
    ])
    expect(definition.jobs[0]!.steps[1]!.if).toBe("github.ref == 'refs/heads/main'")
  })
})

describe('shownSource', () => {
  const text = `# built on every push to main
triggers:
  push:
    branches: [main]   # production
jobs:
  build:
    steps:
      - run: npm ci
      - run: npm test
`

  it('shows the user’s own text, comments and all, while it matches', () => {
    const { definition } = readPipelineSource(text)
    expect(shownSource({ definition, source: text })).toEqual({ source: text, origin: 'yours', setAside: false })
  })

  it('sets the text aside once the definition changed elsewhere', () => {
    const { definition } = readPipelineSource(text)
    const edited = { ...definition, jobs: [{ ...definition.jobs[0]!, steps: [...definition.jobs[0]!.steps, { run: 'npm run build' }] }] }
    const shown = shownSource({ definition: edited, source: text })
    expect(shown.origin).toBe('generated')
    expect(shown.setAside).toBe(true)
    expect(shown.source).toContain('npm run build')
    expect(shown.source).not.toContain('# production')
  })

  it('renders when there was never any text', () => {
    const { definition } = generatePipeline('simple', input())
    expect(shownSource({ definition })).toMatchObject({ origin: 'generated', setAside: false })
  })
})

describe('definitionHash', () => {
  it('ignores spelling and moves on content', () => {
    const a = readPipelineSource('jobs:\n  build:\n    steps:\n      - run: npm test\n').definition
    const b = readPipelineSource('jobs: [{ id: build, steps: [{ run: npm test, always: false }] }]').definition
    expect(definitionHash(a)).toBe(definitionHash(b))
    const c = readPipelineSource('jobs:\n  build:\n    steps:\n      - run: npm test -- --ci\n').definition
    expect(definitionHash(c)).not.toBe(definitionHash(a))
  })
})
