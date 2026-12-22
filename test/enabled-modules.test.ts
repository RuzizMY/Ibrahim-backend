import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { MODULE_KEYS, parseEnabledModules } from '../src/lib/modules.js'
import { disabledModules, isModuleEnabled } from '../src/lib/enabled-modules.js'
import { invalidateAccess } from '../src/modules/teams/access.js'
import { toolAllowed } from '../src/modules/assistant/tool-modules.js'
import { apiPlugins, rootPlugins } from '../src/modules/index.js'

/**
 * ENABLED_MODULES — a deployment turns whole modules off: their routes are never
 * mounted, and `/me/access` reports them so the frontend hides them.
 */

describe('parseEnabledModules', () => {
  it('blank or unset means every module', () => {
    expect(parseEnabledModules(undefined)).toBeNull()
    expect(parseEnabledModules('')).toBeNull()
    expect(parseEnabledModules(' , ,')).toBeNull()
  })

  it('parses a comma list, trimming and in catalogue order', () => {
    expect(parseEnabledModules(' fleet, apps ,OBSERVE,alerts')).toEqual(['apps', 'observe', 'alerts', 'fleet'])
    expect(parseEnabledModules('apps,apps')).toEqual(['apps'])
  })

  it('refuses an unknown key and names it', () => {
    expect(() => parseEnabledModules('apps,obsrve')).toThrow(/"obsrve"/)
    expect(() => parseEnabledModules('apps,obsrve')).toThrow(/known: apps, observe/)
  })

  it('every registry entry names a real module or core', () => {
    for (const e of [...apiPlugins, ...rootPlugins]) {
      if (e.module !== null) expect(MODULE_KEYS).toContain(e.module)
    }
  })
})

describe('a deployment with modules disabled', () => {
  let app: FastifyInstance
  let cookie: string
  let workspaceId: string
  const original = config.ENABLED_MODULES

  beforeAll(async () => {
    ;(config as { ENABLED_MODULES: typeof original }).ENABLED_MODULES = ['apps', 'observe', 'alerts', 'fleet']
    app = await buildApp()
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `em${Date.now()}@example.com`, password: 'correct-horse-battery', name: 'em' },
    })
    expect(res.statusCode, res.body).toBe(201)
    cookie = res.headers['set-cookie'] as string
    const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
    workspaceId = me.workspaces[0].id
    // the access cache is shared through Redis; start from a fresh answer
    await invalidateAccess(workspaceId)
  })

  afterAll(async () => {
    ;(config as { ENABLED_MODULES: typeof original }).ENABLED_MODULES = original
    await app?.close()
    await closeDb()
  })

  const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie, 'x-workspace-id': workspaceId } })

  it('reads the switch', () => {
    expect(isModuleEnabled('apps')).toBe(true)
    expect(isModuleEnabled(null)).toBe(true)
    expect(isModuleEnabled('support')).toBe(false)
    expect(disabledModules()).toContain('support')
    expect(disabledModules()).not.toContain('fleet')
  })

  it("a disabled module's routes 404; enabled and core ones answer", async () => {
    expect((await get('/api/v1/support/cases')).statusCode).toBe(404)
    expect((await get('/api/v1/workflows')).statusCode).toBe(404)
    expect((await get('/api/v1/dashboards')).statusCode).toBe(404)
    expect((await get('/api/v1/alert-rules')).statusCode).toBe(200)
    expect((await get('/api/v1/applications')).statusCode).toBe(200)
    expect((await get('/api/v1/auth/me')).statusCode).toBe(200)
  })

  it('/me/access marks disabled modules none and lists them', async () => {
    const res = await get('/api/v1/me/access')
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.disabledModules).toEqual(expect.arrayContaining(['support', 'workflows', 'dashboards']))
    expect(body.disabledModules).not.toContain('apps')
    // the owner is privileged, and still gets none — there is nothing there
    expect(body.modules.support).toBe('none')
    expect(body.modules.apps).toBe('manage')
  })

  it('assistant tools of a disabled module are not offered', () => {
    expect(toolAllowed({ name: 'searchSupportCases', risk: 'read' }, null)).toBe(false)
    expect(toolAllowed({ name: 'listApplications', risk: 'read' }, null)).toBe(true)
  })
})
