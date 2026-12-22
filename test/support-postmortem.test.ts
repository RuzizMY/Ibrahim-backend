import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * TRACKER_SYNC.md step 5 (NOTION.md N2) — postmortem publish, through the real
 * routes and Postgres, with Notion faked behind `guardedFetch`.
 *
 * What is under test is mostly what must NOT happen: no customer identity or
 * conversation on the page, no secret that slipped into a note, no generated root
 * cause, no second page from a second press, and no block a person added removed
 * by a re-publish.
 */

const BOT = 'bot-1'
const PARENT = 'aaaaaaaa-0000-4000-8000-000000000001'
const DB_ID = 'bbbbbbbb-0000-4000-8000-000000000002'
const DS_ID = 'cccccccc-0000-4000-8000-000000000003'

interface Blk {
  id: string
  type: string
  created_by: { id: string }
  created_time: string
  text: string
  raw: any
}
interface Pg {
  id: string
  parent: any
  title: string
  props: any
  blocks: Blk[]
  trashed?: boolean
  created_time: string
  created_by: { id: string }
}
const pages = new Map<string, Pg>()
const calls: Array<{ method: string; path: string; body: any }> = []
let seq = 0
const uid = (p: string) => `${p}${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`

const textOf = (block: any): string => {
  const body = block[block.type] ?? {}
  return (body.rich_text ?? []).map((x: any) => x.text.content).join('')
}
const titleOf = (props: any) => Object.values(props as Record<string, any>).find((p: any) => p.title)?.title.map((x: any) => x.text.content).join('') ?? ''
const pageJson = (p: Pg) => ({
  id: p.id,
  url: `https://www.notion.so/${p.id.replace(/-/g, '')}`,
  in_trash: !!p.trashed,
  created_time: p.created_time,
  created_by: p.created_by,
  parent: p.parent,
  properties: { Name: { id: 'title', type: 'title', title: [{ plain_text: p.title }] } },
})

function fakeNotion(method: string, path: string, body: any): { status: number; body?: unknown } {
  const p = path.replace('/v1', '')
  const nf = { status: 404, body: { code: 'object_not_found', message: 'nope' } }
  if (p === '/users/me') return { status: 200, body: { id: BOT, name: 'Ibrahim' } }
  if (p === `/data_sources/${DB_ID}`) return nf
  if (p === `/databases/${DB_ID}`) return { status: 200, body: { id: DB_ID, data_sources: [{ id: DS_ID }] } }
  if (p === `/data_sources/${DS_ID}`) {
    return {
      status: 200,
      body: {
        id: DS_ID,
        title: [{ plain_text: 'Postmortems' }],
        properties: {
          Name: { id: 'title', name: 'Name', type: 'title' },
          'Ibrahim case': { id: 'cl', name: 'Ibrahim case', type: 'url' },
          Severity: { id: 'sv', name: 'Severity', type: 'select', select: { options: [{ id: 's1', name: 'Critical' }] } },
          Opened: { id: 'op', name: 'Opened', type: 'date' },
        },
      },
    }
  }
  if (p === `/data_sources/${DS_ID}/query`) {
    const want = body.filter.title.equals
    return { status: 200, body: { results: [...pages.values()].filter((x) => x.parent.data_source_id === DS_ID && x.title === want && !x.trashed).map(pageJson) } }
  }
  if (p === '/pages' && method === 'POST') {
    const id = uid('d')
    pages.set(id, { id, parent: body.parent, title: titleOf(body.properties), props: body.properties, blocks: [], created_time: new Date().toISOString(), created_by: { id: BOT } })
    return { status: 200, body: pageJson(pages.get(id)!) }
  }
  let m = /^\/pages\/([^/]+)$/.exec(p)
  if (m) {
    const pg = pages.get(m[1]!)
    if (!pg) return nf
    if (method === 'PATCH') {
      pg.props = { ...pg.props, ...body.properties }
      pg.title = titleOf(body.properties) || pg.title
    }
    return { status: 200, body: pageJson(pg) }
  }
  m = /^\/blocks\/([^/]+)\/children$/.exec(p)
  if (m) {
    if (m[1] === PARENT) {
      const kids = [...pages.values()].filter((x) => x.parent.page_id === PARENT && !x.trashed)
      return { status: 200, body: { results: kids.map((k) => ({ id: k.id, type: 'child_page', child_page: { title: k.title }, created_time: k.created_time, created_by: k.created_by })) } }
    }
    const pg = pages.get(m[1]!)
    if (!pg) return nf
    if (method === 'PATCH') {
      const added: Blk[] = body.children.map((raw: any) => ({ id: uid('e'), type: raw.type, created_by: { id: BOT }, created_time: new Date().toISOString(), text: textOf(raw), raw }))
      pg.blocks.push(...added)
      return { status: 200, body: { results: added.map((b) => ({ id: b.id })) } }
    }
    return { status: 200, body: { results: pg.blocks.map(({ raw: _raw, text: _text, ...b }) => b), has_more: false } }
  }
  m = /^\/blocks\/([^/]+)$/.exec(p)
  if (m && method === 'DELETE') {
    for (const pg of pages.values()) pg.blocks = pg.blocks.filter((b) => b.id !== m![1])
    return { status: 200, body: { id: m[1] } }
  }
  return nf
}

vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: async (_ws: string, url: URL, init: { method?: string; body?: string }) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method: init.method ?? 'GET', path: url.pathname, body })
    expect(url.host).toBe('api.notion.com')
    const r = fakeNotion(init.method ?? 'GET', url.pathname, body)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
  },
}))

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { supportCases, supportCaseLinks } = await import('../src/db/schema/support.js')
const { closeAllPools } = await import('../src/modules/data-sources/pools.js')
const { closeSupportSweepRedis } = await import('../src/modules/support/scheduling.js')
const { closeQueues } = await import('../src/queue/index.js')
const { toBlocks } = await import('../src/modules/trackers/notion/render.js')
const { toAdf, toWiki } = await import('../src/modules/trackers/jira/render.js')
const { toMarkdown } = await import('../src/modules/trackers/clickup/render.js')
const { eq } = await import('drizzle-orm')

let app: FastifyInstance
const run = Date.now()
let owner: { cookie: string; workspaceId: string }
let connectorId: string
let caseId: string

const as = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) } })
const api = async (method: string, url: string, payload?: unknown) => {
  const res = await app.inject(as({ method: method as 'GET', url: `/api/v1${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) }))
  return { status: res.statusCode, body: res.body ? res.json() : null }
}
const publish = () => api('POST', `/support/cases/${caseId}/postmortem`, { connectorId })
const thePage = () => [...pages.values()].filter((p) => !p.trashed)
const pageText = (p: Pg) => p.blocks.map((b) => b.text).join('\n')

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: `pm${run}@example.com`, password: 'correct-horse-battery', name: 'Owner Olu' } })
  expect(reg.statusCode).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }

  const conn = await api('POST', '/data-sources', { slug: `notion-pm-${run}`, name: 'Acme Notion', type: 'notion', config: {}, secrets: { integrationToken: 'ntn_x' } })
  expect(conn.status, JSON.stringify(conn.body)).toBe(201)
  connectorId = conn.body.id

  const customer = await api('POST', '/support/customers', { name: 'Globex Corp', email: 'ceo@globex.example' })
  expect(customer.status, JSON.stringify(customer.body)).toBe(201)
  const c = await api('POST', '/support/cases', { title: 'Checkout 500s', type: 'incident', priority: 'P1', severity: 'critical', customerId: customer.body.id, description: 'Payments fail at checkout.' })
  expect(c.status, JSON.stringify(c.body)).toBe(201)
  caseId = c.body.id
  await api('POST', `/support/cases/${caseId}/messages`, { direction: 'outbound', body: 'Dear Globex, we are looking into your card ending 4242.' })
  await api('POST', `/support/cases/${caseId}/messages`, { direction: 'internal', body: 'Rotated the key, old one was token=sk_live_abc123456789 — restarted api.' })
  await api('POST', `/support/cases/${caseId}/tasks`, { title: 'Add a canary for the payments client' })
  const done = await api('POST', `/support/cases/${caseId}/tasks`, { title: 'Rotate the leaked key' })
  expect((await api('PATCH', `/support/case-tasks/${done.body.id}`, { status: 'done' })).status).toBe(200)
  await api('PATCH', `/support/cases/${caseId}`, { status: 'investigating' })
  // an AI summary as triage would have stamped it
  await db
    .update(supportCases)
    .set({ metadata: { ai: { summary: { summary: 'Checkout failed after a key rotation.', facts: ['500s began at 10:02'], inferences: ['The old key was still cached'], recommendations: ['Add a canary'], at: 'x', model: 'm' } } } })
    .where(eq(supportCases.id, caseId))
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('neutral doc: to-do and callout in every renderer', () => {
  const doc = { blocks: [{ type: 'callout' as const, content: [{ type: 'text' as const, text: 'Draft' }] }, { type: 'todo' as const, items: [{ checked: true, content: [{ type: 'text' as const, text: 'done' }] }, { checked: false, content: [{ type: 'text' as const, text: 'open' }] }] }] }
  it('Notion blocks, Jira ADF + wiki, markdown', () => {
    const blocks = toBlocks(doc) as any[]
    expect(blocks.map((b) => b.type)).toEqual(['callout', 'to_do', 'to_do'])
    expect(blocks[1].to_do.checked).toBe(true)
    expect(blocks[2].to_do.checked).toBe(false)
    expect((toAdf(doc) as any).content.map((n: any) => n.type)).toEqual(['panel', 'bulletList'])
    expect(toWiki(doc)).toBe('{quote}Draft{quote}\n\n* (/) done\n* (x) open')
    expect(toMarkdown(doc)).toBe('> Draft\n\n- [x] done\n- [ ] open')
  })
})

describe('postmortem', () => {
  it('is refused until the connector has a destination, and a preview shows what would be written', async () => {
    const state = await api('GET', `/support/cases/${caseId}/postmortem`)
    expect(state.body).toEqual({ published: [], connectors: [{ id: connectorId, name: 'Acme Notion', configured: false }] })
    const refused = await publish()
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('notion_postmortem_parent')
    expect(pages.size).toBe(0)

    await api('PATCH', `/data-sources/${connectorId}`, { config: { postmortemParent: PARENT } })
    const before = calls.length
    const preview = await api('GET', `/support/cases/${caseId}/postmortem/preview?connectorId=${connectorId}`)
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body.title).toMatch(/^Postmortem — SUP-\d+ Checkout 500s$/)
    expect(preview.body.markdown).toContain('## Root cause')
    // a preview talks to nobody
    expect(calls.length).toBe(before)
  })

  it('publishes one page with the sections, and nothing the customer said or is', async () => {
    const res = await publish()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body).toMatchObject({ republished: false, postmortem: { version: 1, publishedBy: 'Owner Olu', connectorName: 'Acme Notion' } })
    expect(thePage()).toHaveLength(1)
    const page = thePage()[0]!
    expect(page.parent).toEqual({ type: 'page_id', page_id: PARENT })
    const headings = page.blocks.filter((b) => b.type === 'heading_2').map((b) => b.text)
    expect(headings).toEqual(['Summary', 'Impact', 'Timeline', 'Evidence', 'Root cause', 'Action items'])

    const text = pageText(page)
    expect(text).toContain('Draft: incident still open.')
    // no customer identity, no conversation — by default
    expect(text).not.toMatch(/Globex|ceo@globex|4242|Dear/)
    // no internal note either, until the connector opts in
    expect(text).not.toContain('Rotated the key')
    // the AI summary keeps its labels and says it is generated
    expect(text).toContain('Generated by AI from the case record.')
    expect(text).toContain('FACT — 500s began at 10:02')
    expect(text).toContain('INFERENCE — The old key was still cached')
    expect(text).toContain('RECOMMENDATION — Add a canary')
    // impact is computed from the case
    expect(text).toContain('Severity: critical')
    expect(text).toContain('Resolved: not yet')
    expect(text).toMatch(/Status new → investigating/)

    const todos = page.blocks.filter((b) => b.type === 'to_do')
    expect(todos.map((b) => [b.text, b.raw.to_do.checked])).toEqual([['Add a canary for the payments client', false], ['Rotate the leaked key', true]])
    const timeline = (await api('GET', `/support/cases/${caseId}/timeline`)).body.items.map((e: any) => e.type)
    expect(timeline).toContain('postmortem.published')
  })

  it('never writes a root cause: the section is a heading and a "to be written" note, whatever the AI said', async () => {
    const page = thePage()[0]!
    const at = page.blocks.findIndex((b) => b.text === 'Root cause')
    expect(page.blocks[at + 1]).toMatchObject({ type: 'callout', text: 'To be written by the team. Ibrahim leaves this empty on purpose.' })
    expect(page.blocks[at + 2]!.text).toBe('Action items')
  })

  it('re-publish updates the same page, removes only blocks our bot wrote and recorded, and keeps what people added', async () => {
    const page = thePage()[0]!
    const oldIds = page.blocks.map((b) => b.id)
    // a person writes the root cause in Notion; and pastes a copy of one of our lines
    page.blocks.push({ id: 'human-1', type: 'paragraph', created_by: { id: 'dana' }, created_time: '', text: 'Root cause: the cache TTL outlived the key.', raw: {} })
    page.blocks.push({ id: 'human-2', type: 'paragraph', created_by: { id: 'dana' }, created_time: '', text: 'Severity: critical', raw: {} })
    // and a block our bot made that we never recorded (another tool using the same integration)
    page.blocks.push({ id: 'bot-other', type: 'paragraph', created_by: { id: BOT }, created_time: '', text: 'from another automation', raw: {} })

    await api('PATCH', `/support/cases/${caseId}`, { status: 'resolved', resolutionSummary: 'Cache TTL lowered; key rotation now flushes it.' })
    const res = await publish()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ republished: true, keptHumanBlocks: 3, postmortem: { version: 2 } })
    expect(thePage()).toHaveLength(1)

    const after = thePage()[0]!
    expect(after.blocks.some((b) => oldIds.includes(b.id))).toBe(false)
    expect(after.blocks.slice(0, 3).map((b) => b.id)).toEqual(['human-1', 'human-2', 'bot-other'])
    const text = pageText(after)
    expect(text).toContain('Everything people added to this page was kept, above.')
    // resolved now: no draft note, the written summary replaces the AI one
    expect(text).not.toContain('Draft: incident still open')
    expect(text).toContain('Cache TTL lowered; key rotation now flushes it.')
    expect(text).not.toContain('Generated by AI')
    expect(text).toMatch(/Time to resolve: \d+m/)
    expect((await api('GET', `/support/cases/${caseId}/postmortem`)).body.published).toHaveLength(1)
  })

  it('opting in adds internal notes — redacted — and the customer by name only', async () => {
    await api('PATCH', `/data-sources/${connectorId}`, { config: { postmortemIncludeNotes: 'true', postmortemIncludeCustomer: 'true' } })
    await publish()
    const text = pageText(thePage()[0]!)
    expect(text).toContain('Rotated the key')
    expect(text).toContain('[REDACTED]')
    expect(text).not.toContain('sk_live_abc123456789')
    expect(text).toContain('Customer: Globex Corp')
    expect(text).not.toMatch(/ceo@globex|Dear Globex|4242/)
    await api('PATCH', `/data-sources/${connectorId}`, { config: { postmortemIncludeNotes: 'false', postmortemIncludeCustomer: 'false' } })
  })

  it('a page deleted in Notion is published afresh, and the link follows it', async () => {
    const old = thePage()[0]!
    old.trashed = true
    const res = await publish()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body).toMatchObject({ republished: false, postmortem: { version: 1 } })
    expect(thePage()).toHaveLength(1)
    expect(thePage()[0]!.id).not.toBe(old.id)
    const state = (await api('GET', `/support/cases/${caseId}/postmortem`)).body
    expect(state.published).toHaveLength(1)
    expect(state.published[0].url).toContain(thePage()[0]!.id.replace(/-/g, ''))
  })

  it('a create whose answer was lost does not become a second page', async () => {
    // the page exists in Notion, but our link row never got written
    await db.delete(supportCaseLinks).where(eq(supportCaseLinks.caseId, caseId))
    const before = thePage()[0]!.id
    const res = await publish()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(thePage()).toHaveLength(1)
    expect(thePage()[0]!.id).toBe(before)
    // and it holds one write-up, not two stacked
    expect(thePage()[0]!.blocks.filter((b) => b.text === 'Root cause')).toHaveLength(1)
  })

  it('two presses at once make one page', async () => {
    const [a, b] = await Promise.all([publish(), publish()])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(thePage()).toHaveLength(1)
  })

  it('a database parent: a database link resolves to its data source, and only real columns are written', async () => {
    await api('PATCH', `/data-sources/${connectorId}`, { config: { postmortemParent: `https://www.notion.so/acme/${DB_ID.replace(/-/g, '')}?v=1`, postmortemParentKind: 'data_source' } })
    await db.delete(supportCaseLinks).where(eq(supportCaseLinks.caseId, caseId))
    for (const p of pages.values()) p.trashed = true
    const res = await publish()
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const page = thePage()[0]!
    expect(page.parent).toEqual({ type: 'data_source_id', data_source_id: DS_ID })
    expect(page.props['Ibrahim case'].url).toContain(`/support/cases/${caseId}`)
    expect(page.props.Severity).toEqual({ select: { name: 'Critical' } })
    expect(page.props.Opened.date.start).toMatch(/^\d{4}-/)
    expect(Object.keys(page.props).sort()).toEqual(['Ibrahim case', 'Name', 'Opened', 'Severity'])
  })

  it('is not a tracker link, cannot be forged through the generic link route, and refuses a non-Notion connector', async () => {
    expect((await api('GET', `/support/cases/${caseId}/trackers`)).body.items).toEqual([])
    const forged = await api('POST', `/support/cases/${caseId}/links`, { targetType: 'document', targetId: `${connectorId}:x` })
    expect(forged.status).toBe(400)
    const jira = await api('POST', '/data-sources', { slug: `jira-pm-${run}`, name: 'Jira', type: 'jira', config: { deployment: 'cloud', siteUrl: 'https://a.atlassian.net', email: 'a@b.io' }, secrets: { apiToken: 't' } })
    const res = await api('POST', `/support/cases/${caseId}/postmortem`, { connectorId: jira.body.id })
    expect(res.body.error.code).toBe('postmortem_unsupported')
  })
})
