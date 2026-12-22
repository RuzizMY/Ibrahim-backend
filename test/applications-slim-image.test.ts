import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appSubfolder, slimGeneratedImages, slimImageRun, slimmable, SLIM_MARK, STANDALONE_ENV, standaloneTrialRun } from '../src/modules/applications/slim-image.js'
import { IMAGE_STEP_NAME, imageStepRunFor, type TemplateInput } from '../src/modules/applications/templates.js'
import { contextFilter } from '../src/modules/pipelines/dockerignore.js'
import { suggest } from '../src/modules/ci-insights/suggestions.js'
import type { PipelineDef } from '../src/modules/pipelines/schemas.js'
import type { RunLike } from '../src/modules/ci-insights/analysis.js'

/**
 * applications/slim-image.ts — the generated Node image step, slimmed per build:
 * only the app's subfolder in the context (outside workspace monorepos), and no
 * dev dependencies. The shell half is RUN here against fixture checkouts, with a
 * stub `npm`/`pnpm` on PATH recording what would have been pruned.
 */

const input = (over: Partial<TemplateInput['config']> = {}, rootDir = 'aimd-rhb'): TemplateInput => ({
  imageRef: 'app:{version}',
  runtime: 'container',
  config: { installCommand: 'npm install', buildCommand: 'npm run build', startCommand: 'npm run start', port: 3001, rootDir, ...over },
  detected: { language: 'node', framework: 'nextjs' },
  environment: 'production',
  branches: ['main'],
  rootDir,
})

const imageRun = (inp = input()) => {
  const run = imageStepRunFor(inp)
  if (!run) throw new Error('no image step')
  return run
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** a checkout: files as path → content; a stub npm/pnpm that logs to `pm.log` */
function checkout(files: Record<string, string>, links: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'slim-'))
  dirs.push(root)
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), body)
  }
  for (const [link, target] of Object.entries(links)) {
    mkdirSync(join(root, link, '..'), { recursive: true })
    symlinkSync(target, join(root, link))
  }
  const bin = join(root, '.stub-bin')
  mkdirSync(bin)
  for (const pm of ['npm', 'pnpm']) {
    writeFileSync(join(bin, pm), `#!/bin/sh\necho "${pm} $*" >> "${root}/pm.log"\n`)
    chmodSync(join(bin, pm), 0o755)
  }
  return {
    root,
    run(script: string) {
      return execFileSync('sh', ['-c', script], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      })
    },
    pmLog: () => (existsSync(join(root, 'pm.log')) ? readFileSync(join(root, 'pm.log'), 'utf8') : ''),
    ignore: () => readFileSync(join(root, '.dockerignore'), 'utf8'),
  }
}

const nextApp = (pkg: object, extra: Record<string, string> = {}) => ({
  'aimd-rhb/package.json': JSON.stringify(pkg),
  'aimd-rhb/package-lock.json': '{}',
  'aimd-rhb/node_modules/next/package.json': '{}',
  'aimd-rhb/.next/BUILD_ID': 'x',
  'other-app/package.json': '{}',
  ...extra,
})

const NEXT_PKG = {
  scripts: { start: 'next start -p 3001', build: 'next build' },
  dependencies: { next: '15', react: '19' },
  devDependencies: { eslint: '9', tailwindcss: '4' },
}

describe('which steps are slimmed', () => {
  it('a generated Node image that copies the checkout', () => {
    const run = imageRun()
    const dockerfile = /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(run)![1]!
    expect(slimmable(dockerfile)).toBe(true)
    expect(appSubfolder(dockerfile)).toBe('aimd-rhb')
    expect(slimImageRun(run)).toContain(`<<'${SLIM_MARK}'`)
  })

  it('is idempotent', () => {
    const once = slimImageRun(imageRun())!
    expect(slimImageRun(once)).toBeNull()
  })

  it('leaves a standalone image, a python image and a hand-written step alone', () => {
    expect(slimImageRun(imageRun({ ...input(), detected: { language: 'node', framework: 'nextjs', nextStandalone: true } } as never))).toBeNull()
    const py = imageStepRunFor({ ...input(), detected: { language: 'python', framework: null } } as never)!
    expect(slimImageRun(py)).toBeNull()
    expect(slimImageRun('docker build -t x .')).toBeNull()
  })

  it('adds the .dockerignore a step stored before the generator wrote one', () => {
    const run = imageRun()
    const old = run.slice(0, run.indexOf("cat > .dockerignore")).trimEnd()
    expect(slimImageRun(old)).toContain(".git\n**/.next/cache")
  })

  it('never touches a job placed on the workspace host', () => {
    const def = {
      jobs: [
        { id: 'a', steps: [{ name: IMAGE_STEP_NAME, run: imageRun() }] },
        { id: 'b', placement: { labels: ['x'] }, steps: [{ name: IMAGE_STEP_NAME, run: imageRun() }] },
      ],
    } as unknown as PipelineDef
    const out = slimGeneratedImages(def)
    expect(out.jobs[0]!.steps[0]!.run).toContain(SLIM_MARK)
    expect(out.jobs[1]!.steps[0]!.run).not.toContain(SLIM_MARK)
  })
})

describe('the step, run against a checkout', () => {
  it('sends only the app folder and prunes dev dependencies', () => {
    const c = checkout(nextApp(NEXT_PKG))
    const out = c.run(slimImageRun(imageRun())!)
    expect(out).toContain('sending only aimd-rhb/')
    expect(c.pmLog()).toContain('npm prune --omit=dev')
    const keep = contextFilter(c.ignore(), 'Dockerfile')!
    expect(keep('aimd-rhb/.next/BUILD_ID')).toBe(true)
    expect(keep('aimd-rhb/node_modules/next/package.json')).toBe(true)
    expect(keep('other-app/package.json')).toBe(false)
    expect(keep('aimd-rhb/.next/cache/webpack/x')).toBe(false)
    expect(keep('.git/HEAD')).toBe(false)
    expect(keep('Dockerfile')).toBe(true)
  })

  it('sends the whole repository for a workspace monorepo', () => {
    const c = checkout({ ...nextApp(NEXT_PKG), 'package.json': JSON.stringify({ workspaces: ['*'] }) })
    const out = c.run(slimImageRun(imageRun())!)
    expect(out).toContain('sending the whole repository — the repository root declares workspaces')
    expect(contextFilter(c.ignore(), 'Dockerfile')!('other-app/package.json')).toBe(true)
  })

  it('sends the whole repository when the root has node_modules or is pnpm', () => {
    const a = checkout({ ...nextApp(NEXT_PKG), 'node_modules/x/package.json': '{}' })
    expect(a.run(slimImageRun(imageRun())!)).toContain('root has node_modules')
    const b = checkout({ ...nextApp(NEXT_PKG), 'pnpm-workspace.yaml': 'packages: []' })
    expect(b.run(slimImageRun(imageRun())!)).toContain('pnpm workspace')
  })

  it('keeps dev dependencies the start command runs', () => {
    const pkg = { scripts: { start: 'prisma migrate deploy && next start' }, dependencies: { next: '15' }, devDependencies: { prisma: '6' } }
    const c = checkout(
      { ...nextApp(pkg), 'aimd-rhb/node_modules/prisma/build/index.js': '' },
      { 'aimd-rhb/node_modules/.bin/prisma': '../prisma/build/index.js' },
    )
    const out = c.run(slimImageRun(imageRun())!)
    expect(out).toContain('the start command runs prisma from prisma, a dev dependency')
    expect(c.pmLog()).toBe('')
  })

  it('keeps dev dependencies next.config loads', () => {
    const c = checkout(
      nextApp({ ...NEXT_PKG, devDependencies: { '@next/bundle-analyzer': '15' } }, {
        'aimd-rhb/next.config.js': "const a = require('@next/bundle-analyzer')\nmodule.exports = a({})",
      }),
    )
    expect(c.run(slimImageRun(imageRun())!)).toContain('next.config.js loads @next/bundle-analyzer')
    const ts = checkout(nextApp({ ...NEXT_PKG, devDependencies: { typescript: '5' } }, { 'aimd-rhb/next.config.ts': 'export default {}' }))
    expect(ts.run(slimImageRun(imageRun())!)).toContain('next.config.ts needs typescript')
  })

  it('does not prune with yarn, and uses pnpm prune with pnpm', () => {
    const y = checkout({ ...nextApp(NEXT_PKG), 'aimd-rhb/yarn.lock': '' })
    rmSync(join(y.root, 'aimd-rhb/package-lock.json'))
    expect(y.run(slimImageRun(imageRun())!)).toContain('yarn cannot prune')
    const p = checkout({ ...nextApp(NEXT_PKG), 'aimd-rhb/pnpm-lock.yaml': '' })
    rmSync(join(p.root, 'aimd-rhb/package-lock.json'))
    p.run(slimImageRun(imageRun())!)
    expect(p.pmLog()).toContain('pnpm prune --prod')
  })

  it('an app at the repository root keeps its whole context and is still pruned', () => {
    const c = checkout({
      'package.json': JSON.stringify(NEXT_PKG),
      'package-lock.json': '{}',
      'node_modules/next/package.json': '{}',
    })
    const out = c.run(slimImageRun(imageRun(input({}, '')))!)
    expect(out).not.toContain('sending only')
    expect(c.pmLog()).toContain('npm prune --omit=dev')
  })

  it('a failing prune never fails the step', () => {
    const c = checkout(nextApp(NEXT_PKG))
    writeFileSync(join(c.root, '.stub-bin/npm'), '#!/bin/sh\nexit 1\n')
    expect(c.run(slimImageRun(imageRun())!)).toContain('failed; the image is built as before')
  })
})

describe('next_standalone suggestion', () => {
  const def = {
    triggers: {},
    jobs: [
      {
        id: 'build',
        steps: [
          { name: IMAGE_STEP_NAME, run: imageRun() },
          { name: 'Package', uses: 'docker-build' },
        ],
      },
    ],
  } as unknown as PipelineDef
  const run = (n: number, minutes: number): RunLike => ({
    id: `r${n}`,
    projectId: 'p',
    number: n,
    trigger: 'push',
    status: 'ready',
    commit: null,
    createdAt: '2026-12-01T00:00:00Z',
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    jobs: [
      {
        id: 'build',
        name: 'build',
        status: 'success',
        steps: [{ name: 'Package', status: 'success', startedAt: '2026-12-01T00:00:00Z', finishedAt: new Date(Date.parse('2026-12-01T00:00:00Z') + minutes * 60_000).toISOString() }],
      },
    ],
  })
  const runs = [run(1, 6), run(2, 5.5), run(3, 6)]

  it('is offered for a slow non-standalone Next.js image', () => {
    const items = suggest(def, runs, { framework: 'nextjs', nextStandalone: false })
    const s = items.find((i) => i.kind === 'next_standalone')
    expect(s?.patch).toBeNull()
    expect(s?.why).toContain('6.0 min')
  })

  it('is not offered when standalone, not Next.js, fast, or too few builds', () => {
    expect(suggest(def, runs, { framework: 'nextjs', nextStandalone: true }).some((i) => i.kind === 'next_standalone')).toBe(false)
    expect(suggest(def, runs, { framework: 'vite' }).some((i) => i.kind === 'next_standalone')).toBe(false)
    expect(suggest(def, [run(1, 1), run(2, 1), run(3, 1)], { framework: 'nextjs' }).some((i) => i.kind === 'next_standalone')).toBe(false)
    expect(suggest(def, runs.slice(0, 2), { framework: 'nextjs' }).some((i) => i.kind === 'next_standalone')).toBe(false)
  })
})

describe('Try standalone', () => {
  const def = () =>
    ({
      triggers: {},
      jobs: [
        {
          id: 'build',
          steps: [
            { name: 'Build', run: 'cd aimd-rhb && npm run build' },
            { name: IMAGE_STEP_NAME, run: imageRun() },
            { name: 'Package', uses: 'docker-build' },
          ],
        },
      ],
    }) as unknown as PipelineDef

  it('sets the variable on the Build step and swaps the image step, only when asked', () => {
    const on = slimGeneratedImages(def(), { tryStandalone: true })
    expect(on.jobs[0]!.steps[0]!.env).toEqual({ [STANDALONE_ENV]: '1' })
    expect(on.jobs[0]!.steps[1]!.run).toContain('standalone: packaging')
    const off = slimGeneratedImages(def())
    expect(off.jobs[0]!.steps[0]!.env).toBeUndefined()
    expect(off.jobs[0]!.steps[1]!.run).not.toContain('standalone: packaging')
  })

  it('is not tried for a custom server', () => {
    expect(standaloneTrialRun(imageRun(input({ startCommand: 'node server.js' })))).toBeNull()
  })

  it('packages .next/standalone when the build wrote it', () => {
    const c = checkout({
      ...nextApp(NEXT_PKG),
      'aimd-rhb/.next/standalone/aimd-rhb/server.js': '',
      'aimd-rhb/.next/standalone/aimd-rhb/package.json': '{}',
      'aimd-rhb/.next/static/chunks/a.js': '',
      'aimd-rhb/public/logo.png': '',
    })
    const out = c.run(standaloneTrialRun(imageRun())!)
    expect(out).toContain('standalone: packaging the standalone Next.js server')
    const dockerfile = readFileSync(join(c.root, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('COPY ibrahim-standalone ./')
    expect(existsSync(join(c.root, 'ibrahim-standalone/aimd-rhb/server.js'))).toBe(true)
    expect(existsSync(join(c.root, 'ibrahim-standalone/aimd-rhb/.next/static/chunks/a.js'))).toBe(true)
    expect(existsSync(join(c.root, 'ibrahim-standalone/aimd-rhb/public/logo.png'))).toBe(true)
    const keep = contextFilter(c.ignore(), 'Dockerfile')!
    expect(keep('ibrahim-standalone/ibrahim-server.js')).toBe(true)
    expect(keep('aimd-rhb/node_modules/next/package.json')).toBe(false)
    expect(c.pmLog()).toBe('')
  })

  it('falls back to the usual (slim) image when the build wrote none', () => {
    const c = checkout(nextApp(NEXT_PKG))
    const out = c.run(standaloneTrialRun(imageRun())!)
    expect(out).toContain('the build wrote no standalone server — packaging the usual image')
    expect(out).toContain('sending only aimd-rhb/')
    expect(readFileSync(join(c.root, 'Dockerfile'), 'utf8')).toContain('COPY . .')
    expect(existsSync(join(c.root, 'ibrahim-standalone'))).toBe(false)
  })

  it('suggestion stops once Try standalone is on', () => {
    const d = {
      triggers: {},
      jobs: [{ id: 'build', steps: [{ name: IMAGE_STEP_NAME, run: imageRun() }, { name: 'Package', uses: 'docker-build' }] }],
    } as unknown as PipelineDef
    const slow = (n: number): RunLike => ({
      id: `r${n}`, projectId: 'p', number: n, trigger: 'push', status: 'ready', commit: null,
      createdAt: '2026-12-01T00:00:00Z', startedAt: null, finishedAt: null, durationMs: null,
      jobs: [{ id: 'build', name: 'build', status: 'success', steps: [{ name: 'Package', status: 'success', startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:06:00Z' }] }],
    })
    const runs = [slow(1), slow(2), slow(3)]
    expect(suggest(d, runs, { framework: 'nextjs' }).some((i) => i.kind === 'next_standalone')).toBe(true)
    expect(suggest(d, runs, { framework: 'nextjs', tryStandalone: true }).some((i) => i.kind === 'next_standalone')).toBe(false)
  })
})
