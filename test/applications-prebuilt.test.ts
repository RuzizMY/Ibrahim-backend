import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { deployTargets, deployments, servicesDeploy } from '../src/db/schema/deployments.js'
import { assertPrebuiltConfig, deployConfigFor, prebuiltDeployScript } from '../src/modules/applications/provision.js'
import { prebuiltImageOf, prebuiltTagOf } from '../src/modules/applications/recipes.js'
import { appConfigSchema } from '../src/modules/applications/schemas.js'
import type { ApplicationRow } from '../src/modules/applications/service.js'
import { envKeysEnv } from '../src/modules/deployments/drivers.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * A prebuilt image as an application's source — Debezium, a Postgres, anything
 * somebody else already built.
 *
 * What can lie here: an image name that is really a shell command, a registry
 * of ours demanded for an image that was never in it, a container started
 * without the variables that are its only configuration, and a Deploy that
 * quietly runs `latest` when a tag was asked for.
 */

const app = { slug: 'cdc', workspaceId: 'ws', name: 'CDC' } as unknown as ApplicationRow
const IMAGE = 'quay.io/debezium/connect'

// ---- pure --------------------------------------------------------------------------------

describe('image reference', () => {
  const ok = (image: string) => appConfigSchema.safeParse({ image }).success

  it('takes a registry path, with or without a port', () => {
    expect(ok('nginx')).toBe(true)
    expect(ok(IMAGE)).toBe(true)
    expect(ok('registry.local:5000/team/app')).toBe(true)
  })

  it('refuses a tag in the name and anything a shell would read', () => {
    expect(ok('nginx:1.27')).toBe(false)
    expect(ok('nginx; rm -rf /')).toBe(false)
    expect(ok('$(whoami)/app')).toBe(false)
    expect(ok('Nginx')).toBe(false)
    expect(appConfigSchema.safeParse({ image: IMAGE, imageTag: '3.0 && id' }).success).toBe(false)
    expect(appConfigSchema.safeParse({ image: IMAGE, imageTag: '3.0' }).success).toBe(true)
  })

  it('reads an absent image as "built here" and an absent tag as latest', () => {
    expect(prebuiltImageOf({})).toBeNull()
    expect(prebuiltImageOf({ image: '  ' })).toBeNull()
    expect(prebuiltImageOf({ image: IMAGE })).toBe(IMAGE)
    expect(prebuiltTagOf({ image: IMAGE })).toBe('latest')
    expect(prebuiltTagOf({ image: IMAGE, imageTag: '3.0' })).toBe('3.0')
  })

  it('refuses an application that would both build a repository and run someone else’s image', () => {
    expect(() => assertPrebuiltConfig({ image: IMAGE }, true)).toThrow(/not both/)
    expect(() => assertPrebuiltConfig({ image: IMAGE, runtime: 'script' }, false)).toThrow(/container/)
    expect(() => assertPrebuiltConfig({ image: IMAGE }, false)).not.toThrow()
    expect(() => assertPrebuiltConfig({}, true)).not.toThrow()
  })
})

describe('deploy config for a prebuilt image', () => {
  it('names the image as given and asks for no pull secret of ours on kubernetes', () => {
    const out = deployConfigFor('kubernetes', app, IMAGE, { image: IMAGE, port: 8083 }, 'data')
    expect(out).toMatchObject({ image: `${IMAGE}:{version}`, deployment: 'cdc', port: 8083 })
    expect(out.imagePullSecret).toBeUndefined()
    // an image we build still gets it
    expect(deployConfigFor('kubernetes', app, 'reg/ws/cdc', { port: 3000 }, 'data').imagePullSecret).toBe('ibrahim-registry')
  })

  it('publishes no port when the image declares none — a guessed 3000 answers nothing', () => {
    const ssh = deployConfigFor('ssh', app, IMAGE, { image: IMAGE }, 'ns')
    expect(ssh.port).toBeUndefined()
    expect(String(ssh.deployScript)).not.toContain(' -p ')
    const swarm = deployConfigFor('docker_swarm', app, IMAGE, { image: IMAGE }, 'ns')
    expect(swarm).toEqual({ service: 'cdc', image: `${IMAGE}:{version}`, replicas: 1 })
    // an image we build keeps the default it always had
    expect(deployConfigFor('ssh', app, 'reg/ws/cdc', {}, 'ns').port).toBe(3000)
  })

  it('writes a script that pulls the tag and still carries the identity block', () => {
    const script = String(deployConfigFor('agent', app, IMAGE, { image: IMAGE, port: 8083 }, 'ns').deployScript)
    expect(script).toBe(prebuiltDeployScript('cdc', IMAGE, 8083))
    expect(script).toContain(`docker pull ${IMAGE}:{version}`)
    expect(script).toContain('-p 8083:8083')
    expect(script).toContain('IBRAHIM_APP_ID')
  })
})

describe('variables reach the container', () => {
  it('names only well-formed variables, so a key can never become a flag', () => {
    expect(envKeysEnv({ BOOTSTRAP_SERVERS: 'k:9092', GROUP_ID: '1', 'bad key': 'x', '-v': 'y' })).toEqual({
      IBRAHIM_ENV_KEYS: 'BOOTSTRAP_SERVERS GROUP_ID',
    })
  })

  it('forwards every named variable by NAME when the script actually runs', () => {
    // a `docker` that records what it was asked to do, first on PATH
    const bin = mkdtempSync(join(tmpdir(), 'ibrahim-prebuilt-'))
    const record = join(bin, 'calls.log')
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >> "${record}"\nif [ "$1" = run ]; then echo "GROUP_ID=$GROUP_ID" >> "${record}"; fi\n`)
    chmodSync(join(bin, 'docker'), 0o755)

    const script = prebuiltDeployScript('cdc', IMAGE, 8083).replaceAll('{version}', '3.0')
    execFileSync('bash', ['-c', script], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        IBRAHIM_APP_ID: 'app-1',
        BOOTSTRAP_SERVERS: 'kafka:9092',
        GROUP_ID: 'secret value with spaces',
        ...envKeysEnv({ BOOTSTRAP_SERVERS: '', GROUP_ID: '' }),
      },
    })
    const calls = execFileSync('cat', [record]).toString()
    expect(calls).toContain(`pull ${IMAGE}:3.0`)
    const run = calls.split('\n').find((line) => line.startsWith('run '))!
    expect(run).toContain('-e BOOTSTRAP_SERVERS -e GROUP_ID')
    expect(run).toContain('-p 8083:8083')
    expect(run.endsWith(`${IMAGE}:3.0`)).toBe(true)
    // the value travelled in the environment, never on the command line
    expect(run).not.toContain('secret value')
    expect(calls).toContain('GROUP_ID=secret value with spaces')
  })

  it('still runs when the driver named no variables at all', () => {
    const bin = mkdtempSync(join(tmpdir(), 'ibrahim-prebuilt-'))
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, 'docker'), 0o755)
    const script = `set -eu\n${prebuiltDeployScript('cdc', IMAGE, undefined).replaceAll('{version}', 'latest')}`
    expect(() =>
      execFileSync('bash', ['-c', script], { env: { PATH: `${bin}:${process.env.PATH ?? ''}`, IBRAHIM_APP_ID: 'a', IBRAHIM_ENVIRONMENT: 'p', OTEL_SERVICE_NAME: 's', OTEL_RESOURCE_ATTRIBUTES: 'r' } }),
    ).not.toThrow()
  })
})

// ---- live --------------------------------------------------------------------------------

const run = Date.now()
let server: FastifyInstance
let owner: { cookie: string; workspaceId: string }
let targetId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  server = await buildApp()
  await server.ready()
  const reg = await server.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-prebuilt@example.com`, password: 'correct-horse-battery', name: 'prebuilt' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await server.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
  const [target] = await db
    .insert(deployTargets)
    .values({ workspaceId: owner.workspaceId, name: `docker-host-${run}`, type: 'ssh', config: { host: '127.0.0.1', port: 22, user: 'deploy' } })
    .returning()
  targetId = target!.id
}, 60_000)

afterAll(async () => {
  await server?.close()
  await closeQueues()
  await closeDb()
})

describe('an application made from an image', () => {
  let appId: string
  let appSlug: string

  it('is created with no repository and no registry configured', async () => {
    const res = await server.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: {
          name: `Debezium ${run}`,
          kind: 'docker',
          targetId,
          config: { image: IMAGE, imageTag: '3.0', port: 8083 },
          vars: [{ key: 'BOOTSTRAP_SERVERS', value: 'kafka:9092' }],
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().projectId ?? null).toBeNull()
    appId = res.json().id
    appSlug = res.json().slug
  })

  it('refuses a build-time variable — there is no build', async () => {
    const res = await server.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: { name: `Nope ${run}`, targetId, config: { image: IMAGE }, vars: [{ key: 'NPM_TOKEN', value: 'x', scope: 'build' }] },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error?.code ?? res.json().code).toBe('build_secret_needs_repository')
  })

  it('provisions a deploy service that runs the image as named', async () => {
    const res = await server.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/provision` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().imageBase).toBe(IMAGE)
    const [service] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, res.json().serviceId))
    const cfg = service!.deployConfig as Record<string, unknown>
    expect(cfg.image).toBe(`${IMAGE}:{version}`)
    expect(cfg.deployScript).toBe(prebuiltDeployScript(appSlug, IMAGE, 8083))
    expect(service!.healthCheck).toEqual({ type: 'tcp', port: 8083 })
  })

  it('refuses a deploy without cache: a prebuilt image has nothing to build', async () => {
    const res = await server.inject(
      asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production', noCache: true } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('nothing_to_build')
  })

  it('deploys the configured tag, and the tag asked for when one is named', async () => {
    const plain = await server.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production' } }))
    expect(plain.statusCode, plain.body).toBe(202)
    expect(plain.json().runId).toBeNull()
    const [first] = await db.select().from(deployments).where(eq(deployments.id, plain.json().deploymentId))
    expect(first!.version).toBe('3.0')

    const pinned = await server.inject(
      asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { tag: '3.1', confirmEnvironment: 'production' } }),
    )
    expect(pinned.statusCode, pinned.body).toBe(202)
    const [second] = await db.select().from(deployments).where(eq(deployments.id, pinned.json().deploymentId))
    expect(second!.version).toBe('3.1')
  })

  it('follows an edited image while the stored script is still the generated one', async () => {
    const patch = await server.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/applications/${appId}`,
        payload: { config: { image: 'quay.io/debezium/server', imageTag: '3.0', port: 8080 } },
      }),
    )
    expect(patch.statusCode, patch.body).toBe(200)
    const res = await server.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/provision` }))
    const [service] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, res.json().serviceId))
    const cfg = service!.deployConfig as Record<string, unknown>
    expect(cfg.image).toBe('quay.io/debezium/server:{version}')
    expect(String(cfg.deployScript)).toContain('-p 8080:8080')
    expect(service!.healthCheck).toEqual({ type: 'tcp', port: 8080 })
  })

  it('leaves a script the operator edited alone', async () => {
    const res = await server.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/provision` }))
    const serviceId = res.json().serviceId
    const [before] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId))
    const mine = `${String((before!.deployConfig as Record<string, unknown>).deployScript)}\n# + my volume`
    await db
      .update(servicesDeploy)
      .set({ deployConfig: { ...(before!.deployConfig as object), deployScript: mine } })
      .where(eq(servicesDeploy.id, serviceId))
    await server.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/applications/${appId}`, payload: { config: { image: IMAGE, port: 8083 } } }),
    )
    await server.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/provision` }))
    const [after] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId))
    expect((after!.deployConfig as Record<string, unknown>).deployScript).toBe(mine)
  })

  it('refuses to connect a repository to it afterwards', async () => {
    const res = await server.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: { name: `Both ${run}`, targetId, config: { image: IMAGE }, projectId: '00000000-0000-4000-8000-000000000009' },
      }),
    )
    expect(res.statusCode).toBe(400)
  })
})
