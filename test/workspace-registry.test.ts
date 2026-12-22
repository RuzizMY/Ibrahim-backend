import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import {
  credentialsFor,
  dockerConfigJson,
  imageBaseForWorkspace,
  normalizeRegistryPath,
  normalizeRegistryServer,
  registryConfiguredFor,
} from '../src/modules/applications/registry.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * KUBERNETES.md §28 CS4 — the workspace's own registry.
 *
 * Resolution is workspace → env → none. The test env sets `REGISTRY_SERVER`, so
 * a fresh workspace starts on the deployment default, a saved registry overrides
 * it, and removing it falls back — and the image name changes shape with the
 * source, because the `ws-<id>` namespace is a boundary only a SHARED registry needs.
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `reg${run}@example.com`, password: 'correct-horse-battery', name: 'reg' },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('normalizing', () => {
  it('reduces a URL to host[:port]', () => {
    expect(normalizeRegistryServer('https://GHCR.io/')).toBe('ghcr.io')
    expect(normalizeRegistryServer('registry.example.com:5000/v2/')).toBe('registry.example.com:5000')
    expect(() => normalizeRegistryServer('not a host')).toThrow(/host name/)
  })

  it('refuses Amazon ECR by name', () => {
    expect(() => normalizeRegistryServer('123456789012.dkr.ecr.eu-west-1.amazonaws.com')).toThrow(/12 hours/)
    expect(() => normalizeRegistryServer('public.ecr.aws')).toThrow(/ECR/)
  })

  it('accepts repository paths and refuses anything else', () => {
    expect(normalizeRegistryPath('/My-Org/apps/')).toBe('my-org/apps')
    expect(normalizeRegistryPath('')).toBe('')
    expect(() => normalizeRegistryPath('my org')).toThrow(/path prefix/)
  })
})

describe('dockerConfigJson', () => {
  it('keys by the server', () => {
    const cfg = JSON.parse(dockerConfigJson({ server: 'ghcr.io', username: 'bot', password: 'pw' }))
    expect(Object.keys(cfg.auths)).toEqual(['ghcr.io'])
    expect(Buffer.from(cfg.auths['ghcr.io'].auth, 'base64').toString()).toBe('bot:pw')
  })

  it('Docker Hub is written under its legacy index URL too', () => {
    const cfg = JSON.parse(dockerConfigJson({ server: 'docker.io', username: 'bot', password: 'pw' }))
    expect(Object.keys(cfg.auths)).toEqual(['https://index.docker.io/v1/', 'docker.io'])
  })
})

describe('resolution order', () => {
  it('a fresh workspace is on the deployment default, tenant-namespaced', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/registry' }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ source: 'env', server: 'registry.test:5000' })
    expect(await imageBaseForWorkspace(owner.workspaceId, 'shop')).toBe(`registry.test:5000/ws-${owner.workspaceId}/shop`)
  })

  it('saving one overrides it: own naming, own credentials, password never returned', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: '/api/v1/registry',
        payload: { server: 'https://ghcr.io', pathPrefix: 'Acme', username: 'bot', password: 's3cret-token' },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.registry).toEqual({
      source: 'workspace',
      server: 'ghcr.io',
      pathPrefix: 'acme',
      username: 'bot',
      hasPassword: true,
      imageExample: 'ghcr.io/acme/my-app:<commit>',
    })
    expect(res.body).not.toContain('s3cret-token')
    // no kubernetes target in this workspace: nothing to refresh, and that is an answer
    expect(body.pullSecrets).toEqual([])

    expect(await registryConfiguredFor(owner.workspaceId)).toBe(true)
    expect(await imageBaseForWorkspace(owner.workspaceId, 'shop')).toBe('ghcr.io/acme/shop')
    expect(await credentialsFor(owner.workspaceId)).toEqual({ server: 'ghcr.io', username: 'bot', password: 's3cret-token' })
  })

  it('an edit with a blank password keeps the stored one — for the same server only', async () => {
    await app.inject(asOwner({ method: 'PUT', url: '/api/v1/registry', payload: { server: 'ghcr.io', pathPrefix: 'acme', username: 'bot2' } }))
    expect(await credentialsFor(owner.workspaceId)).toEqual({ server: 'ghcr.io', username: 'bot2', password: 's3cret-token' })

    await app.inject(asOwner({ method: 'PUT', url: '/api/v1/registry', payload: { server: 'registry.gitlab.com', username: 'bot2' } }))
    expect(await credentialsFor(owner.workspaceId)).toEqual({ server: 'registry.gitlab.com', username: 'bot2', password: '' })
    expect(await imageBaseForWorkspace(owner.workspaceId, 'shop')).toBe('registry.gitlab.com/shop')
  })

  it('ECR is refused at the route, and nothing is stored', async () => {
    const res = await app.inject(
      asOwner({ method: 'PUT', url: '/api/v1/registry', payload: { server: '123456789012.dkr.ecr.us-east-1.amazonaws.com', username: 'AWS', password: 'x' } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('registry_ecr_unsupported')
    expect((await credentialsFor(owner.workspaceId))?.server).toBe('registry.gitlab.com')
  })

  it('removing it falls back to the deployment default', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: '/api/v1/registry' }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().registry).toMatchObject({ source: 'env', server: 'registry.test:5000' })
    expect(await imageBaseForWorkspace(owner.workspaceId, 'shop')).toBe(`registry.test:5000/ws-${owner.workspaceId}/shop`)
  })
})
