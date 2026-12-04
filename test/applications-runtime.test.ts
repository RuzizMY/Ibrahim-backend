import { describe, expect, it } from 'vitest'
import { generatePipeline, type TemplateInput } from '../src/modules/applications/templates.js'
import { deployConfigFor } from '../src/modules/applications/provision.js'
import {
  RUNTIMES_BY_TARGET,
  runtimeOf,
  runtimeSupportedBy,
  scriptDeployScript,
  staticDeployScript,
} from '../src/modules/applications/recipes.js'
import type { ApplicationRow } from '../src/modules/applications/service.js'

/**
 * PLAN_13 S0 — HOW an application runs, beside the target's WHERE.
 *
 * Pure half only: every assertion here is a decision, not an integration. What
 * the tail of a build looks like when no image is involved, what a bare host is
 * told to do, and which (runtime, target) pairs are refused outright.
 */

const baseInput = (over: Partial<TemplateInput> = {}): TemplateInput => ({
  imageRef: 'registry.example.com/ws/app:{version}',
  config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand: 'node server.js', port: 3000 },
  detected: { language: 'javascript', framework: 'nextjs' },
  environment: 'production',
  branches: ['main'],
  rootDir: '',
  ...over,
})

const stepsOf = (input: TemplateInput): string[] =>
  generatePipeline('simple', input)
    .definition.jobs.flatMap((j) => j.steps)
    .map((s) => s.uses ?? s.name ?? '')

const app = { slug: 'shop', workspaceId: 'ws', name: 'Shop' } as unknown as ApplicationRow

describe('runtime declaration', () => {
  it('reads an absent runtime as container, which is every application stored before PLAN_13', () => {
    expect(runtimeOf(undefined)).toBe('container')
    expect(runtimeOf({})).toBe('container')
    expect(runtimeOf({ runtime: 'nonsense' })).toBe('container')
    expect(runtimeOf({ runtime: 'script' })).toBe('script')
  })

  it('refuses a runtime a driver has nowhere to put', () => {
    // a shell script has no home in a Deployment spec — this is not an
    // approximation of anything, so it is refused rather than degraded
    expect(runtimeSupportedBy('script', 'kubernetes')).toBe(false)
    expect(runtimeSupportedBy('script', 'docker_swarm')).toBe(false)
    expect(runtimeSupportedBy('script', 'ssh')).toBe(true)
    expect(runtimeSupportedBy('script', 'agent')).toBe(true)
    // every target can still run the thing it always ran
    for (const type of Object.keys(RUNTIMES_BY_TARGET)) {
      expect(RUNTIMES_BY_TARGET[type]!.length).toBeGreaterThan(0)
    }
  })
})

describe('the pipeline tail follows the runtime', () => {
  it('builds and pushes an image for a container app, exactly as before', () => {
    const steps = stepsOf(baseInput())
    expect(steps).toContain('docker-build')
    expect(steps).toContain('docker-push')
    expect(steps).not.toContain('upload-artifact')
  })

  it('publishes an artifact and no image when the host runs the process', () => {
    const steps = stepsOf(baseInput({ runtime: 'script' }))
    expect(steps).toContain('upload-artifact')
    expect(steps).not.toContain('docker-build')
    expect(steps).not.toContain('docker-push')
    // the files are what ships, so install + build still have to run in the job
    expect(steps).toContain('Install dependencies')
    expect(steps).toContain('Build')
  })

  it('still runs install and build for a script runtime even when the repo has a Dockerfile', () => {
    // a committed Dockerfile owns the build only when an IMAGE is what we make
    const steps = stepsOf(baseInput({ runtime: 'script', detected: { language: 'javascript', dockerfilePath: 'Dockerfile' } }))
    expect(steps).toContain('Install dependencies')
    expect(steps).toContain('upload-artifact')
    expect(steps).not.toContain('docker-build')
  })

  it('uploads only what the build wrote for a static runtime, never the checkout', () => {
    const def = generatePipeline('simple', baseInput({ runtime: 'static', detected: { framework: 'vite' } })).definition
    const upload = def.jobs.flatMap((j) => j.steps).find((s) => s.uses === 'upload-artifact')
    expect(upload?.with?.path).toBe('/workspace/dist')
    const scoped = generatePipeline(
      'simple',
      baseInput({ runtime: 'static', rootDir: 'apps/web', config: { buildCommand: 'npm run build', outputDir: 'build' } }),
    ).definition
    expect(scoped.jobs.flatMap((j) => j.steps).find((s) => s.uses === 'upload-artifact')?.with?.path).toBe(
      '/workspace/apps/web/build',
    )
  })

  it('ships the whole checkout for a script runtime — guessing a subset drops the file the start command needs', () => {
    const def = generatePipeline('simple', baseInput({ runtime: 'script', rootDir: 'services/api' })).definition
    expect(def.jobs.flatMap((j) => j.steps).find((s) => s.uses === 'upload-artifact')?.with?.path).toBe(
      '/workspace/services/api',
    )
  })
})

describe('deploy config follows the runtime', () => {
  const cfg = { startCommand: 'node server.js', installCommand: 'npm ci --omit=dev', port: 4000 }

  it('writes a pull-and-restart for a container on ssh, unchanged', () => {
    const out = deployConfigFor('ssh', app, 'reg/ws/shop', cfg, 'shop')
    expect(out.image).toBe('reg/ws/shop:{version}')
    expect(String(out.deployScript)).toContain('docker run -d --name shop')
  })

  it('writes a pm2 script that fetches the artifact, and no image at all', () => {
    const out = deployConfigFor('ssh', app, 'reg/ws/shop', { ...cfg, runtime: 'script' }, 'shop')
    expect(out.image).toBeUndefined()
    expect(out.runtime).toBe('script')
    const script = String(out.deployScript)
    expect(script).toContain('IBRAHIM_ARTIFACT_URL')
    expect(script).toContain('pm2 start')
    expect(script).toContain('--strip-components=1')
  })

  it('runs a jar under systemd with the port under the names a JVM framework reads', () => {
    const java = { startCommand: 'java -jar target/*.jar', port: 9090, runtime: 'script' as const }
    // no recipe named: a start command that is plainly a JVM does not get pm2
    const out = deployConfigFor('ssh', app, 'reg/ws/shop', java, 'shop')
    expect(out.scriptRecipe).toBe('java_jar')
    const script = String(out.deployScript)
    expect(script).not.toContain('pm2')
    expect(script).toContain('command -v java')
    // the JVM is the unit's main process, and the glob still expands
    expect(script).toContain("ExecStart=/bin/sh -lc 'exec java -jar target/*.jar'")
    expect(script).toContain('Environment=SERVER_PORT=9090')
    expect(script).toContain('Environment=QUARKUS_HTTP_PORT=9090')
    expect(script).toContain('IBRAHIM_ARTIFACT_URL')
    // 8080, not Node's 3000, when the config names no port
    const bare = deployConfigFor('ssh', app, 'reg/ws/shop', { startCommand: 'java -jar app.jar', runtime: 'script' }, 'shop')
    expect(bare.port).toBe(8080)
    expect(String(bare.deployScript)).toContain('Environment=SERVER_PORT=8080')
    // a recipe somebody chose is theirs, and everything else still defaults to pm2
    expect(deployConfigFor('ssh', app, 'r', { ...java, scriptRecipe: 'pm2' }, 'shop').scriptRecipe).toBe('pm2')
    expect(deployConfigFor('ssh', app, 'r', { ...cfg, runtime: 'script' }, 'shop').scriptRecipe).toBe('pm2')
    // the plain systemd recipe is byte-for-byte what it was
    expect(scriptDeployScript('systemd', { slug: 'shop', cfg })).not.toContain('SERVER_PORT')
  })

  it('generates nothing for `custom` — an unrequested script is one the operator must read before deleting', () => {
    expect(scriptDeployScript('custom', { slug: 'shop', cfg })).toBe('')
    const out = deployConfigFor('ssh', app, 'reg/ws/shop', { ...cfg, runtime: 'script', scriptRecipe: 'custom' }, 'shop')
    expect(out.deployScript).toBe('')
  })

  it('keeps an operator’s own script instead of regenerating over it', () => {
    const mine = 'echo mine'
    const out = deployConfigFor('ssh', app, 'reg/ws/shop', { ...cfg, runtime: 'script', deployScript: mine }, 'shop')
    expect(out.deployScript).toBe(mine)
  })

  it('points a web site that proxies to the app at the release port, only when one exists (BARE_HOST W4)', () => {
    const pm2 = scriptDeployScript('pm2', { slug: 'shop', cfg: { ...cfg, port: 4100 } })
    expect(pm2).toContain("ibrahim-agent upstream 'shop' 4100")
    // guarded on the placeholder the agent writes when a site names the app
    expect(pm2).toContain("[ -d '/srv/ibrahim/apps/shop' ] || [ -e '/etc/traefik/dynamic/ibrahim-app-shop.yml' ]")
    expect(pm2).toContain('command -v ibrahim-agent')
    // the recipe's own default port when the config names none
    expect(scriptDeployScript('java_jar', { slug: 'api', cfg: { ...cfg, port: undefined } })).toContain("upstream 'api' 8080")
    expect(scriptDeployScript('python_venv', { slug: 'py', cfg: { ...cfg, port: undefined } })).toContain("upstream 'py' 8000")
    // the upstream comes after the process was started
    expect(pm2.indexOf('pm2 save')).toBeLessThan(pm2.indexOf('ibrahim-agent upstream'))
  })

  it('fails a script deploy loudly when the build published nothing to fetch', () => {
    // the alternative is a "successful" deploy that restarted the previous release
    expect(scriptDeployScript('pm2', { slug: 'shop', cfg })).toContain('no artifact was published by this build')
  })

  it('copies a static build into a web root without installing a web server', () => {
    const script = staticDeployScript({ slug: 'shop', cfg, webRoot: '/var/www/shop' })
    expect(script).toContain("rsync -a --delete")
    expect(script).toContain("'/var/www/shop/'")
    expect(script).not.toMatch(/apt-get|yum install/)
  })

  it('leaves the container path for kubernetes and swarm untouched by the runtime field', () => {
    const k8s = deployConfigFor('kubernetes', app, 'reg/ws/shop', { ...cfg, runtime: 'script' }, 'ns')
    expect(k8s.deployment).toBe('shop')
    expect(k8s.image).toBe('reg/ws/shop:{version}')
    const swarm = deployConfigFor('docker_swarm', app, 'reg/ws/shop', { ...cfg, runtime: 'script' }, 'ns')
    expect(swarm.service).toBe('shop')
    expect(swarm.deployScript).toBeUndefined()
  })
})
