import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeStorage } from '../src/lib/storage.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * NOTION_STYLE.md milestone 3 acceptance: page databases (typed properties,
 * views, rows, filters/sorts/ranges, relations, rollups), database templates,
 * and workspace-authored versioned templates — with RBAC and workspace
 * isolation. Postgres + Redis required (migration 0067 applied).
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let viewer: Actor
let stranger: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

const call = (method: InjectOptions['method'], url: string, payload?: unknown, actor: Actor = owner) =>
  app.inject(asActor(actor, { method, url: `/api/v1${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) }))

async function ok<T = Record<string, any>>(p: ReturnType<typeof call>, status = 200): Promise<T> {
  const res = await p
  if (res.statusCode !== status) throw new Error(`expected ${status}, got ${res.statusCode}: ${res.body}`)
  return (res.body ? res.json() : undefined) as T
}

beforeAll(async () => {
  app = await buildApp()
  owner = await register('db-owner')
  viewer = await register('db-viewer')
  stranger = await register('db-stranger')
  const add = await call('POST', `/workspaces/${owner.workspaceId}/members`, {
    email: `t${run}-db-viewer@example.com`,
    role: 'viewer',
  })
  expect(add.statusCode).toBe(201)
  viewer = { ...viewer, workspaceId: owner.workspaceId }
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeStorage()
  await closeDb()
})

describe('page databases — schema, rows, queries', () => {
  let dbId: string
  let hostPageId: string
  const p: Record<string, string> = {}
  let statusOpts: Record<string, string>
  const rows: Record<string, string> = {}

  it('creates a database with default schema and a table view', async () => {
    const d = await ok(call('POST', '/page-databases', { title: `Tasks ${run}` }), 201)
    dbId = d.id
    hostPageId = d.pageId
    expect(d.properties.map((x: { type: string }) => x.type)).toEqual(['status', 'multiSelect'])
    expect(d.views).toHaveLength(1)
    expect(d.views[0].type).toBe('table')
    p.status = d.properties[0].id
    statusOpts = Object.fromEntries(d.properties[0].config.options.map((o: { id: string; name: string }) => [o.name, o.id]))

    const look = await ok(call('GET', `/page-databases/lookup?pageId=${hostPageId}`))
    expect(look).toEqual({ database: { id: dbId }, row: null })
  })

  it('adds typed properties and mints option ids', async () => {
    for (const [key, body] of Object.entries({
      est: { name: 'Estimate', type: 'number' },
      due: { name: 'Due', type: 'date' },
      done: { name: 'Reviewed', type: 'checkbox' },
      owner: { name: 'Owner', type: 'person' },
      note: { name: 'Note', type: 'text' },
      prio: { name: 'Priority', type: 'select', config: { options: [{ name: 'Low' }, { name: 'High', color: 'red' }] } },
    })) {
      const prop = await ok(call('POST', `/page-databases/${dbId}/properties`, body), 201)
      p[key] = prop.id
      if (key === 'prio') expect(prop.config.options.every((o: { id: string }) => o.id.startsWith('opt_'))).toBe(true)
    }
  })

  it('creates rows with validated cells', async () => {
    const mk = (title: string, properties: Record<string, unknown>) =>
      ok(call('POST', `/page-databases/${dbId}/rows`, { title, properties }), 201)
    const a = await mk('Alpha', { [p.status!]: statusOpts['Done'], [p.est!]: 5, [p.due!]: { start: '2026-09-10' }, [p.owner!]: [owner.userId], [p.done!]: true })
    const b = await mk('Beta 50% off', { [p.status!]: statusOpts['In progress'], [p.est!]: 2, [p.due!]: { start: '2026-09-20', end: '2026-09-25' } })
    const c = await mk('Gamma', { [p.est!]: 8, [p.note!]: 'hello' })
    rows.a = a.id
    rows.b = b.id
    rows.c = c.id
    expect(a.properties[p.est!]).toBe(5)
    expect(a.properties[p.due!]).toEqual({ start: '2026-09-10' })

    const bad = await call('POST', `/page-databases/${dbId}/rows`, { properties: { [p.est!]: 'five' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('invalid_cell_value')

    // the row is a page, child of the host, and knows its database
    const page = await ok(call('GET', `/pages/${a.id}`))
    expect(page.parentId).toBe(hostPageId)
    const look = await ok(call('GET', `/page-databases/lookup?pageId=${a.id}`))
    expect(look.row).toEqual({ databaseId: dbId })
  })

  const query = (body: Record<string, unknown>, actor: Actor = owner) =>
    ok(call('POST', `/page-databases/${dbId}/query`, body, actor))
  const titles = (res: { items: Array<{ title: string }> }) => res.items.map((r) => r.title)

  it('filters with Notion semantics', async () => {
    // notEquals matches rows with no value too
    expect(titles(await query({ filter: { property: p.status, operator: 'notEquals', value: statusOpts['Done'] } })).sort()).toEqual([
      'Beta 50% off',
      'Gamma',
    ])
    expect(titles(await query({ filter: { property: p.est, operator: 'greaterThan', value: 4 } })).sort()).toEqual(['Alpha', 'Gamma'])
    expect(titles(await query({ filter: { property: p.done, operator: 'equals', value: false } })).sort()).toEqual(['Beta 50% off', 'Gamma'])
    expect(titles(await query({ filter: { property: p.owner, operator: 'contains', value: '@me' } }))).toEqual(['Alpha'])
    expect(titles(await query({ filter: { property: 'title', operator: 'contains', value: '50%' } }))).toEqual(['Beta 50% off'])
    expect(
      titles(
        await query({
          filter: {
            or: [
              { property: p.note, operator: 'isNotEmpty' },
              { and: [{ property: p.due, operator: 'onOrAfter', value: '2026-09-15' }, { property: p.est, operator: 'lessThan', value: 3 }] },
            ],
          },
        }),
      ).sort(),
    ).toEqual(['Beta 50% off', 'Gamma'])

    const bad = await call('POST', `/page-databases/${dbId}/query`, { filter: { property: p.est, operator: 'contains', value: 1 } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('invalid_filter')
  })

  it('sorts, paginates, searches and windows by date range', async () => {
    const sorted = await query({ sorts: [{ property: p.est, direction: 'desc' }] })
    expect(titles(sorted)).toEqual(['Gamma', 'Alpha', 'Beta 50% off'])
    expect(sorted.total).toBe(3)

    const byStatus = await query({ sorts: [{ property: p.status, direction: 'asc' }] })
    // option order (Not started, In progress, Done), empty last
    expect(titles(byStatus)).toEqual(['Beta 50% off', 'Alpha', 'Gamma'])

    const page1 = await query({ sorts: [{ property: 'title', direction: 'asc' }], limit: 2 })
    expect(titles(page1)).toEqual(['Alpha', 'Beta 50% off'])
    const page2 = await query({ sorts: [{ property: 'title', direction: 'asc' }], limit: 2, cursor: page1.nextCursor })
    expect(titles(page2)).toEqual(['Gamma'])
    expect(page2.nextCursor).toBeNull()

    expect(titles(await query({ search: 'gam' }))).toEqual(['Gamma'])
    // Beta spans 20→25; a window on the 22nd still catches it
    expect(titles(await query({ range: { propertyId: p.due, from: '2026-09-22', to: '2026-09-22' } }))).toEqual(['Beta 50% off'])
    expect(titles(await query({ range: { propertyId: p.due, from: '2026-09-01', to: '2026-09-30' } })).sort()).toEqual([
      'Alpha',
      'Beta 50% off',
    ])
  })

  it('applies a saved view and guards the last view', async () => {
    const view = await ok(
      call('POST', `/page-databases/${dbId}/views`, {
        name: 'Board',
        type: 'board',
        config: { groupByPropertyId: p.status, filter: { property: p.est, operator: 'lessThan', value: 6 } },
      }),
      201,
    )
    expect(titles(await query({ viewId: view.id })).sort()).toEqual(['Alpha', 'Beta 50% off'])
    // an explicit filter overrides the view's
    expect(titles(await query({ viewId: view.id, filter: null }))).toHaveLength(3)

    const d = await ok(call('GET', `/page-databases/${dbId}`))
    const tableView = d.views.find((v: { type: string }) => v.type === 'table')
    await ok(call('DELETE', `/page-databases/${dbId}/views/${tableView.id}`), 204)
    const last = await call('DELETE', `/page-databases/${dbId}/views/${view.id}`)
    expect(last.statusCode).toBe(409)
    expect(last.json().error.code).toBe('last_view')
  })

  it('patches cells and title, and converts cells on a type change', async () => {
    const patched = await ok(call('PATCH', `/page-databases/${dbId}/rows/${rows.c}`, { title: 'Gamma 2', properties: { [p.est!]: null, [p.note!]: '42' } }))
    expect(patched.title).toBe('Gamma 2')
    expect(patched.properties[p.est!]).toBeUndefined()

    // text → number keeps "42" as 42
    await ok(call('PATCH', `/page-databases/${dbId}/properties/${p.note}`, { type: 'number' }))
    const row = await ok(call('GET', `/page-databases/${dbId}/rows/${rows.c}`))
    expect(row.properties[p.note!]).toBe(42)
  })

  it('clears cells whose option was removed', async () => {
    const d = await ok(call('GET', `/page-databases/${dbId}`))
    const statusProp = d.properties.find((x: { id: string }) => x.id === p.status)
    const kept = statusProp.config.options.filter((o: { name: string }) => o.name !== 'Done')
    await ok(call('PATCH', `/page-databases/${dbId}/properties/${p.status}`, { config: { options: kept } }))
    const a = await ok(call('GET', `/page-databases/${dbId}/rows/${rows.a}`))
    expect(a.properties[p.status!]).toBeUndefined()
  })

  it('relates rows across databases and rolls values up', async () => {
    const projects = await ok(call('POST', '/page-databases', { title: `Projects ${run}`, properties: [] }), 201)
    const rel = await ok(
      call('POST', `/page-databases/${projects.id}/properties`, { name: 'Tasks', type: 'relation', config: { databaseId: dbId } }),
      201,
    )
    const sum = await ok(
      call('POST', `/page-databases/${projects.id}/properties`, {
        name: 'Estimate',
        type: 'rollup',
        config: { relationPropertyId: rel.id, targetPropertyId: p.est, function: 'sum' },
      }),
      201,
    )
    const proj = await ok(call('POST', `/page-databases/${projects.id}/rows`, { title: 'Launch', properties: { [rel.id]: [rows.a, rows.b] } }), 201)
    expect(proj.properties[sum.id]).toBe(7)
    expect(Object.keys(proj.relatedPages).sort()).toEqual([rows.a, rows.b].sort())

    // relation cells must name rows of the target database
    const foreignRow = await call('POST', `/page-databases/${projects.id}/rows`, { properties: { [rel.id]: [proj.id] } })
    expect(foreignRow.statusCode).toBe(400)

    // relation filter
    const hits = await ok(call('POST', `/page-databases/${projects.id}/query`, { filter: { property: rel.id, operator: 'contains', value: rows.b } }))
    expect(hits.items.map((r: { id: string }) => r.id)).toEqual([proj.id])

    // archiving a related row drops it from the link and the rollup
    await ok(call('DELETE', `/pages/${rows.a}`), 204)
    const after = await ok(call('GET', `/page-databases/${projects.id}/rows/${proj.id}`))
    expect(after.properties[rel.id]).toEqual([rows.b])
    expect(after.properties[sum.id]).toBe(2)
    expect((await query({})).total).toBe(2)
  })

  it('enforces RBAC and workspace isolation', async () => {
    // viewers query but cannot write
    expect((await query({}, viewer)).total).toBe(2)
    const denied = await call('POST', `/page-databases/${dbId}/rows`, { title: 'nope' }, viewer)
    expect(denied.statusCode).toBe(403)

    // another workspace sees nothing and cannot relate to it
    expect((await call('GET', `/page-databases/${dbId}`, undefined, stranger)).statusCode).toBe(404)
    expect((await call('POST', `/page-databases/${dbId}/query`, {}, stranger)).statusCode).toBe(404)
    const theirs = await ok(call('POST', '/page-databases', { title: 'Mine' }, stranger), 201)
    const cross = await call('POST', `/page-databases/${theirs.id}/properties`, { name: 'x', type: 'relation', config: { databaseId: dbId } }, stranger)
    expect(cross.statusCode).toBe(400)
  })
})

describe('database templates and workspace templates', () => {
  let rootId: string

  it('instantiates the projects-tasks template with live relations and rollups', async () => {
    const res = await ok(call('POST', '/page-templates/projects-tasks/create', { variables: { teamName: `T${run}` } }), 201)
    expect(res.databaseCount).toBe(2)
    rootId = res.rootPage.id

    const byTitle = (t: string) => res.createdPages.find((p: { title: string }) => p.title === t)
    const projects = await ok(call('GET', `/page-databases/lookup?pageId=${byTitle('Projects').id}`))
    const d = await ok(call('GET', `/page-databases/${projects.database.id}`))
    expect(d.inline).toBe(true)
    const q = await ok(call('POST', `/page-databases/${d.id}/query`, { sorts: [{ property: 'title', direction: 'asc' }] }))
    const estimate = d.properties.find((x: { name: string }) => x.name === 'Total estimate')
    const relaunch = q.items.find((r: { title: string }) => r.title === 'Website relaunch')
    expect(relaunch.properties[estimate.id]).toBe(16)

    // the root page's database blocks point at the new databases
    const root = await ok(call('GET', `/pages/${rootId}`))
    const ids = root.doc.filter((b: { type: string }) => b.type === 'database').map((b: { props: { databaseId: string } }) => b.props.databaseId)
    expect(ids).toContain(d.id)
  })

  let templateId: string

  it('saves a page subtree as a workspace template and instantiates a fresh copy', async () => {
    const t = await ok(
      call('POST', '/page-templates', { pageId: rootId, name: `Ours ${run}`, category: 'custom', tags: ['team'] }),
      201,
    )
    templateId = t.id
    expect(t.source).toBe('workspace')
    expect(t.version).toBe(1)

    const list = await ok(call('GET', '/page-templates?category=custom'))
    expect(list.items.map((i: { id: string }) => i.id)).toContain(templateId)
    const preview = await ok(call('GET', `/page-templates/${templateId}`))
    expect(preview.tree.children.filter((c: { isDatabase: boolean }) => c.isDatabase)).toHaveLength(2)

    const copy = await ok(call('POST', `/page-templates/${templateId}/create`, { title: `Copy ${run}` }), 201)
    expect(copy.databaseCount).toBe(2)
    const tasksPage = copy.createdPages.find((p: { title: string }) => p.title === 'Tasks')
    const look = await ok(call('GET', `/page-databases/lookup?pageId=${tasksPage.id}`))
    const rowsRes = await ok(call('POST', `/page-databases/${look.database.id}/query`, {}))
    expect(rowsRes.total).toBe(3)
    // brand-new rows, not the originals
    const originals = await ok(call('GET', `/pages?parentId=${tasksPage.id}`))
    expect(originals.items.map((i: { id: string }) => i.id).sort()).toEqual(rowsRes.items.map((i: { id: string }) => i.id).sort())

    // relation cells were rewritten to the copy's rows
    const projPage = copy.createdPages.find((p: { title: string }) => p.title === 'Projects')
    const projDb = (await ok(call('GET', `/page-databases/lookup?pageId=${projPage.id}`))).database.id
    const projRows = await ok(call('POST', `/page-databases/${projDb}/query`, {}))
    const related = Object.keys(projRows.relatedPages)
    expect(related.every((id) => rowsRes.items.some((r: { id: string }) => r.id === id))).toBe(true)
  })

  it('versions templates and pins older versions', async () => {
    await ok(call('PATCH', `/pages/${rootId}`, { title: `Renamed ${run}` }))
    const v2 = await ok(call('POST', `/page-templates/${templateId}/versions`, { note: 'rename', includeRows: false }), 201)
    expect(v2.version).toBe(2)
    const versions = await ok(call('GET', `/page-templates/${templateId}/versions`))
    expect(versions.items.map((v: { version: number }) => v.version)).toEqual([2, 1])

    const latest = await ok(call('GET', `/page-templates/${templateId}`))
    expect(latest.rootTitle).toBe(`Renamed ${run}`)
    expect(latest.pageCount).toBe(3) // rows dropped
    const v1 = await ok(call('GET', `/page-templates/${templateId}?version=1`))
    expect(v1.pageCount).toBeGreaterThan(3)

    const pinned = await ok(call('POST', `/page-templates/${templateId}/create`, { version: 1 }), 201)
    expect(pinned.createdPages.length).toBe(v1.pageCount)
  })

  it('keeps workspace templates private and lets editors archive them', async () => {
    expect((await call('GET', `/page-templates/${templateId}`, undefined, stranger)).statusCode).toBe(404)
    expect((await call('POST', `/page-templates/${templateId}/create`, {}, stranger)).statusCode).toBe(404)
    const strangerList = await ok(call('GET', '/page-templates', undefined, stranger))
    expect(strangerList.items.map((i: { id: string }) => i.id)).not.toContain(templateId)

    expect((await call('POST', '/page-templates', { pageId: rootId, name: 'x' }, viewer)).statusCode).toBe(403)
    // built-ins cannot be edited
    expect((await call('PATCH', '/page-templates/startup-os', { name: 'x' })).statusCode).toBe(404)

    await ok(call('PATCH', `/page-templates/${templateId}`, { name: 'Renamed template' }))
    await ok(call('DELETE', `/page-templates/${templateId}`), 204)
    expect((await call('GET', `/page-templates/${templateId}`)).statusCode).toBe(404)
  })
})
