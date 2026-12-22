import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeStorage } from '../src/lib/storage.js'
import { closeQueues } from '../src/queue/index.js'
import {
  PAGE_TEMPLATES,
  getTemplate,
  renderTemplate,
  resolveVariables,
  substitute,
} from '../src/modules/pages/templates.js'

/**
 * NOTION_STYLE.md milestone 1: template fixtures render into a valid plan, and
 * the gallery / create-from-template endpoints build real, searchable page
 * trees — workspace-isolated, RBAC-gated, and retry-safe.
 *
 * The HTTP half needs Postgres + Redis, like test/pages.test.ts.
 */

describe('page templates — rendering (pure)', () => {
  it.each(PAGE_TEMPLATES.map((t) => [t.id, t] as const))('%s renders a consistent plan', (_id, template) => {
    const plan = renderTemplate(template, { variables: resolveVariables(template, {}) })
    const pageIds = new Set(plan.map((p) => p.id))
    expect(pageIds.size).toBe(plan.length)

    // parent-first: every child's parent appears earlier in the plan
    const seen = new Set<string>()
    for (const page of plan) {
      if (page.parentId) expect(seen.has(page.parentId)).toBe(true)
      seen.add(page.id)
    }
    expect(plan[0]!.parentId).toBeNull()
    expect(plan[0]!.depth).toBe(1)

    const blockIds = new Set<string>()
    for (const page of plan) {
      for (const b of page.blocks) {
        expect(b.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
        blockIds.add(b.id)
        // page references resolve to ids inside this plan, never template keys
        for (const [k, v] of Object.entries(b.props)) {
          expect(k.endsWith('PageKey') || k === 'pageKey').toBe(false)
          if (k.endsWith('PageId') || k === 'pageId') expect(pageIds.has(v as string)).toBe(true)
        }
      }
      // no placeholder survives substitution
      expect(page.title).not.toMatch(/\{\{/)
      expect(page.plainText).not.toMatch(/\{\{/)
    }
    expect(blockIds.size).toBe(plan.reduce((n, p) => n + p.blocks.length, 0))
  })

  it('mints fresh ids on every render', () => {
    const t = getTemplate('task-tracker')
    const a = renderTemplate(t)
    const b = renderTemplate(t)
    expect(a[0]!.id).not.toBe(b[0]!.id)
    expect(a.flatMap((p) => p.blocks.map((x) => x.id))).not.toContain(b[0]!.blocks[0]!.id)
  })

  it('substitutes variables and applies the title override to the root only', () => {
    const t = getTemplate('startup-os')
    const plan = renderTemplate(t, { variables: { companyName: 'Acme' } })
    expect(plan[0]!.title).toBe('Acme OS')
    expect(plan[0]!.plainText).toContain('Acme Company Home')

    const titled = renderTemplate(t, { variables: { companyName: 'Acme' }, title: 'Acme HQ' })
    expect(titled[0]!.title).toBe('Acme HQ')
    expect(titled[1]!.title).toBe('Vision and Mission')
  })

  it('renders undeclared placeholders empty and enforces required variables', () => {
    expect(substitute('{{ a }}-{{b}}', { a: 'x' })).toBe('x-')
    const t = { ...getTemplate('meeting-notes'), variables: [{ key: 'team', label: 'Team', required: true }] }
    expect(() => resolveVariables(t, {})).toThrow(/team/)
    expect(resolveVariables(t, { team: 'Ops' })).toEqual({ team: 'Ops' })
  })
})

// ── HTTP ────────────────────────────────────────────────────────────────────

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

const instantiate = (templateId: string, payload: Record<string, unknown> = {}, actor = owner, headers = {}) =>
  app.inject(
    asActor(actor, { method: 'POST', url: `/api/v1/page-templates/${templateId}/create`, payload, headers }),
  )

describe('page templates — HTTP', () => {
  beforeAll(async () => {
    app = await buildApp()
    owner = await register('tpl-owner')
    viewer = await register('tpl-viewer')
    stranger = await register('tpl-stranger')
    const add = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `t${run}-tpl-viewer@example.com`, role: 'viewer' },
      }),
    )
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

  it('lists templates, filters by category and query, and previews one', async () => {
    const list = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/page-templates' }))
    expect(list.statusCode).toBe(200)
    const ids = list.json().items.map((t: { id: string }) => t.id)
    expect(ids).toEqual(expect.arrayContaining(['startup-os', 'task-tracker', 'project-management']))

    const byCategory = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/page-templates?category=tasks' }))
    expect(byCategory.json().items.map((t: { id: string }) => t.id)).toEqual(['task-tracker'])

    const byQuery = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/page-templates?q=fundraising' }))
    expect(byQuery.json().items.map((t: { id: string }) => t.id)).toEqual(['startup-os'])

    const preview = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/page-templates/task-tracker' }))
    expect(preview.statusCode).toBe(200)
    const body = preview.json()
    expect(body.tree.title).toBe('{{teamName}} Tasks')
    expect(body.tree.children.map((c: { title: string }) => c.title)).toContain('All Tasks')
    expect(body.blockCount).toBeGreaterThan(0)
  })

  it('404s an unknown template id', async () => {
    const get = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/page-templates/nope' }))
    expect(get.statusCode).toBe(404)
    const create = await instantiate('nope')
    expect(create.statusCode).toBe(404)
  })

  it('creates the full tree with materialized, searchable documents', async () => {
    const res = await instantiate('startup-os', { title: `Acme OS ${run}`, variables: { companyName: `Acme${run}` } })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.rootPage.title).toBe(`Acme OS ${run}`)
    expect(body.rootPage.parentId).toBeNull()
    expect(body.createdPages.length).toBe(renderTemplate(getTemplate('startup-os')).length)
    expect(body.blockCount).toBeGreaterThan(0)

    // doc cache is current on first read, and blocks back it
    const root = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${body.rootPage.id}` }))
    const page = root.json()
    expect(page.version).toBe(1)
    expect(page.doc.length).toBeGreaterThan(0)
    expect(page.doc[0].content[0].text).toBe(`Acme${run} Company Home`)
    const linked = page.doc.find((b: { type: string }) => b.type === 'linkedPage')
    expect(body.createdPages.map((p: { id: string }) => p.id)).toContain(linked.props.pageId)

    const rows = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/${body.rootPage.id}/blocks` }))
    expect(rows.json().items).toHaveLength(page.blockCount)

    // hierarchy is preserved in the tree
    const tree = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/tree?rootId=${body.rootPage.id}` }))
    const node = tree.json().items[0]
    expect(node.children.map((c: { title: string }) => c.title)).toContain('OKRs')
    const okrs = node.children.find((c: { title: string }) => c.title === 'OKRs')
    expect(okrs.children).toHaveLength(2)

    // searchable immediately via plain_text
    const search = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/pages/search?q=Acme${run}` }))
    expect(search.json().items.map((h: { id: string }) => h.id)).toContain(body.rootPage.id)
  })

  it('nests under a parent page in the same workspace', async () => {
    const parent = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/pages', payload: { title: 'Parent' } }))
    const res = await instantiate('task-tracker', { parentId: parent.json().id })
    expect(res.statusCode).toBe(201)
    expect(res.json().rootPage.parentId).toBe(parent.json().id)
  })

  it('rejects an unknown or foreign parent without creating anything', async () => {
    const missing = await instantiate('task-tracker', { parentId: '00000000-0000-4000-8000-000000000000' })
    expect(missing.statusCode).toBe(404)

    const foreign = await app.inject(
      asActor(stranger, { method: 'POST', url: '/api/v1/pages', payload: { title: 'Not yours' } }),
    )
    const cross = await instantiate('task-tracker', { parentId: foreign.json().id })
    expect(cross.statusCode).toBe(404)

    const strangerPages = await app.inject(asActor(stranger, { method: 'GET', url: '/api/v1/pages?limit=100' }))
    expect(strangerPages.json().items).toHaveLength(1)
  })

  it('keeps created pages inside the caller workspace', async () => {
    const res = await instantiate('project-management', { variables: { projectName: `Iso${run}` } })
    const rootId = res.json().rootPage.id
    const peek = await app.inject(asActor(stranger, { method: 'GET', url: `/api/v1/pages/${rootId}` }))
    expect(peek.statusCode).toBe(404)
    const search = await app.inject(asActor(stranger, { method: 'GET', url: `/api/v1/pages/search?q=Iso${run}` }))
    expect(search.json().items).toHaveLength(0)
  })

  it('lets viewers browse but not instantiate', async () => {
    const res = await instantiate('task-tracker', {}, viewer)
    expect(res.statusCode).toBe(403)
  })

  it('replays an idempotent retry instead of building a second tree', async () => {
    const key = `tpl-${run}`
    const payload = { title: `Retry ${run}` }
    const first = await instantiate('meeting-notes', payload, owner, { 'idempotency-key': key })
    const second = await instantiate('meeting-notes', payload, owner, { 'idempotency-key': key })
    expect(first.statusCode).toBe(201)
    expect(second.json().rootPage.id).toBe(first.json().rootPage.id)
  })
})
