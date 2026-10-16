import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { detectRepo } from '../src/modules/applications/detect.js'
import {
  STANDALONE_DIR,
  STANDALONE_ENTRY,
  STANDALONE_STEP_NAME,
  nextStandaloneOf,
  readsStandalone,
  standaloneStepRun,
} from '../src/modules/applications/nextjs.js'
import { deployConfigFor } from '../src/modules/applications/provision.js'
import { scriptDeployScript } from '../src/modules/applications/recipes.js'
import type { ApplicationRow } from '../src/modules/applications/service.js'
import {
  generateDockerfile,
  generatePipeline,
  repairNextStandalone,
  type PipelineStepDef,
  type TemplateInput,
} from '../src/modules/applications/templates.js'
import type { GitProviderDriver } from '../src/modules/pipelines/providers.js'

/**
 * Next.js `output: 'standalone'` — detected from next.config, assembled into one
 * folder by the build job, and that folder is what the image or the host runs.
 */

const STANDALONE = { framework: 'nextjs', language: 'node', nextStandalone: true }

const input = (over: Partial<TemplateInput> = {}): TemplateInput => ({
  imageRef: 'registry.example.com/ws/web:{version}',
  config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand: 'npm run start', port: 3003 },
  detected: STANDALONE,
  environment: 'production',
  branches: ['main'],
  rootDir: '',
  ...over,
})

const steps = (i: TemplateInput): PipelineStepDef[] => generatePipeline('simple', i).definition.jobs.flatMap((j) => j.steps)

const dockerfileOf = (i: TemplateInput): string => {
  const run = steps(i).find((s) => s.run?.includes('IBRAHIM_EOF'))?.run ?? ''
  return /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(run)?.[1] ?? ''
}

describe('reading next.config', () => {
  it('finds a literal standalone output in every quoting', () => {
    expect(readsStandalone(`const c = { output: 'standalone' }`)).toBe(true)
    expect(readsStandalone(`module.exports = {\n  output: "standalone",\n}`)).toBe(true)
    expect(readsStandalone('export default { output: `standalone` }')).toBe(true)
  })

  it('does not count a commented-out or computed setting', () => {
    expect(readsStandalone(`// output: 'standalone',\nconst c = {}`)).toBe(false)
    expect(readsStandalone(`/* output: 'standalone' */ const c = {}`)).toBe(false)
    expect(readsStandalone(`const c = { output: process.env.STANDALONE ? 'standalone' : undefined }`)).toBe(false)
    expect(readsStandalone(`const c = { output: 'export' }`)).toBe(false)
    // the shape a Sentry-wrapped config takes, with the setting explained in a comment above it
    const sentry = [
      'const nextConfig: NextConfig = {',
      '  // Self-contained .next/standalone build (server.js + traced node_modules) so',
      "  // scripts/deploy-web.sh can build locally and ship it without npm on EC2.",
      "  output: 'standalone',",
      "  allowedDevOrigins: ['192.168.1.14'],",
      "  async headers() { return [{ source: '/((?!widget/form).*)', headers: [] }] },",
      '}',
      'export default withSentryConfig(nextConfig, { tunnelRoute: "/monitoring" })',
    ].join('\n')
    expect(readsStandalone(sentry)).toBe(true)
    // a URL's `//` is not a comment
    expect(readsStandalone(`const c = { assetPrefix: 'https://cdn.example.com', output: 'standalone' }`)).toBe(true)
  })

  it('applies only while the start command is Next’s own server', () => {
    for (const start of [null, '', 'npm run start', 'npm start', 'pnpm start', 'yarn start', 'next start -p 3003', 'npx next start']) {
      expect(nextStandaloneOf(STANDALONE, { startCommand: start })).toBe(true)
    }
    // a custom server is the operator's, standalone or not
    expect(nextStandaloneOf(STANDALONE, { startCommand: 'node server.js' })).toBe(false)
    expect(nextStandaloneOf({ framework: 'nextjs' }, { startCommand: null })).toBe(false)
    expect(nextStandaloneOf({ framework: 'vite', nextStandalone: true }, { startCommand: null })).toBe(false)
  })
})

describe('detection', () => {
  const driver = (files: Record<string, string>): GitProviderDriver =>
    ({
      fetchFile: async (_repo: string, _ref: string, path: string) => files[path] ?? null,
      listDir: async () => [],
    }) as unknown as GitProviderDriver
  const pkg = JSON.stringify({ name: 'web', scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '15.0.0' } })

  it('reports standalone with the file that says so', async () => {
    const found = await detectRepo(driver({ 'package.json': pkg, 'next.config.ts': `export default { output: 'standalone' }` }), 'o/r', 'main')
    expect(found.framework).toBe('nextjs')
    expect(found.nextStandalone).toBe(true)
    expect(found.evidence).toContain(`next.config.ts → output: 'standalone'`)
  })

  it('reports false without the setting', async () => {
    const found = await detectRepo(driver({ 'package.json': pkg, 'next.config.js': 'module.exports = {}' }), 'o/r', 'main')
    expect(found.nextStandalone).toBe(false)
  })
})

describe('container runtime', () => {
  it('assembles the folder after the build and before the image', () => {
    const names = steps(input()).map((s) => s.uses ?? s.name)
    const build = names.indexOf('Build')
    const prepare = names.indexOf(STANDALONE_STEP_NAME)
    expect(build).toBeGreaterThan(-1)
    expect(prepare).toBe(build + 1)
    expect(names.indexOf('Prepare container image')).toBe(prepare + 1)
  })

  it('builds the image from the folder and starts the entry point', () => {
    const file = dockerfileOf(input())
    expect(file).toContain(`COPY ${STANDALONE_DIR} ./`)
    expect(file).not.toContain('COPY . .')
    expect(file).toContain('ENV NODE_ENV=production PORT=3003')
    expect(file).toContain('EXPOSE 3003')
    expect(file).toMatch(new RegExp(`^CMD \\["node", "${STANDALONE_ENTRY}"\\]$`, 'm'))
    expect(file).toContain('# ibrahim native-runtime guard')
  })

  it('leaves a non-standalone or custom-server app exactly as before', () => {
    const plain = input({ detected: { framework: 'nextjs', language: 'node' } })
    expect(steps(plain).some((s) => s.name === STANDALONE_STEP_NAME)).toBe(false)
    expect(dockerfileOf(plain)).toContain('CMD npm run start')
    const custom = input({ config: { ...input().config, startCommand: 'node server.js' } })
    expect(dockerfileOf(custom)).toContain('CMD node server.js')
  })

  it('leaves a committed Dockerfile in charge', () => {
    const own = input({ detected: { ...STANDALONE, dockerfilePath: 'Dockerfile' } })
    expect(steps(own).some((s) => s.name === STANDALONE_STEP_NAME)).toBe(false)
  })

  it('needs a build to have something to assemble', () => {
    const unbuilt = input({ config: { ...input().config, buildCommand: null } })
    expect(steps(unbuilt).some((s) => s.name === STANDALONE_STEP_NAME)).toBe(false)
  })
})

describe('script runtime', () => {
  it('ships the folder, not the checkout', () => {
    const upload = steps(input({ runtime: 'script' })).find((s) => s.uses === 'upload-artifact')
    expect(upload?.with?.path).toBe(`/workspace/${STANDALONE_DIR}`)
  })

  it('starts the entry point and installs nothing on the host', () => {
    const cfg = { installCommand: 'npm ci', startCommand: 'npm run start', port: 3003 }
    for (const recipe of ['pm2', 'systemd', 'plain'] as const) {
      const script = scriptDeployScript(recipe, { slug: 'web', cfg, nextStandalone: true })
      expect(script, recipe).toContain(STANDALONE_ENTRY)
      expect(script, recipe).not.toContain('npm ci')
      expect(script, recipe).not.toContain('npm run start')
    }
    // and nothing changes without the flag
    expect(scriptDeployScript('pm2', { slug: 'web', cfg })).toContain('npm ci')
  })

  it('reads the flag off the application when provisioning', () => {
    const app = { slug: 'web', workspaceId: 'ws', name: 'Web', detected: STANDALONE } as unknown as ApplicationRow
    const out = deployConfigFor('ssh', app, 'reg/ws/web', { runtime: 'script', startCommand: 'npm run start', port: 3003 }, 'web')
    expect(String(out.deployScript)).toContain(`pm2 start '${STANDALONE_ENTRY}'`)
  })

  it('a static export has no server to assemble', () => {
    expect(steps(input({ runtime: 'static' })).some((s) => s.name === STANDALONE_STEP_NAME)).toBe(false)
  })
})

describe('repairing a stored pipeline', () => {
  const legacy = (): { steps: PipelineStepDef[] }[] => [
    {
      steps: [
        { uses: 'checkout' },
        { name: 'Build', run: 'npm run build' },
        { name: 'Prepare container image', run: `cat > Dockerfile <<'IBRAHIM_EOF'\n${generateDockerfile('node', { port: 3003, startCommand: 'npm run start' }, '20')}\nIBRAHIM_EOF` },
        { uses: 'docker-build' },
      ],
    },
  ]

  it('rewrites the generated Dockerfile and adds the step once', () => {
    const fixed = repairNextStandalone(legacy(), { rootDir: '', runtime: 'container' })!
    const names = fixed[0]!.steps.map((s) => s.uses ?? s.name)
    expect(names).toEqual(['checkout', 'Build', STANDALONE_STEP_NAME, 'Prepare container image', 'docker-build'])
    const run = fixed[0]!.steps[3]!.run!
    expect(run).toContain(`COPY ${STANDALONE_DIR} ./`)
    expect(run).toContain('FROM node:20-slim')
    expect(run).toContain('EXPOSE 3003')
    expect(repairNextStandalone(fixed, { rootDir: '', runtime: 'container' })).toBeNull()
  })

  it('leaves a hand-written CMD alone', () => {
    const jobs = legacy()
    jobs[0]!.steps[2]!.run = jobs[0]!.steps[2]!.run!.replace('CMD npm run start', 'CMD node server.js')
    expect(repairNextStandalone(jobs, { rootDir: '', runtime: 'container' })).toBeNull()
  })

  it('points a host-run release at the folder', () => {
    const jobs = [{ steps: [{ uses: 'checkout' }, { uses: 'upload-artifact', with: { name: 'release', path: '/workspace' } }] }]
    const fixed = repairNextStandalone(jobs, { rootDir: '', runtime: 'script' })!
    expect(fixed[0]!.steps[1]!.name).toBe(STANDALONE_STEP_NAME)
    expect(fixed[0]!.steps[2]!.with?.path).toBe(`/workspace/${STANDALONE_DIR}`)
  })
})

/**
 * The step itself, run by a real shell over a tree shaped like `next build`'s
 * output — a single app, and a monorepo where Next mirrors the workspace path.
 */
describe('the assemble step, executed', () => {
  const dirs: string[] = []
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

  const tree = (sub: string, serverAt: string): string => {
    const root = mkdtempSync(join(tmpdir(), 'next-standalone-'))
    dirs.push(root)
    const app = join(root, sub)
    const write = (path: string, text: string): void => {
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, text)
    }
    write(join(app, '.next/standalone', serverAt, 'server.js'), `module.exports = process.env.HOSTNAME\n`)
    // a dependency's own server.js must not be mistaken for Next's
    write(join(app, '.next/standalone/node_modules/x/server.js'), '')
    write(join(app, '.next/static/chunks/main.js'), 'chunk')
    write(join(app, 'public/favicon.ico'), 'icon')
    writeFileSync(join(root, '.dockerignore'), '.next\n**/node_modules\n')
    return root
  }

  const run = (root: string, sub: string, forImage: boolean): string =>
    execFileSync('sh', ['-c', standaloneStepRun(sub, { forImage })], { cwd: root, encoding: 'utf8' })

  it('a single app', () => {
    const root = tree('', '')
    expect(run(root, '', true)).toContain('standalone server: server.js')
    const out = join(root, STANDALONE_DIR)
    expect(existsSync(join(out, '.next/static/chunks/main.js'))).toBe(true)
    expect(existsSync(join(out, 'public/favicon.ico'))).toBe(true)
    expect(readFileSync(join(root, '.dockerignore'), 'utf8')).toContain(`!${STANDALONE_DIR}/**`)
    // the entry binds every interface, whatever Docker put in HOSTNAME
    const bound = execFileSync('node', ['-p', `require('./${STANDALONE_ENTRY}'); process.env.HOSTNAME`], {
      cwd: out,
      encoding: 'utf8',
      env: { ...process.env, HOSTNAME: 'c0ffee' },
    })
    expect(bound.trim()).toBe('0.0.0.0')
  })

  it('a monorepo package', () => {
    const root = tree('apps/web', 'apps/web')
    expect(run(root, 'apps/web', false)).toContain('standalone server: apps/web/server.js')
    const out = join(root, STANDALONE_DIR)
    expect(existsSync(join(out, 'apps/web/.next/static/chunks/main.js'))).toBe(true)
    expect(existsSync(join(out, 'apps/web/public/favicon.ico'))).toBe(true)
    expect(readFileSync(join(out, STANDALONE_ENTRY), 'utf8')).toContain(`require('./apps/web/server.js')`)
    // not an image build: the repository's .dockerignore is not touched
    expect(readFileSync(join(root, '.dockerignore'), 'utf8')).not.toContain(STANDALONE_DIR)
  })

  it('fails the build when the folder is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'next-standalone-'))
    dirs.push(root)
    let stderr = ''
    try {
      execFileSync('sh', ['-c', standaloneStepRun('', { forImage: true })], { cwd: root, stdio: 'pipe' })
    } catch (err) {
      stderr = String((err as { stderr?: Buffer }).stderr)
    }
    expect(stderr).toContain(`the build wrote no server.js under .next/standalone`)
    expect(existsSync(join(root, STANDALONE_DIR))).toBe(false)
  })
})
