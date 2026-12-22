import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { moduleGrants } from '../src/db/schema/teams.js'
import { k8sRoleBindings } from '../src/db/schema/k8s.js'
import { requiredLevel, moduleForScope } from '../src/lib/modules.js'
import { invalidateAccess } from '../src/modules/teams/access.js'
import { listBindingsForSubject } from '../src/modules/k8s/rbac.js'
import { onCallAt, rotationSlot, upcomingShifts } from '../src/modules/teams/oncall.js'
import { normalizePatch, parseEqFilter } from '../src/modules/teams/scim.js'
import { toolModule } from '../src/modules/assistant/tool-modules.js'

/**
 * docs/TEAMS.md TM1-TM4 — teams, module access, ownership, per-object grants,
 * service-account tokens, on-call and SCIM, end to end through the HTTP API.
 */

let app: FastifyInstance
const run = Date.now()
const email = (who: string) => `t${run}-${who}@example.com`
const PASSWORD = 'correct-horse-battery'

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let editor: Actor // in Platform
let outsider: Actor // editor, in no team
let viewer: Actor // viewer, in Platform
let platformId: string

async function register(who: string): Promise<Actor> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: email(who), password: PASSWORD, name: who } })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
}

/** acts in OWNER's workspace */
const as = (a: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: a.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})
const call = (a: Actor, opts: InjectOptions) => app.inject(as(a, opts))
const token = (t: string, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${t}`, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function join(a: Actor, role: 'editor' | 'viewer') {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/workspaces/${owner.workspaceId}/members`,
    headers: { cookie: owner.cookie },
    payload: { email: email(a === editor ? 'editor' : a === viewer ? 'viewer' : 'outsider'), role },
  })
  expect(res.statusCode, res.body).toBe(201)
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  editor = await register('editor')
  outsider = await register('outsider')
  viewer = await register('viewer')
  await join(editor, 'editor')
  await join(outsider, 'editor')
  await join(viewer, 'viewer')
})

afterAll(async () => {
  await app.close()
  await closeDb()
})

describe('module catalogue (pure)', () => {
  it('derives the level from the method and the catalogue', () => {
    expect(requiredLevel('fleet', 'GET', '/api/v1/infra/nodes')).toBe('view')
    expect(requiredLevel('fleet', 'POST', '/api/v1/infra/nodes')).toBe('operate')
    expect(requiredLevel('fleet', 'PUT', '/api/v1/infra/nodes/:id/policy')).toBe('manage')
    expect(requiredLevel('observe', 'POST', '/api/v1/telemetry/logs/search')).toBe('view')
    expect(requiredLevel('apps', 'POST', '/api/v1/git-connections')).toBeNull()
    expect(moduleForScope('read:support')).toBe('support')
    expect(moduleForScope('read:infra')).toBe('fleet')
  })

  it('maps every assistant tool family onto a module', () => {
    expect(toolModule('listNodes')).toBe('fleet')
    expect(toolModule('searchLogs')).toBe('observe')
    expect(toolModule('rollbackDeployment')).toBe('apps')
    expect(toolModule('searchAuditLog')).toBeNull()
  })
})

describe('TM1 — teams and members', () => {
  it('lets only an admin create a team', async () => {
    expect((await call(editor, { method: 'POST', url: '/api/v1/teams', payload: { name: 'Nope' } })).statusCode).toBe(403)
    const res = await call(owner, { method: 'POST', url: '/api/v1/teams', payload: { name: 'Platform Team' } })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().slug).toBe('platform-team')
    platformId = res.json().id
    const dup = await call(owner, { method: 'POST', url: '/api/v1/teams', payload: { name: 'Platform Team' } })
    expect(dup.statusCode).toBe(409)
  })

  it('adds members; a maintainer can add members but not maintainers', async () => {
    const add = (a: Actor, userId: string, teamRole = 'member') =>
      call(a, { method: 'POST', url: `/api/v1/teams/${platformId}/members`, payload: { userId, teamRole } })
    expect((await add(owner, editor.userId, 'maintainer')).statusCode).toBe(201)
    expect((await add(editor, outsider.userId, 'maintainer')).statusCode).toBe(403)
    expect((await add(editor, viewer.userId)).statusCode).toBe(201)
    expect((await add(editor, viewer.userId)).statusCode).toBe(409)
    // someone outside the workspace cannot be added
    expect((await add(owner, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(400)
    const team = (await call(viewer, { method: 'GET', url: `/api/v1/teams/${platformId}` })).json()
    expect(team.members.map((m: { userId: string }) => m.userId).sort()).toEqual([editor.userId, viewer.userId].sort())
    const list = (await call(viewer, { method: 'GET', url: '/api/v1/teams' })).json()
    expect(list.items.find((t: { id: string }) => t.id === platformId).memberCount).toBe(2)
  })
})

describe('TM2 — module access', () => {
  it('an open module behaves exactly as before', async () => {
    expect((await call(outsider, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(200)
    expect((await call(viewer, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(200)
    const me = (await call(outsider, { method: 'GET', url: '/api/v1/me/access' })).json()
    expect(me.modules.fleet).toBe('manage')
  })

  it('restricting a module locks out everyone without a grant, except admins', async () => {
    expect((await call(editor, { method: 'PUT', url: '/api/v1/access/modules/fleet', payload: { restricted: true } })).statusCode).toBe(403)
    const res = await call(owner, { method: 'PUT', url: '/api/v1/access/modules/fleet', payload: { restricted: true } })
    expect(res.statusCode, res.body).toBe(200)
    const denied = await call(outsider, { method: 'GET', url: '/api/v1/infra/nodes' })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error.code).toBe('module_restricted')
    expect((await call(owner, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(200)
    // other modules untouched
    expect((await call(outsider, { method: 'GET', url: '/api/v1/services' })).statusCode).toBe(200)
  })

  it('a team grant opens it at the granted level, capped by the role (D1)', async () => {
    const g = await call(owner, {
      method: 'POST',
      url: '/api/v1/access/grants',
      payload: { subjectKind: 'team', subjectId: platformId, module: 'fleet', level: 'view' },
    })
    expect(g.statusCode, g.body).toBe(201)
    expect((await call(editor, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(200)
    const post = await call(editor, { method: 'POST', url: '/api/v1/infra/nodes', payload: { name: 'n1' } })
    expect(post.statusCode).toBe(403)
    expect(post.json().error.code).toBe('module_restricted')

    // raise the team to manage: the editor can write, the viewer is still a viewer
    await call(owner, {
      method: 'POST',
      url: '/api/v1/access/grants',
      payload: { subjectKind: 'team', subjectId: platformId, module: 'fleet', level: 'manage' },
    })
    expect((await call(editor, { method: 'POST', url: '/api/v1/infra/nodes', payload: { name: 'n1' } })).statusCode).toBe(201)
    const viewerAccess = (await call(viewer, { method: 'GET', url: '/api/v1/me/access' })).json()
    expect(viewerAccess.modules.fleet).toBe('view')
    expect((await call(viewer, { method: 'POST', url: '/api/v1/infra/nodes', payload: { name: 'n2' } })).statusCode).toBe(403)
  })

  it('grants union across a direct grant and teams; an expired grant counts for nothing', async () => {
    await db.insert(moduleGrants).values({
      workspaceId: owner.workspaceId,
      subjectKind: 'user',
      subjectId: outsider.userId,
      module: 'fleet',
      level: 'operate',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    })
    await invalidateAccess(owner.workspaceId)
    expect((await call(outsider, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(403)
    // the API refuses a past expiry outright
    const past = await call(owner, {
      method: 'POST',
      url: '/api/v1/access/grants',
      payload: { subjectKind: 'user', subjectId: outsider.userId, module: 'fleet', level: 'view', expiresAt: new Date(Date.now() - 1000).toISOString() },
    })
    expect(past.statusCode).toBe(400)
    const ok = await call(owner, {
      method: 'POST',
      url: '/api/v1/access/grants',
      payload: { subjectKind: 'user', subjectId: outsider.userId, module: 'fleet', level: 'view', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    })
    expect(ok.statusCode, ok.body).toBe(201)
    expect((await call(outsider, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(200)
  })

  it('"check access as" names the grant behind each answer', async () => {
    const res = await call(owner, { method: 'GET', url: `/api/v1/access/simulate?userId=${editor.userId}` })
    expect(res.statusCode, res.body).toBe(200)
    const fleet = res.json().modules.find((m: { key: string }) => m.key === 'fleet')
    expect(fleet).toMatchObject({ restricted: true, level: 'manage' })
    expect(fleet.via[0]).toMatchObject({ kind: 'team', id: platformId, name: 'Platform Team' })
    expect((await call(editor, { method: 'GET', url: `/api/v1/access/simulate?userId=${owner.userId}` })).statusCode).toBe(403)
  })

  it('a realtime ticket for a restricted module is refused', async () => {
    const res = await call(viewer, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [`alerts:${owner.workspaceId}`] } })
    expect(res.statusCode).toBe(201)
    await call(owner, { method: 'PUT', url: '/api/v1/access/modules/alerts', payload: { restricted: true } })
    const denied = await call(viewer, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [`alerts:${owner.workspaceId}`] } })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error.code).toBe('module_restricted')
    await call(owner, { method: 'PUT', url: '/api/v1/access/modules/alerts', payload: { restricted: false } })
  })
})

describe('TM1 — ownership', () => {
  let nodeId: string

  it('a maintainer can hand an object to their team; ?team= filters by it', async () => {
    const node = await call(owner, { method: 'POST', url: '/api/v1/infra/nodes', payload: { name: 'owned-node' } })
    expect(node.statusCode, node.body).toBe(201)
    nodeId = node.json().id
    expect(
      (await call(outsider, { method: 'PUT', url: `/api/v1/owners/infra_node/${nodeId}`, payload: { teamId: platformId } })).statusCode,
    ).toBe(403)
    const put = await call(editor, { method: 'PUT', url: `/api/v1/owners/infra_node/${nodeId}`, payload: { teamId: platformId } })
    expect(put.statusCode, put.body).toBe(200)

    const mine = (await call(editor, { method: 'GET', url: '/api/v1/infra/nodes?team=mine' })).json()
    expect(mine.items.map((n: { id: string }) => n.id)).toEqual([nodeId])
    const unowned = (await call(editor, { method: 'GET', url: '/api/v1/infra/nodes?team=unowned' })).json()
    expect(unowned.items.map((n: { id: string }) => n.id)).not.toContain(nodeId)
    const owners = (await call(viewer, { method: 'GET', url: `/api/v1/owners?resourceType=infra_node&ids=${nodeId}` })).json()
    expect(owners.items[0].team.slug).toBe('platform-team')
    // a foreign id is not ownable
    const bogus = await call(owner, {
      method: 'PUT',
      url: '/api/v1/owners/infra_node/00000000-0000-4000-8000-000000000000',
      payload: { teamId: platformId },
    })
    expect(bogus.statusCode).toBe(404)
  })

  it('TM3 — granting an object restricts it to its grantees', async () => {
    const g = await call(owner, {
      method: 'POST',
      url: `/api/v1/access/objects/infra_node/${nodeId}/grants`,
      payload: { subjectKind: 'team', subjectId: platformId, level: 'view' },
    })
    expect(g.statusCode, g.body).toBe(201)
    expect(g.json().restrictedNow).toBe(true)
    // outsider has fleet:view through a direct grant, but not this node
    expect((await call(outsider, { method: 'GET', url: `/api/v1/infra/nodes/${nodeId}` })).statusCode).toBe(404)
    const list = (await call(outsider, { method: 'GET', url: '/api/v1/infra/nodes' })).json()
    expect(list.items.map((n: { id: string }) => n.id)).not.toContain(nodeId)
    expect((await call(editor, { method: 'GET', url: `/api/v1/infra/nodes/${nodeId}` })).statusCode).toBe(200)
    // view on the object: the editor cannot change it even with fleet:manage
    const patch = await call(editor, { method: 'PATCH', url: `/api/v1/infra/nodes/${nodeId}`, payload: { name: 'x' } })
    expect(patch.statusCode).toBe(403)
    expect(patch.json().error.code).toBe('object_restricted')
    expect((await call(owner, { method: 'GET', url: `/api/v1/infra/nodes/${nodeId}` })).statusCode).toBe(200)

    const grants = (await call(owner, { method: 'GET', url: `/api/v1/access/objects/infra_node/${nodeId}` })).json()
    const del = await call(owner, { method: 'DELETE', url: `/api/v1/access/objects/grants/${grants.grants[0].id}` })
    expect(del.statusCode).toBe(204)
    expect((await call(outsider, { method: 'GET', url: `/api/v1/infra/nodes/${nodeId}` })).statusCode).toBe(200)
  })
})

describe('TM3 — kubernetes team bindings', () => {
  it('a binding on a team reaches its members', async () => {
    await db.insert(k8sRoleBindings).values({
      workspaceId: owner.workspaceId,
      subjectType: 'team',
      subjectId: platformId,
      namespacePattern: 'platform-*',
      verbs: ['restart'],
    })
    const forEditor = await listBindingsForSubject(owner.workspaceId, editor.userId)
    expect(forEditor.some((b) => b.subjectType === 'team' && b.namespacePattern === 'platform-*')).toBe(true)
    expect(await listBindingsForSubject(owner.workspaceId, outsider.userId)).toHaveLength(0)
  })
})

describe('TM4 — team service-account tokens', () => {
  it('a maintainer mints a token whose access is the team grants', async () => {
    const res = await call(editor, {
      method: 'POST',
      url: `/api/v1/teams/${platformId}/tokens`,
      payload: { name: 'ci', scopes: ['read:*', 'write:infra'] },
    })
    expect(res.statusCode, res.body).toBe(201)
    const secret = res.json().token as string
    expect((await app.inject(token(secret, { method: 'GET', url: '/api/v1/infra/nodes' }))).statusCode).toBe(200)

    // restrict observe with no grant to the team → the token is refused there
    await call(owner, { method: 'PUT', url: '/api/v1/access/modules/observe', payload: { restricted: true } })
    const denied = await app.inject(token(secret, { method: 'GET', url: '/api/v1/services' }))
    expect(denied.statusCode).toBe(403)
    await call(owner, { method: 'PUT', url: '/api/v1/access/modules/observe', payload: { restricted: false } })

    // the service account is hidden from the team member list and cannot be made an admin
    const team = (await call(owner, { method: 'GET', url: `/api/v1/teams/${platformId}` })).json()
    expect(team.members.map((m: { userId: string }) => m.userId)).not.toContain(team.serviceAccountId)
    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${owner.workspaceId}/members/${team.serviceAccountId}`,
      headers: { cookie: owner.cookie },
      payload: { role: 'admin' },
    })
    expect(promote.statusCode).toBe(400)
    expect(promote.json().error.code).toBe('service_account')

    const tokens = (await call(editor, { method: 'GET', url: `/api/v1/teams/${platformId}/tokens` })).json()
    expect(tokens.items).toHaveLength(1)
    expect((await call(editor, { method: 'DELETE', url: `/api/v1/teams/${platformId}/tokens/${tokens.items[0].id}` })).statusCode).toBe(204)
    expect((await app.inject(token(secret, { method: 'GET', url: '/api/v1/infra/nodes' }))).statusCode).toBe(401)
  })
})

describe('TM4 — on-call', () => {
  const shape = {
    rotation: ['a', 'b', 'c'],
    handoffHours: 24,
    startsAt: '2026-01-01T00:00:00.000Z',
    overrides: [{ userId: 'z', from: '2026-01-02T06:00:00.000Z', to: '2026-01-02T12:00:00.000Z' }],
  }

  it('computes the rotation and lets an override cover a shift (pure)', () => {
    expect(rotationSlot(shape, Date.parse('2025-12-31T00:00:00Z'))).toBeNull()
    expect(onCallAt(shape, Date.parse('2026-01-01T10:00:00Z'))?.userId).toBe('a')
    expect(onCallAt(shape, Date.parse('2026-01-02T10:00:00Z'))).toMatchObject({ userId: 'z', override: true })
    expect(onCallAt(shape, Date.parse('2026-01-02T13:00:00Z'))?.userId).toBe('b')
    expect(onCallAt(shape, Date.parse('2026-01-04T00:00:00Z'))?.userId).toBe('a')
    expect(upcomingShifts(shape, Date.parse('2026-01-01T10:00:00Z'), 3).map((s) => s.userId)).toEqual(['a', 'b', 'c'])
  })

  it('stores a rotation of team members only, and says who is on call', async () => {
    const bad = await call(owner, {
      method: 'PUT',
      url: `/api/v1/teams/${platformId}/oncall`,
      payload: { rotation: [outsider.userId], startsAt: new Date(Date.now() - 1000).toISOString() },
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('not_in_team')
    const ok = await call(editor, {
      method: 'PUT',
      url: `/api/v1/teams/${platformId}/oncall`,
      payload: { rotation: [editor.userId, viewer.userId], handoffHours: 168, startsAt: new Date(Date.now() - 1000).toISOString() },
    })
    expect(ok.statusCode, ok.body).toBe(200)
    const now = (await call(viewer, { method: 'GET', url: '/api/v1/oncall/now' })).json()
    expect(now.items.find((i: { teamId: string }) => i.teamId === platformId).now.userId).toBe(editor.userId)
  })
})

describe('TM4 — SCIM 2.0', () => {
  let scim: string
  let groupId: string
  const scimJson = { 'content-type': 'application/scim+json' }

  it('parses provider filters and patches (pure)', () => {
    expect(parseEqFilter('userName eq "a@b.c"', ['username'])).toEqual({ attr: 'username', value: 'a@b.c' })
    expect(() => parseEqFilter('userName co "a"', ['username'])).toThrow()
    expect(normalizePatch({ Operations: [{ op: 'Add', path: 'members', value: [{ value: 'x' }] }] })[0]!.op).toBe('add')
  })

  it('needs an admin-owned write:scim token', async () => {
    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/api-tokens',
      headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId },
      payload: { name: 'okta', scopes: ['write:scim'] },
    })
    expect(t.statusCode, t.body).toBe(201)
    scim = t.json().token
    expect((await app.inject({ method: 'GET', url: '/api/v1/scim/v2/Users' })).statusCode).toBe(401)
    const cfg = await app.inject({ method: 'GET', url: '/api/v1/scim/v2/ServiceProviderConfig', headers: { authorization: `Bearer ${scim}` } })
    expect(cfg.statusCode).toBe(200)
  })

  it('provisions a user as a viewer and finds them by userName', async () => {
    const userName = email('scim-new')
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/scim/v2/Users',
      headers: { authorization: `Bearer ${scim}`, ...scimJson },
      payload: JSON.stringify({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName, name: { givenName: 'Sam', familyName: 'Cim' }, active: true }),
    })
    expect(res.statusCode, res.body).toBe(201)
    const id = res.json().id
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/scim/v2/Users',
      headers: { authorization: `Bearer ${scim}`, ...scimJson },
      payload: JSON.stringify({ userName }),
    })
    expect(again.statusCode).toBe(409)
    const found = await app.inject({
      method: 'GET',
      url: `/api/v1/scim/v2/Users?filter=${encodeURIComponent(`userName eq "${userName.toUpperCase()}"`)}`,
      headers: { authorization: `Bearer ${scim}` },
    })
    expect(found.json().Resources.map((r: { id: string }) => r.id)).toEqual([id])

    const members = (await app.inject({ method: 'GET', url: `/api/v1/workspaces/${owner.workspaceId}/members`, headers: { cookie: owner.cookie } })).json()
    expect(members.items.find((m: { userId: string }) => m.userId === id).role).toBe('viewer')

    // a group with that user becomes a synced team whose members the UI cannot edit
    const g = await app.inject({
      method: 'POST',
      url: '/api/v1/scim/v2/Groups',
      headers: { authorization: `Bearer ${scim}`, ...scimJson },
      payload: JSON.stringify({ displayName: 'SRE', externalId: 'okta-sre', members: [{ value: id }] }),
    })
    expect(g.statusCode, g.body).toBe(201)
    groupId = g.json().id
    const team = (await call(owner, { method: 'GET', url: `/api/v1/teams/${groupId}` })).json()
    expect(team).toMatchObject({ synced: true, name: 'SRE' })
    expect(team.members.map((m: { userId: string }) => m.userId)).toEqual([id])
    const uiAdd = await call(owner, { method: 'POST', url: `/api/v1/teams/${groupId}/members`, payload: { userId: editor.userId } })
    expect(uiAdd.statusCode).toBe(409)

    // PATCH adds a member and removes one
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/scim/v2/Groups/${groupId}`,
      headers: { authorization: `Bearer ${scim}`, ...scimJson },
      payload: JSON.stringify({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          { op: 'add', path: 'members', value: [{ value: editor.userId }] },
          { op: 'remove', path: `members[value eq "${id}"]` },
        ],
      }),
    })
    expect(patch.statusCode, patch.body).toBe(200)
    expect(patch.json().members.map((m: { value: string }) => m.value)).toEqual([editor.userId])

    // deactivating the user removes them from this workspace only
    const off = await app.inject({
      method: 'PATCH',
      url: `/api/v1/scim/v2/Users/${id}`,
      headers: { authorization: `Bearer ${scim}`, ...scimJson },
      payload: JSON.stringify({ Operations: [{ op: 'replace', path: 'active', value: false }] }),
    })
    expect(off.statusCode, off.body).toBe(200)
    expect((await app.inject({ method: 'GET', url: `/api/v1/scim/v2/Users/${id}`, headers: { authorization: `Bearer ${scim}` } })).statusCode).toBe(404)

    // an owner is never removed over SCIM
    const ownerOff = await app.inject({ method: 'DELETE', url: `/api/v1/scim/v2/Users/${owner.userId}`, headers: { authorization: `Bearer ${scim}` } })
    expect(ownerOff.statusCode).toBe(409)
  })

  it('deleting a group deletes the team', async () => {
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/scim/v2/Groups/${groupId}`, headers: { authorization: `Bearer ${scim}` } })
    expect(del.statusCode).toBe(204)
    expect((await call(owner, { method: 'GET', url: `/api/v1/teams/${groupId}` })).statusCode).toBe(404)
  })
})

describe('lifecycle', () => {
  it('leaving the workspace leaves its teams; deleting a team clears its grants', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/workspaces/${owner.workspaceId}/members/${viewer.userId}`,
      headers: { cookie: owner.cookie },
    })
    expect(res.statusCode).toBe(204)
    const team = (await call(owner, { method: 'GET', url: `/api/v1/teams/${platformId}` })).json()
    expect(team.members.map((m: { userId: string }) => m.userId)).not.toContain(viewer.userId)

    expect((await call(owner, { method: 'DELETE', url: `/api/v1/teams/${platformId}` })).statusCode).toBe(204)
    expect((await call(editor, { method: 'GET', url: '/api/v1/infra/nodes' })).statusCode).toBe(403)
    const modules = (await call(owner, { method: 'GET', url: '/api/v1/access/modules' })).json()
    const fleet = modules.items.find((m: { key: string }) => m.key === 'fleet')
    expect(fleet.grants.some((g: { subjectKind: string }) => g.subjectKind === 'team')).toBe(false)
  })
})
