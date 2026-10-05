import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * TRACKER_SYNC.md step 2 (NOTION.md N0–N1a) — the Notion provider against a stub
 * Notion behind a mocked `guardedFetch`, then the same engine routes Jira uses.
 *
 * The claims under test are the ones Notion makes different from Jira: there are
 * no fixed fields, so every write goes through property roles; a row without the
 * case-link column cannot be created idempotently and is refused; a select option
 * that does not exist is never minted; and Notion's size limits are the
 * renderer's problem, nobody else's.
 */

type Call = { method: string; path: string; headers: Record<string, string>; body: any; query: URLSearchParams }
const calls: Call[] = []

const DS = '11111111-1111-4111-8111-111111111111'
const DS_BARE = '22222222-2222-4222-8222-222222222222'
const PAGE_LOOSE = '99999999-9999-4999-8999-999999999999'

const rt = (s: string) => [{ type: 'text', plain_text: s, text: { content: s } }]

function tasksSchema(withCaseLink = true) {
  return {
    Name: { id: 'title', name: 'Name', type: 'title', title: {} },
    Status: {
      id: 'st',
      name: 'Status',
      type: 'status',
      status: {
        options: [
          { id: 'o-todo', name: 'Not started' },
          { id: 'o-prog', name: 'In progress' },
          { id: 'o-done', name: 'Done' },
        ],
        groups: [
          { name: 'To-do', option_ids: ['o-todo'] },
          { name: 'In progress', option_ids: ['o-prog'] },
          { name: 'Complete', option_ids: ['o-done'] },
        ],
      },
    },
    Priority: { id: 'pr', name: 'Priority', type: 'select', select: { options: [{ id: 'p-hi', name: 'High' }, { id: 'p-lo', name: 'Low' }] } },
    Severity: { id: 'sv', name: 'Severity', type: 'select', select: { options: [{ id: 's-1', name: 'SEV1' }] } },
    Opened: { id: 'op', name: 'Opened', type: 'date', date: {} },
    ID: { id: 'uid', name: 'ID', type: 'unique_id', unique_id: { prefix: 'TASK' } },
    Website: { id: 'web', name: 'Website', type: 'url', url: {} },
    Owner: { id: 'own', name: 'Owner', type: 'people', people: {} },
    ...(withCaseLink ? { 'Ibrahim case': { id: 'cl', name: 'Ibrahim case', type: 'url', url: {} } } : {}),
  } as Record<string, any>
}

interface Row {
  id: string
  ds: string
  props: Record<string, any>
  edited: string
  trashed?: boolean
  children: any[]
}

const sources = new Map<string, { id: string; title: string; properties: Record<string, any> }>()
const rows = new Map<string, Row>()
let seq = 0
let commentsForbidden = false
const pageComments: any[] = []
let failNext429 = 0

function reset() {
  calls.length = 0
  sources.clear()
  rows.clear()
  seq = 0
  commentsForbidden = false
  pageComments.length = 0
  failNext429 = 0
  sources.set(DS, { id: DS, title: 'Tasks', properties: tasksSchema() })
  sources.set(DS_BARE, { id: DS_BARE, title: 'Bare', properties: tasksSchema(false) })
}

const dsJson = (d: { id: string; title: string; properties: Record<string, any> }) => ({
  object: 'data_source',
  id: d.id,
  title: rt(d.title),
  parent: { type: 'database_id', database_id: 'db' },
  properties: d.properties,
})

function pageJson(r: Row) {
  const schema = sources.get(r.ds)!.properties
  const properties: Record<string, any> = {}
  for (const [name, def] of Object.entries(schema)) {
    const v = r.props[name]
    if (def.type === 'title') properties[name] = { id: def.id, type: 'title', title: rt((v?.title ?? []).map((x: any) => x.text.content).join('')) }
    else if (def.type === 'status') {
      const o = def.status.options.find((x: any) => x.name === (v?.status?.name ?? 'Not started'))
      properties[name] = { id: def.id, type: 'status', status: o }
    } else if (def.type === 'select') {
      const o = v?.select ? def.select.options.find((x: any) => x.name === v.select.name) ?? { id: 'minted', name: v.select.name } : null
      properties[name] = { id: def.id, type: 'select', select: o }
    } else if (def.type === 'unique_id') properties[name] = { id: def.id, type: 'unique_id', unique_id: { prefix: 'TASK', number: Number(r.id.slice(-2)) } }
    else if (def.type === 'people') properties[name] = { id: def.id, type: 'people', people: v?.people ?? [] }
    else if (def.type === 'url') properties[name] = { id: def.id, type: 'url', url: v?.url ?? null }
    else if (def.type === 'date') properties[name] = { id: def.id, type: 'date', date: v?.date ?? null }
  }
  return {
    object: 'page',
    id: r.id,
    url: `https://www.notion.so/${r.id.replace(/-/g, '')}`,
    last_edited_time: r.edited,
    in_trash: !!r.trashed,
    parent: { type: 'data_source_id', data_source_id: r.ds, database_id: 'db' },
    properties,
  }
}

const notFound = { status: 404, body: { object: 'error', code: 'object_not_found', message: 'Could not find object' } }

function fakeNotion(c: Call): { status: number; body?: unknown; headers?: Record<string, string> } {
  if (failNext429 > 0) {
    failNext429--
    return { status: 429, body: { code: 'rate_limited', message: 'slow down' }, headers: { 'retry-after': '0' } }
  }
  const p = c.path.replace('/v1', '')
  if (p === '/users/me') return { status: 200, body: { id: 'bot-1', name: 'Ibrahim', bot: { workspace_name: 'Acme' } } }
  if (p === '/search') {
    if (c.body.filter.value === 'page') return { status: 200, body: { results: [...rows.values()].slice(0, 1).map((r) => ({ id: r.id })) } }
    const q = (c.body.query ?? '').toLowerCase()
    return { status: 200, body: { results: [...sources.values()].filter((d) => d.title.toLowerCase().includes(q)).map(dsJson), has_more: false } }
  }
  if (p === '/comments' && c.method === 'POST') {
    pageComments.push({ id: `cm-${pageComments.length + 1}`, created_time: '2026-10-04T11:00:00.000Z', last_edited_time: '2026-10-04T11:00:00.000Z', created_by: { id: 'bot-1' }, rich_text: c.body.rich_text.map((x: any) => ({ plain_text: x.text.content })) })
    return { status: 200, body: { id: pageComments.at(-1)!.id } }
  }
  if (p === '/comments') return commentsForbidden ? { status: 403, body: { code: 'restricted_resource', message: 'Insufficient permissions' } } : { status: 200, body: { results: pageComments } }
  let m = /^\/data_sources\/([^/]+)$/.exec(p)
  if (m) {
    const d = sources.get(m[1]!)
    if (!d) return notFound
    if (c.method === 'PATCH') Object.entries(c.body.properties).forEach(([name, def]: [string, any]) => (d.properties[name] = { id: `new-${name}`, name, type: Object.keys(def)[0], ...def }))
    return { status: 200, body: dsJson(d) }
  }
  m = /^\/data_sources\/([^/]+)\/query$/.exec(p)
  if (m) {
    let hits = [...rows.values()].filter((r) => r.ds === m![1] && !r.trashed)
    const f = c.body.filter
    if (f?.url) hits = hits.filter((r) => r.props[f.property]?.url === f.url.equals)
    if (f?.title) hits = hits.filter((r) => JSON.stringify(r.props).toLowerCase().includes(f.title.contains.toLowerCase()))
    return { status: 200, body: { results: hits.map(pageJson) } }
  }
  if (p === '/pages' && c.method === 'POST') {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-0000000000${String(++seq).padStart(2, '0')}`
    rows.set(id, { id, ds: c.body.parent.data_source_id, props: c.body.properties, edited: `2026-10-04T10:00:0${seq}.000Z`, children: [...c.body.children] })
    return { status: 200, body: { id } }
  }
  m = /^\/pages\/([^/]+)$/.exec(p)
  if (m && c.method === 'PATCH') {
    const r = rows.get(m[1]!)!
    Object.assign(r.props, c.body.properties)
    return { status: 200, body: pageJson(r) }
  }
  if (m) {
    if (m[1] === PAGE_LOOSE) return { status: 200, body: { id: PAGE_LOOSE, parent: { type: 'page_id', page_id: 'x' }, properties: {} } }
    const r = rows.get(m[1]!)
    return r ? { status: 200, body: pageJson(r) } : notFound
  }
  m = /^\/blocks\/([^/]+)\/children$/.exec(p)
  if (m) {
    rows.get(m[1]!)!.children.push(...c.body.children)
    return { status: 200, body: { results: [] } }
  }
  return notFound
}

vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: async (_ws: string, url: URL, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.pathname,
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
      query: url.searchParams,
    }
    calls.push(call)
    expect(url.host).toBe('api.notion.com')
    const r = fakeNotion(call)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers })
  },
}))

const { notionProvider, parsePageRef } = await import('../src/modules/trackers/notion/provider.js')
const { toBlocks, batches, richText } = await import('../src/modules/trackers/notion/render.js')
const { resolveRoles, validateRoles, statusOptions, parseRolesConfig } = await import('../src/modules/trackers/notion/roles.js')
const { CONNECTOR_REGISTRY } = await import('../src/modules/data-sources/registry.js')
const { TrackerError } = await import('../src/modules/trackers/provider.js')

const conn = (config: Record<string, string> = {}) => ({
  workspaceId: 'ws',
  config: { defaultDataSourceId: DS, priorityP1: 'High', ...config },
  secrets: { integrationToken: 'ntn_x' },
})

const draft = (over: Record<string, unknown> = {}) => ({
  title: 'Checkout 500s',
  body: { blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'hello' }] }] },
  priority: 'P1' as const,
  caseRef: { caseId: 'case-1', caseNumber: 12, caseUrl: 'https://app.test/support/cases/case-1' },
  severity: 'sev1',
  openedAt: '2026-10-04T09:00:00.000Z',
  fields: {},
  ...over,
})

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    if (err instanceof TrackerError) return err.code
    throw err
  }
  return null
}

beforeEach(reset)

describe('notion render', () => {
  it('splits a rich-text run at 2000 characters and keeps every character', () => {
    const long = 'x'.repeat(4500)
    const out = richText([{ type: 'text', text: long }])
    expect(out.every((r) => r.text.content.length <= 2000)).toBe(true)
    expect(out.map((r) => r.text.content).join('')).toBe(long)
  })

  it('never splits inside a surrogate pair, and stays under the UTF-16 limit', () => {
    const out = richText([{ type: 'text', text: '😀'.repeat(1500) }])
    expect(out.every((r) => r.text.content.length <= 2000)).toBe(true)
    expect(out.map((r) => r.text.content).join('')).toBe('😀'.repeat(1500))
  })

  it('spills more than 100 rich-text objects into further blocks, and batches blocks by 100', () => {
    const blocks = toBlocks({ blocks: [{ type: 'paragraph', content: Array.from({ length: 250 }, (_, i) => ({ type: 'text' as const, text: `w${i} ` })) }] })
    expect(blocks).toHaveLength(3)
    expect(blocks.every((b: any) => b.paragraph.rich_text.length <= 100)).toBe(true)
    expect(batches(Array.from({ length: 230 }, (_, i) => i)).map((b) => b.length)).toEqual([100, 100, 30])
  })

  it('renders links, marks, bullets and code; drops a link Notion would refuse', () => {
    const blocks = toBlocks({
      blocks: [
        { type: 'heading', level: 3, content: [{ type: 'text', text: 'H' }] },
        { type: 'bullets', items: [[{ type: 'text', text: 'a', bold: true }], [{ type: 'link', text: 'b', href: 'https://x.test' }]] },
        { type: 'paragraph', content: [{ type: 'link', text: 'rel', href: '/relative' }] },
        { type: 'code', text: 'SELECT 1' },
        { type: 'divider' },
      ],
    }) as any[]
    expect(blocks.map((b) => b.type)).toEqual(['heading_3', 'bulleted_list_item', 'bulleted_list_item', 'paragraph', 'code', 'divider'])
    expect(blocks[1].bulleted_list_item.rich_text[0].annotations).toEqual({ bold: true })
    expect(blocks[2].bulleted_list_item.rich_text[0].text.link).toEqual({ url: 'https://x.test' })
    expect(blocks[3].paragraph.rich_text[0].text.link).toBeUndefined()
  })
})

describe('notion roles', () => {
  const ds = () => dsJson(sources.get(DS)!) as any

  it('detects roles by type and conventional name, and never guesses the case link', () => {
    const r = resolveRoles(ds(), undefined)
    expect(Object.fromEntries(Object.entries(r.props).map(([k, p]) => [k, p!.name]))).toEqual({
      status: 'Status',
      priority: 'Priority',
      caseLink: 'Ibrahim case',
      severity: 'Severity',
      opened: 'Opened',
      key: 'ID',
      assignee: 'Owner',
    })
    // "Website" is a URL property too, and is not ours to write into
    expect(resolveRoles(dsJson(sources.get(DS_BARE)!) as any, undefined).props.caseLink).toBeUndefined()
  })

  it('a stored role wins by id; one that no longer holds is named and falls back', () => {
    expect(resolveRoles(ds(), { caseLink: 'web' }).props.caseLink!.name).toBe('Website')
    const stale = resolveRoles(ds(), { priority: 'gone', status: 'web' })
    expect(stale.problems).toHaveLength(2)
    expect(stale.props.priority!.name).toBe('Priority')
    expect(stale.props.status!.name).toBe('Status')
    // a stored "none" is respected
    expect(resolveRoles(ds(), { priority: '' }).props.priority).toBeUndefined()
  })

  it('refuses a role on the wrong property type, and an unknown property', () => {
    expect(() => validateRoles(ds(), { priority: 'web' })).toThrow(/url property; priority needs select/)
    expect(() => validateRoles(ds(), { status: 'nope' })).toThrow(/no property with id/)
    expect(validateRoles(ds(), { caseLink: 'web', priority: '' })).toEqual({ caseLink: 'web', priority: '' })
  })

  it('reads status categories from the groups, and from done options on a select', () => {
    expect(statusOptions(resolveRoles(ds(), undefined)).map((o) => o.category)).toEqual(['todo', 'in_progress', 'done'])
    const asSelect = resolveRoles(ds(), { status: 'pr', doneOptions: ['p-lo'] })
    expect(statusOptions(asSelect)).toEqual([
      { id: 'p-hi', name: 'High', category: 'todo' },
      { id: 'p-lo', name: 'Low', category: 'done' },
    ])
    expect(() => validateRoles(ds(), { status: 'st', doneOptions: ['o-done'] })).toThrow(/only apply/)
  })

  it('reads a broken roles config as empty rather than throwing', () => {
    expect(parseRolesConfig('{not json')).toEqual({})
    expect(parseRolesConfig(JSON.stringify({ [DS]: { bogus: 'x' } }))).toEqual({})
  })
})

describe('notion provider', () => {
  it('sends the token and the pinned version on every request', async () => {
    await notionProvider.listTargets(conn())
    expect(calls[0]!.headers).toMatchObject({ authorization: 'Bearer ntn_x', 'notion-version': '2025-09-03' })
  })

  it('test names the workspace, the count, and a missing comment capability', async () => {
    rows.set('r', { id: 'r', ds: DS, props: {}, edited: '', children: [] })
    const ok = await notionProvider.test(conn())
    expect(ok).toMatchObject({ botActorId: 'bot-1' })
    expect(ok.summary).toBe('Notion workspace "Acme" as Ibrahim · can see 2 databases')
    commentsForbidden = true
    expect((await notionProvider.test(conn())).summary).toContain('"Read comments" capability is off')
    sources.clear()
    expect((await notionProvider.test(conn())).summary).toContain('nothing has been shared with this integration yet')
  })

  it('retries a short 429 and then answers', async () => {
    failNext429 = 2
    expect((await notionProvider.listTargets(conn())).map((t) => t.name)).toEqual(['Tasks', 'Bare'])
    failNext429 = 3
    expect(await code(notionProvider.listTargets(conn()))).toBe('notion_rate_limited')
  })

  it('creates a row through the roles, and never mints a select option', async () => {
    const rec = await notionProvider.create(conn({ priorityP1: 'Urgent' }), { dataSourceId: DS }, draft())
    const post = calls.find((c) => c.method === 'POST' && c.path === '/v1/pages')!
    expect(post.body.parent).toEqual({ type: 'data_source_id', data_source_id: DS })
    expect(post.body.properties['Ibrahim case']).toEqual({ url: 'https://app.test/support/cases/case-1' })
    expect(post.body.properties.Opened).toEqual({ date: { start: '2026-10-04T09:00:00.000Z' } })
    // "Urgent" is not an option of Priority → left alone; "sev1" matches SEV1 case-insensitively
    expect(post.body.properties.Priority).toBeUndefined()
    expect(post.body.properties.Severity).toEqual({ select: { name: 'SEV1' } })
    expect(post.body.properties.Website).toBeUndefined()
    expect(rec).toMatchObject({ key: 'TASK-1', title: 'Checkout 500s', status: { name: 'Not started', category: 'todo' }, container: { id: DS, name: 'Tasks' } })

    await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    expect(calls.filter((c) => c.path === '/v1/pages').at(-1)!.body.properties.Priority).toEqual({ select: { name: 'High' } })
  })

  it('appends the body past 100 blocks in follow-up requests', async () => {
    const body = { blocks: Array.from({ length: 230 }, (_, i) => ({ type: 'paragraph' as const, content: [{ type: 'text' as const, text: `p${i}` }] })) }
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft({ body }))
    expect(calls.find((c) => c.path === '/v1/pages')!.body.children).toHaveLength(100)
    expect(calls.filter((c) => c.path.endsWith('/children')).map((c) => c.body.children.length)).toEqual([100, 30])
    expect(rows.get(rec.remoteId)!.children).toHaveLength(230)
  })

  it('refuses a database with no case-link column, for create and for the idempotency lookup', async () => {
    expect(await code(notionProvider.create(conn(), { dataSourceId: DS_BARE }, draft()))).toBe('notion_case_link_missing')
    expect(await code(notionProvider.findCreatedFor(conn(), { dataSourceId: DS_BARE }, draft().caseRef))).toBe('notion_case_link_missing')
    expect(calls.some((c) => c.path === '/v1/pages')).toBe(false)
  })

  it('finds the row already created for a case by its case URL', async () => {
    expect(await notionProvider.findCreatedFor(conn(), { dataSourceId: DS }, draft().caseRef)).toBeNull()
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    const found = await notionProvider.findCreatedFor(conn(), { dataSourceId: DS }, draft().caseRef)
    expect(found!.remoteId).toBe(rec.remoteId)
    expect(calls.at(-1)!.body.filter).toEqual({ property: 'Ibrahim case', url: { equals: 'https://app.test/support/cases/case-1' } })
  })

  it('prepare adds the "Ibrahim case" URL property once, and refuses a same-named non-URL', async () => {
    const d = (await notionProvider.prepareTarget!(conn(), { dataSourceId: DS_BARE })) as any
    expect(d).toMatchObject({ ready: true, missing: [], roles: { caseLink: { name: 'Ibrahim case' } } })
    const patches = () => calls.filter((c) => c.method === 'PATCH' && c.path.startsWith('/v1/data_sources/')).length
    expect(patches()).toBe(1)
    await notionProvider.prepareTarget!(conn(), { dataSourceId: DS_BARE })
    expect(patches()).toBe(1)

    const clash = sources.get(DS)!
    clash.properties = { ...tasksSchema(false), 'Ibrahim case': { id: 'x', name: 'Ibrahim case', type: 'rich_text', rich_text: {} } }
    expect(await code(notionProvider.prepareTarget!(conn(), { dataSourceId: DS }))).toBe('notion_case_link_clash')
  })

  it('describe reports roles, what is missing, and status options by category', async () => {
    const bare = (await notionProvider.describeTarget(conn(), { dataSourceId: DS_BARE })) as any
    expect(bare).toMatchObject({ name: 'Bare', ready: false, missing: ['caseLink'], stored: false })
    expect(bare.statusOptions.map((o: any) => o.category)).toEqual(['todo', 'in_progress', 'done'])
    expect(bare.priorityOptions.map((o: any) => o.name)).toEqual(['High', 'Low'])
    expect(await code(notionProvider.describeTarget(conn(), { dataSourceId: '33333333-3333-4333-8333-333333333333' }))).toBe('notion_data_source_not_found')
  })

  it('targetSettings validates against the live schema and merges into the roles field', async () => {
    const patch = await notionProvider.targetSettings!(conn({ roles: JSON.stringify({ [DS_BARE]: { caseLink: 'web' } }) }), {
      dataSourceId: DS.replace(/-/g, ''),
      roles: { caseLink: 'web' },
    })
    expect(JSON.parse(patch.roles!)).toEqual({ [DS_BARE]: { caseLink: 'web' }, [DS]: { caseLink: 'web' } })
    expect(await code(notionProvider.targetSettings!(conn(), { dataSourceId: DS, roles: { priority: 'web' } }))).toBe('notion_role_type')
  })

  it('resolves a page link or id, and refuses a page that is not a database row', async () => {
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    const bareId = rec.remoteId.replace(/-/g, '')
    expect(parsePageRef(`https://www.notion.so/acme/Checkout-500s-${bareId}?pvs=4`)).toBe(rec.remoteId)
    expect(parsePageRef(`https://www.notion.so/acme/db?v=1&p=${bareId}&pm=s`)).toBe(rec.remoteId)
    expect(() => parsePageRef('https://evil.test/' + bareId)).toThrow(/not Notion/)
    expect(() => parsePageRef('OPS-12')).toThrow(/not a Notion page/)
    expect((await notionProvider.resolve(conn(), rec.url)).remoteId).toBe(rec.remoteId)
    expect(await code(notionProvider.resolve(conn(), PAGE_LOOSE))).toBe('notion_not_a_row')
    rows.get(rec.remoteId)!.trashed = true
    expect(await code(notionProvider.get(conn(), rec.remoteId))).toBe('notion_page_not_found')
  })

  it('searches titles across the configured databases, newest first; a raw filter needs a default', async () => {
    await notionProvider.create(conn(), { dataSourceId: DS }, draft({ title: 'Checkout 500s' }))
    await notionProvider.create(conn(), { dataSourceId: DS }, draft({ title: 'Login slow' }))
    const all = await notionProvider.search(conn(), '', { advanced: false })
    expect(all.map((r) => r.title)).toEqual(['Login slow', 'Checkout 500s'])
    expect((await notionProvider.search(conn(), 'checkout', { advanced: false })).map((r) => r.title)).toEqual(['Checkout 500s'])
    expect(await code(notionProvider.search(conn({ defaultDataSourceId: '' }), '{"a":1}', { advanced: true }))).toBe('notion_filter_scope')
    expect(await code(notionProvider.search(conn(), 'nope', { advanced: true }))).toBe('notion_filter_invalid')
  })

  it('the connector config is strict and refuses a roles field that is not a JSON object', () => {
    const schema = CONNECTOR_REGISTRY.notion!.config
    expect(schema.safeParse({ defaultDataSourceId: DS, roles: '{}' }).success).toBe(true)
    expect(schema.safeParse({ roles: '[1]' }).success).toBe(false)
    expect(schema.safeParse({ siteUrl: 'https://x' }).success).toBe(false)
    expect(CONNECTOR_REGISTRY.notion!.secretKeys).toEqual(['integrationToken', 'webhookToken', 'webhookSecret'])
  })
})

// ─── TRACKER_SYNC step 4 (NOTION.md N1b) — the two-way half ──────────────────

describe('notion two-way', () => {
  const { createHmac } = require('node:crypto') as typeof import('node:crypto')

  it('sets a status by option id or name, and refuses one that no longer exists rather than minting it', async () => {
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    expect(await notionProvider.setStatus(conn(), rec.remoteId, 'o-done')).toEqual({ ok: true })
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', body: { properties: { Status: { status: { name: 'Done' } } } } })
    expect((await notionProvider.get(conn(), rec.remoteId)).status).toEqual({ id: 'o-done', name: 'Done', category: 'done' })
    expect(await notionProvider.setStatus(conn(), rec.remoteId, 'in progress')).toEqual({ ok: true })
    const patches = calls.filter((c) => c.method === 'PATCH').length
    expect(await notionProvider.setStatus(conn(), rec.remoteId, 'Shipped')).toEqual({ ok: false, reason: 'status "Shipped" no longer exists on Tasks' })
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(patches)
  })

  it('sets a priority only to an option that exists; unmapped is skipped', async () => {
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    expect(await notionProvider.setPriority(conn(), rec.remoteId, 'P2')).toEqual({ ok: true, skipped: true })
    expect(await notionProvider.setPriority(conn({ priorityP2: 'low' }), rec.remoteId, 'P2')).toEqual({ ok: true })
    expect(calls.at(-1)!.body.properties).toEqual({ Priority: { select: { name: 'Low' } } })
    expect(await notionProvider.setPriority(conn({ priorityP2: 'Urgent' }), rec.remoteId, 'P2')).toMatchObject({ ok: false })
  })

  it('posts a comment as one rich-text run, reads comments back as text, and treats a missing capability as none', async () => {
    const rec = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    const doc = { blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'Dana on ' }, { type: 'link' as const, text: 'SUP-12', href: 'https://app.test/c' }] }, { type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'restarted' }] }] }
    const { commentId } = await notionProvider.addComment(conn(), rec.remoteId, doc)
    const post = calls.at(-1)!
    expect(post.body.parent).toEqual({ page_id: rec.remoteId })
    expect(post.body.rich_text.map((x: any) => x.text.content).join('')).toBe('Dana on SUP-12\n\nrestarted')
    expect(await notionProvider.comment(conn(), rec.remoteId, commentId)).toMatchObject({ id: commentId, authorId: 'bot-1', authorName: 'Notion user', body: 'Dana on SUP-12\n\nrestarted' })
    expect(await notionProvider.comment(conn(), rec.remoteId, 'gone')).toBeNull()
    expect(await notionProvider.commentsSince(conn(), rec.remoteId, '2026-10-04T12:00:00.000Z')).toEqual([])
    expect(await notionProvider.commentsSince(conn(), rec.remoteId, '2026-10-04T10:00:00.000Z')).toHaveLength(1)
    commentsForbidden = true
    expect(await notionProvider.commentsSince(conn(), rec.remoteId, '2026-10-04T10:00:00.000Z')).toEqual([])
  })

  it('changedSince queries each data source by last_edited_time and keeps only linked rows', async () => {
    const a = await notionProvider.create(conn(), { dataSourceId: DS }, draft())
    await notionProvider.create(conn(), { dataSourceId: DS }, draft({ title: 'unlinked' }))
    const out = await notionProvider.changedSince(conn(), [{ remoteId: a.remoteId, containerId: DS }], '2026-10-04T00:00:00.000Z')
    expect(out.map((r) => r.remoteId)).toEqual([a.remoteId])
    expect(calls.at(-1)!.body.filter).toEqual({ timestamp: 'last_edited_time', last_edited_time: { on_or_after: '2026-10-04T00:00:00.000Z' } })
    expect(notionProvider.commentsTouchRecord).toBe(false)
  })

  it('handshake: the verification token is accepted only while the connector has no secret', () => {
    const raw = Buffer.from(JSON.stringify({ verification_token: 'secret_abc' }))
    expect(notionProvider.webhook.handshake!(conn(), raw)).toEqual({ secrets: { webhookSecret: 'secret_abc' }, show: 'secret_abc' })
    const signed = { ...conn(), secrets: { integrationToken: 'ntn_x', webhookSecret: 'already' } }
    expect(notionProvider.webhook.handshake!(signed, raw)).toBeNull()
    // an event that merely carries the field is not a handshake
    expect(notionProvider.webhook.handshake!(conn(), Buffer.from(JSON.stringify({ verification_token: 'x', type: 'page.deleted' })))).toBeNull()
  })

  it('verifies X-Notion-Signature and parses thin events', () => {
    const body = { id: 'evt-1', type: 'page.properties_updated', entity: { id: 'page-1', type: 'page' }, authors: [{ id: 'bot-1', type: 'bot' }] }
    const raw = Buffer.from(JSON.stringify(body))
    const signed = { ...conn(), secrets: { integrationToken: 'ntn_x', webhookSecret: 'shh' } }
    const sig = `sha256=${createHmac('sha256', 'shh').update(raw).digest('hex')}`
    expect(notionProvider.webhook.verify(conn(), {}, raw).status).toBe('unverifiable')
    expect(notionProvider.webhook.verify(signed, { 'x-notion-signature': sig }, raw).status).toBe('verified')
    expect(notionProvider.webhook.verify(signed, { 'x-notion-signature': 'sha256=bad' }, raw).status).toBe('failed')
    const parse = (b: object) => notionProvider.webhook.parse(conn(), {}, Buffer.from(JSON.stringify(b)))
    expect(parse(body)).toEqual([{ kind: 'record.changed', remoteId: 'page-1', actorId: 'bot-1', eventId: 'evt-1' }])
    expect(parse({ ...body, type: 'page.deleted' })[0]).toMatchObject({ kind: 'record.deleted' })
    expect(parse({ id: 'evt-2', type: 'comment.created', entity: { id: 'cm-1', type: 'comment' }, authors: [{ id: 'u-1' }], data: { page_id: 'page-1' } })).toEqual([
      { kind: 'comment.changed', remoteId: 'page-1', commentId: 'cm-1', actorId: 'u-1', eventId: 'evt-2' },
    ])
    expect(parse({ id: 'evt-3', type: 'page.content_updated', entity: { id: 'page-1' } })).toEqual([])
  })
})

// ─── the engine routes, with Notion as the provider ──────────────────────────

const { buildApp } = await import('../src/app.js')
const { closeDb } = await import('../src/db/index.js')
const { closeAllPools } = await import('../src/modules/data-sources/pools.js')
const { closeSupportSweepRedis } = await import('../src/modules/support/scheduling.js')
const { closeQueues } = await import('../src/queue/index.js')

describe('tracker engine over notion', () => {
  let app: FastifyInstance
  const run = Date.now()
  let owner: { cookie: string; workspaceId: string }
  let connectorId: string
  let caseId: string

  const as = (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
  })

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `ntn${run}@example.com`, password: 'correct-horse-battery', name: 'owner' },
    })
    expect(reg.statusCode).toBe(201)
    const cookie = reg.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    owner = { cookie, workspaceId: me.json().workspaces[0].id }
    reset()
    const created = await app.inject(
      as({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `notion-${run}`, name: 'Acme Notion', type: 'notion', config: { defaultDataSourceId: DS_BARE, priorityP1: 'High' }, secrets: { integrationToken: 'ntn_x' } },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    connectorId = created.json().id
    const c = await app.inject(as({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Checkout 500s', type: 'incident', priority: 'P1' } }))
    expect(c.statusCode, c.body).toBe(201)
    caseId = c.json().id
  })

  afterAll(async () => {
    await app.close()
    await closeSupportSweepRedis()
    await closeAllPools()
    await closeQueues()
    await closeDb()
  })

  // the per-test reset above would wipe the stub between these steps; re-seed what they share
  const keep = new Map<string, Row>()
  beforeEach(() => {
    for (const [k, v] of keep) rows.set(k, v)
    sources.get(DS_BARE)!.properties = bareProps
  })
  let bareProps = tasksSchema(false)

  it('lists the connector, tests it, and refuses a create into a database with no case link', async () => {
    const list = await app.inject(as({ method: 'GET', url: '/api/v1/trackers/connectors' }))
    expect(list.json().items).toEqual([expect.objectContaining({ id: connectorId, provider: 'notion', label: 'Notion', defaultTarget: { dataSourceId: DS_BARE } })])
    const test = await app.inject(as({ method: 'POST', url: `/api/v1/data-sources/${connectorId}/test` }))
    expect(test.json()).toMatchObject({ ok: true, message: expect.stringContaining('can see 2 databases') })
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('notion_case_link_missing')
  })

  it('saves a role mapping through the settings route, onto the connector config', async () => {
    const res = await app.inject(
      as({ method: 'PUT', url: `/api/v1/trackers/${connectorId}/targets/settings`, payload: { dataSourceId: DS_BARE, roles: { caseLink: 'web' } } }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ ready: true, stored: true, roles: { caseLink: { name: 'Website' } } })
    const src = await app.inject(as({ method: 'GET', url: `/api/v1/data-sources/${connectorId}` }))
    expect(JSON.parse(src.json().config.roles)).toEqual({ [DS_BARE]: { caseLink: 'web' } })
    const bad = await app.inject(
      as({ method: 'PUT', url: `/api/v1/trackers/${connectorId}/targets/settings`, payload: { dataSourceId: DS_BARE, roles: { priority: 'web' } } }),
    )
    expect(bad.json().error.code).toBe('notion_role_type')
  })

  it('creates a row, links it once, and a second create reuses it', async () => {
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode, res.body).toBe(201)
    const { link } = res.json()
    expect(link).toMatchObject({ provider: 'notion', connectorName: 'Acme Notion', origin: 'created', status: 'Not started', statusCategory: 'todo', priority: 'High' })
    expect(link.container).toEqual({ id: DS_BARE, name: 'Bare' })
    const row = rows.get(link.remoteId)!
    keep.set(row.id, row)
    // the mapped column carries the case URL; the body links back too
    expect(row.props.Website.url).toContain(`/support/cases/${caseId}`)
    expect(JSON.stringify(row.children)).toContain(`/support/cases/${caseId}`)

    const again = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(again.statusCode, again.body).toBe(200)
    expect(again.json()).toMatchObject({ reused: true, link: { id: link.id } })
    expect(rows.size).toBe(1)

    const linked = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/link`, payload: { connectorId, ref: link.url } }))
    expect(linked.json()).toMatchObject({ existed: true, link: { id: link.id, origin: 'created' } })
  })

  it('prepare changes nothing in Notion when a case-link column is already mapped', async () => {
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/trackers/${connectorId}/targets/prepare`, payload: { dataSourceId: DS_BARE } }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ ready: true, roles: { caseLink: { name: 'Website' } } })
    expect(calls.some((c) => c.method === 'PATCH' && c.path.startsWith('/v1/data_sources/'))).toBe(false)
  })

  it('a refresh of a row deleted in Notion keeps the snapshot and says why', async () => {
    const [row] = [...keep.values()]
    row!.trashed = true
    const links = (await app.inject(as({ method: 'GET', url: `/api/v1/support/cases/${caseId}/trackers` }))).json().items
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/${links[0].id}/refresh` }))
    expect(res.json()).toMatchObject({ title: 'Checkout 500s', missing: true, lastError: { message: expect.stringContaining('no such row') } })
  })
})
