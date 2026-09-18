import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeStorage } from '../src/lib/storage.js'
import { closeQueues } from '../src/queue/index.js'
import { todayIn } from '../src/modules/page-databases/actions.js'

/**
 * Database actions (bulk / quick actions / button blocks) and automations:
 * dynamic values, every mutation op, targets by id and by filter,
 * duplicate/archive, trigger semantics, the no-recursion rule, runtime error
 * capture, and RBAC. Postgres + Redis required (migrations 0067–0068).
 */

describe('todayIn', () => {
  it('computes the calendar date in a zone, with offsets across month ends', () => {
    const at = new Date('2026-09-30T20:00:00Z') // already Oct 1 in Kuala Lumpur (UTC+8)
    expect(todayIn('UTC', 0, at)).toBe('2026-09-30')
    expect(todayIn('Asia/Kuala_Lumpur', 0, at)).toBe('2026-10-01')
    expect(todayIn('Asia/Kuala_Lumpur', -1, at)).toBe('2026-09-30')
    expect(todayIn('America/Los_Angeles', 7, at)).toBe('2026-10-07')
    expect(() => todayIn('Mars/Base', 0, at)).toThrow(/timezone/)
  })
})

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let viewer: Actor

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

let dbId: string
const p: Record<string, string> = {}
let opt: Record<string, string>

const act = (action: unknown, timezone = 'Asia/Kuala_Lumpur', actor: Actor = owner) =>
  call('POST', `/page-databases/${dbId}/actions`, { action, timezone }, actor)
const row = (id: string) => ok(call('GET', `/page-databases/${dbId}/rows/${id}`))
const newRow = async (title: string, properties: Record<string, unknown> = {}) =>
  (await ok(call('POST', `/page-databases/${dbId}/rows`, { title, properties }), 201)).id as string

beforeAll(async () => {
  app = await buildApp()
  owner = await register('act-owner')
  viewer = await register('act-viewer')
  const add = await call('POST', `/workspaces/${owner.workspaceId}/members`, { email: `t${run}-act-viewer@example.com`, role: 'viewer' })
  expect(add.statusCode).toBe(201)
  viewer = { ...viewer, workspaceId: owner.workspaceId }

  const d = await ok(
    call('POST', '/page-databases', {
      title: `Actions ${run}`,
      properties: [
        { name: 'Status', type: 'status', config: {} },
        { name: 'Assignee', type: 'person', config: {} },
        { name: 'Due', type: 'date', config: {} },
        { name: 'Points', type: 'number', config: {} },
        { name: 'Reviewed', type: 'checkbox', config: {} },
        { name: 'Tags', type: 'multiSelect', config: { options: [{ id: 'bug', name: 'Bug' }, { id: 'ui', name: 'UI' }] } },
        { name: 'Completed', type: 'date', config: {} },
      ],
    }),
    201,
  )
  dbId = d.id
  for (const prop of d.properties) p[prop.name] = prop.id
  opt = Object.fromEntries(d.properties[0].config.options.map((o: { id: string; name: string }) => [o.name, o.id]))
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeStorage()
  await closeDb()
})

describe('actions — updateRows', () => {
  it('assigns to me and sets due tomorrow for a selection', async () => {
    const a = await newRow('A')
    const b = await newRow('B')
    const res = await ok(
      act({
        type: 'updateRows',
        target: { rowIds: [a, b] },
        set: [
          { propertyId: p.Assignee, op: 'add', value: { $: 'me' } },
          { propertyId: p.Due, op: 'set', value: { $: 'today', offsetDays: 1 } },
        ],
      }),
    )
    expect(res).toMatchObject({ type: 'updateRows', updated: 2 })
    const got = await row(a)
    expect(got.properties[p.Assignee!]).toEqual([owner.userId])
    expect(got.properties[p.Due!]).toEqual({ start: todayIn('Asia/Kuala_Lumpur', 1) })

    // re-assigning is a no-op: nothing reported as updated
    const again = await ok(act({ type: 'updateRows', target: { rowIds: [a] }, set: [{ propertyId: p.Assignee, op: 'add', value: { $: 'me' } }] }))
    expect(again.updated).toBe(0)
  })

  it('supports every op and the title', async () => {
    const r = await newRow('Ops', { [p.Points!]: 3, [p.Tags!]: ['bug', 'ui'] })
    await ok(
      act({
        type: 'updateRows',
        target: { rowIds: [r] },
        set: [
          { propertyId: p.Points, op: 'increment', value: 2 },
          { propertyId: p.Reviewed, op: 'toggle' },
          { propertyId: p.Tags, op: 'remove', value: 'bug' },
          { propertyId: p.Status, op: 'set', value: opt['In progress'] },
          { propertyId: 'title', op: 'set', value: 'Ops renamed' },
        ],
      }),
    )
    let got = await row(r)
    expect(got.title).toBe('Ops renamed')
    expect(got.properties).toMatchObject({ [p.Points!]: 5, [p.Reviewed!]: true, [p.Tags!]: ['ui'], [p.Status!]: opt['In progress'] })

    await ok(act({ type: 'updateRows', target: { rowIds: [r] }, set: [{ propertyId: p.Status, op: 'clear' }, { propertyId: p.Reviewed, op: 'toggle' }] }))
    got = await row(r)
    expect(got.properties[p.Status!]).toBeUndefined()
    expect(got.properties[p.Reviewed!]).toBe(false)
  })

  it('targets rows by filter', async () => {
    const x = await newRow(`filter-${run}-x`, { [p.Points!]: 100 })
    const y = await newRow(`filter-${run}-y`, { [p.Points!]: 1 })
    const res = await ok(
      act({
        type: 'updateRows',
        target: { filter: { and: [{ property: 'title', operator: 'startsWith', value: `filter-${run}` }, { property: p.Points, operator: 'greaterThan', value: 50 }] } },
        set: [{ propertyId: p.Reviewed, op: 'set', value: true }],
      }),
    )
    expect(res.rowIds).toEqual([x])
    expect((await row(y)).properties[p.Reviewed!]).toBeUndefined()
  })

  it('rejects invalid mutations before writing anything', async () => {
    const r = await newRow('Bad')
    for (const set of [
      [{ propertyId: p.Points, op: 'toggle' }],
      [{ propertyId: p.Due, op: 'set', value: { $: 'me' } }],
      [{ propertyId: p.Status, op: 'add', value: 'x' }],
      [{ propertyId: '00000000-0000-4000-8000-000000000000', op: 'clear' }],
    ]) {
      const res = await act({ type: 'updateRows', target: { rowIds: [r] }, set })
      expect(res.statusCode).toBe(400)
      expect(res.json().error.code).toBe('invalid_mutation')
    }
    const badTz = await act({ type: 'updateRows', target: { rowIds: [r] }, set: [{ propertyId: p.Due, value: { $: 'today' } }] }, 'Mars/Base')
    expect(badTz.statusCode).toBe(400)
  })
})

describe('actions — create, duplicate, archive', () => {
  it('creates a row with preset and dynamic values', async () => {
    const res = await ok(
      act({ type: 'createRow', title: 'From button', set: [{ propertyId: p.Assignee, value: { $: 'me' } }, { propertyId: p.Status, value: opt['Not started'] }] }),
      201,
    )
    expect(res.row.title).toBe('From button')
    expect(res.row.properties[p.Assignee!]).toEqual([owner.userId])
  })

  it('duplicates rows with their cells and body, then archives and restores', async () => {
    const src = await newRow('Dup me', { [p.Points!]: 8, [p.Tags!]: ['ui'] })
    await ok(
      call('PATCH', `/pages/${src}/blocks`, {
        baseVersion: null,
        clientId: 'x',
        ops: { upserts: [{ id: `blk${run}`, parentId: null, type: 'paragraph', content: [{ type: 'text', text: 'body text', styles: {} }], position: 'a0' }] },
      }),
    )
    const dup = await ok(act({ type: 'duplicateRows', target: { rowIds: [src] } }), 201)
    expect(dup.created).toHaveLength(1)
    const copy = await row(dup.created[0])
    expect(copy.title).toBe('Dup me')
    expect(copy.properties).toMatchObject({ [p.Points!]: 8, [p.Tags!]: ['ui'] })
    const page = await ok(call('GET', `/pages/${dup.created[0]}`))
    expect(page.doc[0].content[0].text).toBe('body text')
    expect(page.doc[0].id).not.toBe(`blk${run}`)

    const arch = await ok(act({ type: 'archiveRows', target: { rowIds: [src, dup.created[0]] } }))
    expect(arch.archived).toBe(2)
    const left = await ok(call('POST', `/page-databases/${dbId}/query`, { filter: { property: 'title', operator: 'equals', value: 'Dup me' } }))
    expect(left.total).toBe(0)
    await ok(call('POST', `/pages/${src}/restore`))
    expect((await row(src)).title).toBe('Dup me')
  })

  it('is editor-only', async () => {
    const res = await act({ type: 'createRow', set: [] }, 'UTC', viewer)
    expect(res.statusCode).toBe(403)
  })
})

describe('automations', () => {
  it('validates rules on save', async () => {
    const bad = await call('POST', `/page-databases/${dbId}/automations`, {
      name: 'bad',
      trigger: { type: 'rowCreated' },
      actions: [{ propertyId: p.Points, op: 'toggle' }],
    })
    expect(bad.statusCode).toBe(400)
    const badTrigger = await call('POST', `/page-databases/${dbId}/automations`, {
      name: 'bad',
      trigger: { type: 'propertyChanged', propertyId: '00000000-0000-4000-8000-000000000000' },
      actions: [{ propertyId: p.Reviewed, op: 'toggle' }],
    })
    expect(badTrigger.statusCode).toBe(400)
    const byViewer = await call('POST', `/page-databases/${dbId}/automations`, { name: 'v', trigger: { type: 'rowCreated' }, actions: [{ propertyId: p.Reviewed, op: 'toggle' }] }, viewer)
    expect(byViewer.statusCode).toBe(403)
  })

  it('"when Status → Done, set Completed = today and Reviewed" fires on PATCH and on actions', async () => {
    const rule = await ok(
      call('POST', `/page-databases/${dbId}/automations`, {
        name: 'Complete',
        trigger: { type: 'propertyChanged', propertyId: p.Status, to: opt.Done },
        actions: [
          { propertyId: p.Completed, value: { $: 'today' } },
          { propertyId: p.Reviewed, value: true },
        ],
        timezone: 'Asia/Kuala_Lumpur',
      }),
      201,
    )

    const r1 = await newRow('Finish 1')
    // other status: no fire
    await ok(call('PATCH', `/page-databases/${dbId}/rows/${r1}`, { properties: { [p.Status!]: opt['In progress'] } }))
    expect((await row(r1)).properties[p.Completed!]).toBeUndefined()

    const patched = await ok(call('PATCH', `/page-databases/${dbId}/rows/${r1}`, { properties: { [p.Status!]: opt.Done } }))
    expect(patched.properties[p.Completed!]).toEqual({ start: todayIn('Asia/Kuala_Lumpur') })
    expect(patched.properties[p.Reviewed!]).toBe(true)

    const r2 = await newRow('Finish 2')
    await ok(act({ type: 'updateRows', target: { rowIds: [r2] }, set: [{ propertyId: p.Status, value: opt.Done }] }))
    expect((await row(r2)).properties[p.Reviewed!]).toBe(true)

    const listed = await ok(call('GET', `/page-databases/${dbId}/automations`, undefined, viewer))
    const got = listed.items.find((a: { id: string }) => a.id === rule.id)
    expect(got.runCount).toBe(2)
    expect(got.lastRunAt).toBeTruthy()

    await ok(call('PATCH', `/page-databases/${dbId}/automations/${rule.id}`, { enabled: false }))
  })

  it('rowCreated with a condition; automation writes never trigger other automations', async () => {
    // A: new rows tagged "bug" get Status → Done
    const a = await ok(
      call('POST', `/page-databases/${dbId}/automations`, {
        name: 'Bugs start done',
        trigger: { type: 'rowCreated' },
        condition: { property: p.Tags, operator: 'contains', value: 'bug' },
        actions: [{ propertyId: p.Status, value: opt.Done }],
      }),
      201,
    )
    // B: Status → Done increments Points — must NOT fire from A's write
    const b = await ok(
      call('POST', `/page-databases/${dbId}/automations`, {
        name: 'Done bumps points',
        trigger: { type: 'propertyChanged', propertyId: p.Status, to: opt.Done },
        actions: [{ propertyId: p.Points, op: 'increment', value: 1 }],
      }),
      201,
    )

    const bug = await newRow('Bug row', { [p.Tags!]: ['bug'] })
    const plain = await newRow('Plain row', { [p.Tags!]: ['ui'] })
    const bugRow = await row(bug)
    expect(bugRow.properties[p.Status!]).toBe(opt.Done)
    expect(bugRow.properties[p.Points!]).toBeUndefined()
    expect((await row(plain)).properties[p.Status!]).toBeUndefined()

    // a direct user change still fires B
    await ok(call('PATCH', `/page-databases/${dbId}/rows/${plain}`, { properties: { [p.Status!]: opt.Done } }))
    expect((await row(plain)).properties[p.Points!]).toBe(1)

    for (const id of [a.id, b.id]) await ok(call('DELETE', `/page-databases/${dbId}/automations/${id}`), 204)
  })

  it('records a broken rule instead of failing the edit', async () => {
    const tags = await ok(call('GET', `/page-databases/${dbId}`))
    const rule = await ok(
      call('POST', `/page-databases/${dbId}/automations`, {
        name: 'Tag UI',
        trigger: { type: 'rowCreated' },
        actions: [{ propertyId: p.Tags, op: 'add', value: 'ui' }],
      }),
      201,
    )
    // remove the "ui" option out from under the rule
    const tagProp = tags.properties.find((x: { id: string }) => x.id === p.Tags)
    await ok(call('PATCH', `/page-databases/${dbId}/properties/${p.Tags}`, { config: { options: tagProp.config.options.filter((o: { id: string }) => o.id !== 'ui') } }))

    const r = await newRow('Still created')
    expect((await row(r)).title).toBe('Still created')
    const listed = await ok(call('GET', `/page-databases/${dbId}/automations`))
    const got = listed.items.find((x: { id: string }) => x.id === rule.id)
    expect(got.lastError).toMatch(/unknown option/)
    expect(got.runCount).toBe(0)
  })
})

describe('convert legacy view pages', () => {
  it('turns an old Task Tracker page into a real database users can act on', async () => {
    const host = await ok(call('POST', '/pages', { title: `Legacy tasks ${run}` }), 201)
    await ok(
      call('PATCH', `/pages/${host.id}`, {
        properties: {
          schema: {
            status: { type: 'status', options: ['Backlog', 'Todo', 'Doing', 'Done'] },
            priority: { type: 'select', options: ['Low', 'High'] },
            assignee: { type: 'person' },
            dueDate: { type: 'date' },
          },
        },
      }),
    )
    const mk = async (title: string, properties: Record<string, unknown>) => {
      const page = await ok(call('POST', '/pages', { title, parentId: host.id }), 201)
      await ok(call('PATCH', `/pages/${page.id}`, { properties }))
      return page.id as string
    }
    const t1 = await mk('Write docs', { status: 'Doing', priority: 'High', assignee: null, dueDate: null, sprint: 'Sprint 1' })
    await mk('Plan', { status: 'Backlog', priority: 'Low' })

    const block = (id: string, type: string, props: Record<string, unknown>) => ({
      id,
      parentId: null,
      type,
      props,
      content: [{ type: 'text', text: 'caption', styles: {} }],
      position: 'a0',
    })
    await ok(
      call('PATCH', `/pages/${host.id}/blocks`, {
        baseVersion: null,
        clientId: 'x',
        ops: { upserts: [block(`hv${run}`, 'kanbanView', { title: 'Board', source: 'children', groupBy: 'status', filters: [] })] },
      }),
    )
    const other = await ok(call('POST', '/pages', { title: 'My tasks page' }), 201)
    await ok(
      call('PATCH', `/pages/${other.id}/blocks`, {
        baseVersion: null,
        clientId: 'x',
        ops: {
          upserts: [
            block(`ov${run}`, 'tableView', {
              title: 'Mine',
              source: 'children',
              sourcePageId: host.id,
              filters: [{ property: 'assignee', operator: 'equals', value: '@me' }],
            }),
          ],
        },
      }),
    )

    const res = await ok(call('POST', '/page-databases/convert', { pageId: host.id }), 201)
    expect(res.rows).toBe(2)
    const byName = Object.fromEntries(res.database.properties.map((x: { name: string; id: string; type: string }) => [x.name, x]))
    expect(byName.Assignee.type).toBe('person')
    expect(byName['Due date'].type).toBe('date')
    expect(byName.Priority.type).toBe('select')
    expect(res.database.views.map((v: { type: string; name: string }) => `${v.type}:${v.name}`)).toEqual(['board:Board', 'table:Mine'])

    // values carried over as typed cells
    const cells = await ok(call('GET', `/page-databases/${res.databaseId}/rows/${t1}`))
    const doingId = byName.Status.config.options.find((o: { name: string }) => o.name === 'Doing').id
    expect(cells.properties[byName.Status.id]).toBe(doingId)

    // the host lost its legacy block; the other page's block now pins the view
    const hostDoc = await ok(call('GET', `/pages/${host.id}`))
    expect(hostDoc.doc).toEqual([])
    const otherDoc = await ok(call('GET', `/pages/${other.id}`))
    expect(otherDoc.doc[0]).toMatchObject({ type: 'database', props: { databaseId: res.databaseId, viewId: res.views[1].id } })
    expect(otherDoc.version).toBe(3)

    // and now the actions work on it
    const saved = { dbId }
    dbId = res.databaseId
    await ok(
      act({
        type: 'updateRows',
        target: { rowIds: [t1] },
        set: [
          { propertyId: byName.Assignee.id, op: 'add', value: { $: 'me' } },
          { propertyId: byName['Due date'].id, value: { $: 'today', offsetDays: 1 } },
        ],
      }),
    )
    const mine = await ok(call('POST', `/page-databases/${res.databaseId}/query`, { viewId: res.views[1].id }))
    expect(mine.items.map((r: { id: string }) => r.id)).toEqual([t1])
    dbId = saved.dbId

    const again = await call('POST', '/page-databases/convert', { pageId: host.id })
    expect(again.statusCode).toBe(409)
  })
})
