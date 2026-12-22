import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * TRACKER_SYNC.md step 3 (CLICKUP.md C0–C1) — the ClickUp provider against a stub
 * ClickUp behind a mocked `guardedFetch`, then the same engine routes Jira and
 * Notion use.
 *
 * The claims under test: a status `type` is the category; a task is found again by
 * the case URL in a custom field, never by a tag per case; a list without that
 * field is refused before any write; a custom id resolves through the workspace;
 * and a space with the Priority ClickApp off still gets its task.
 */

type Call = { method: string; path: string; headers: Record<string, string>; body: any; query: URLSearchParams }
const calls: Call[] = []

const LIST = '901'
const LIST_BARE = '902'

interface Task {
  id: string
  custom_id: string | null
  name: string
  list: string
  status: { status: string; type: string }
  priority: number | null
  fields: Record<string, string>
  updated: number
  archived?: boolean
  body: any
}

let teams: Array<{ id: string; name: string }>
let fields: Record<string, Array<{ id: string; name: string; type: string }>>
const tasks = new Map<string, Task>()
let seq = 0
let prioritiesOff = false
let rateLimited = 0
const taskComments: any[] = []

const LISTS: Record<string, any> = {
  [LIST]: {
    id: LIST,
    name: 'Backend',
    space: { id: 's1', name: 'Eng' },
    folder: { id: 'f1', name: 'Platform', hidden: false },
    statuses: [
      { id: 'st1', status: 'to do', type: 'open' },
      { status: 'in progress', type: 'custom' },
      { id: 'st3', status: 'fixed', type: 'done' },
      { id: 'st4', status: 'closed', type: 'closed' },
    ],
  },
  [LIST_BARE]: { id: LIST_BARE, name: 'Loose', space: { id: 's1', name: 'Eng' }, folder: { id: 'h', name: 'hidden', hidden: true }, statuses: [{ status: 'open', type: 'open' }] },
}

function reset() {
  calls.length = 0
  tasks.clear()
  seq = 0
  prioritiesOff = false
  rateLimited = 0
  taskComments.length = 0
  teams = [{ id: '77', name: 'Acme' }]
  fields = {
    [LIST]: [
      { id: 'cf-web', name: 'Website', type: 'url' },
      { id: 'cf-case', name: 'Ibrahim case', type: 'url' },
      { id: 'cf-txt', name: 'Notes', type: 'short_text' },
    ],
    [LIST_BARE]: [{ id: 'cf-web', name: 'Website', type: 'url' }],
  }
}

const taskJson = (t: Task) => ({
  id: t.id,
  custom_id: t.custom_id,
  name: t.name,
  url: `https://app.clickup.com/t/${t.id}`,
  status: t.status,
  priority: t.priority ? { id: String(t.priority), priority: ['', 'urgent', 'high', 'normal', 'low'][t.priority] } : null,
  assignees: [{ username: 'dana' }],
  list: { id: t.list, name: LISTS[t.list].name },
  date_updated: String(t.updated),
  archived: !!t.archived,
})

function fakeClickUp(c: Call): { status: number; body?: unknown; headers?: Record<string, string> } {
  if (rateLimited > 0) {
    rateLimited--
    return { status: 429, body: { err: 'Rate limit reached' }, headers: { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000)) } }
  }
  if (c.headers.authorization !== 'pk_x') return { status: 401, body: { err: 'Token invalid', ECODE: 'OAUTH_025' } }
  const p = c.path.replace('/api/v2', '')
  if (p === '/user') return { status: 200, body: { user: { id: 5, username: 'ibrahim-bot' } } }
  if (p === '/team') return { status: 200, body: { teams } }
  if (p === '/team/77/space') return { status: 200, body: { spaces: [{ id: 's1', name: 'Eng' }] } }
  if (p === '/space/s1') return { status: 200, body: { id: 's1', features: { priorities: { enabled: !prioritiesOff } } } }
  if (p === '/space/s1/folder') return { status: 200, body: { folders: [{ id: 'f1', name: 'Platform', lists: [{ id: LIST, name: 'Backend' }] }] } }
  if (p === '/space/s1/list') return { status: 200, body: { lists: [{ id: LIST_BARE, name: 'Loose' }] } }
  let m = /^\/list\/(\d+)$/.exec(p)
  if (m) return LISTS[m[1]!] ? { status: 200, body: LISTS[m[1]!] } : { status: 401, body: { err: 'Team not authorized', ECODE: 'OAUTH_027' } }
  m = /^\/list\/(\d+)\/field$/.exec(p)
  if (m) return { status: 200, body: { fields: fields[m[1]!] ?? [] } }
  m = /^\/list\/(\d+)\/task$/.exec(p)
  if (m && c.method === 'POST') {
    if (prioritiesOff && 'priority' in c.body) return { status: 400, body: { err: 'Priorities are not enabled for this space' } }
    const id = `86abc${++seq}`
    tasks.set(id, {
      id,
      custom_id: `DEV-${seq}`,
      name: c.body.name,
      list: m[1]!,
      status: { status: 'to do', type: 'open' },
      priority: c.body.priority ?? null,
      fields: Object.fromEntries((c.body.custom_fields ?? []).map((f: any) => [f.id, f.value])),
      updated: 1_760_000_000_000 + seq * 1000,
      body: c.body,
    })
    return { status: 200, body: { id } }
  }
  if (m) {
    const [f] = JSON.parse(c.query.get('custom_fields') ?? '[]')
    return { status: 200, body: { tasks: [...tasks.values()].filter((t) => t.list === m![1] && (!f || t.fields[f.field_id] === f.value)).map(taskJson) } }
  }
  if (p === '/team/77/task') {
    const lists = c.query.getAll('list_ids[]')
    const hits = [...tasks.values()].filter((t) => !lists.length || lists.includes(t.list)).sort((a, b) => b.updated - a.updated)
    return { status: 200, body: { tasks: hits.map(taskJson) } }
  }
  m = /^\/task\/([^/]+)\/comment$/.exec(p)
  if (m && c.method === 'POST') {
    taskComments.unshift({ id: 9000 + taskComments.length, comment_text: c.body.comment_text, user: { id: 5, username: 'ibrahim-bot' }, date: String(1_760_000_500_000 + taskComments.length) })
    return { status: 200, body: { id: taskComments[0]!.id } }
  }
  if (m) {
    const start = c.query.get('start_id')
    const from = start ? taskComments.findIndex((x) => String(x.id) === start) + 1 : 0
    return { status: 200, body: { comments: taskComments.slice(from, from + 25) } }
  }
  if (p === '/team/77/webhook' && c.method === 'POST') return { status: 200, body: { id: 'wh-new', webhook: { id: 'wh-new', secret: 'cu-secret' } } }
  if (/^\/webhook\//.test(p) && c.method === 'DELETE') return { status: 200, body: {} }
  m = /^\/task\/([^/]+)$/.exec(p)
  if (m && c.method === 'PUT') {
    const t = tasks.get(m[1]!)!
    if ('priority' in c.body && prioritiesOff) return { status: 400, body: { err: 'Priorities are not enabled for this space' } }
    if (c.body.status) t.status = LISTS[t.list].statuses.find((s: any) => s.status === c.body.status)
    if (c.body.priority) t.priority = c.body.priority
    return { status: 200, body: taskJson(t) }
  }
  if (m) {
    const ref = decodeURIComponent(m[1]!)
    const custom = c.query.get('custom_task_ids') === 'true'
    if (custom && c.query.get('team_id') !== '77') return { status: 400, body: { err: 'team_id required' } }
    const t = custom ? [...tasks.values()].find((x) => x.custom_id === ref) : tasks.get(ref)
    return t ? { status: 200, body: taskJson(t) } : { status: 404, body: { err: 'Task not found', ECODE: 'ITEM_013' } }
  }
  return { status: 404, body: { err: 'Route not found' } }
}

vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: async (_ws: string, url: URL, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const call: Call = { method: init.method ?? 'GET', path: url.pathname, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined, query: url.searchParams }
    calls.push(call)
    expect(url.host).toBe('api.clickup.com')
    const r = fakeClickUp(call)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers })
  },
}))

const { clickupProvider, parseTaskRef, parseCaseLinkFields } = await import('../src/modules/trackers/clickup/provider.js')
const { toMarkdown } = await import('../src/modules/trackers/clickup/render.js')
const { CONNECTOR_REGISTRY } = await import('../src/modules/data-sources/registry.js')
const { TrackerError } = await import('../src/modules/trackers/provider.js')

const conn = (config: Record<string, string> = {}, token = 'pk_x') => ({ workspaceId: 'ws', config: { defaultListId: LIST, ...config }, secrets: { apiToken: token } })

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

describe('clickup render', () => {
  it('writes markdown, and keeps text as data rather than as formatting', () => {
    const md = toMarkdown({
      blocks: [
        { type: 'heading', level: 3, content: [{ type: 'text', text: 'Description' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '500 on [checkout] *again*' }, { type: 'link', text: 'SUP-12', href: 'https://x.test/a b' }] },
        { type: 'bullets', items: [[{ type: 'text', text: 'Type: ', bold: true }, { type: 'text', text: 'abc1234', code: true }], [{ type: 'link', text: 'rel', href: '/relative' }]] },
        { type: 'code', text: 'a ``` b' },
        { type: 'divider' },
      ],
    })
    expect(md).toBe(
      ['### Description', '500 on \\[checkout\\] \\*again\\*[SUP-12](https://x.test/a%20b)', '- **Type: **`abc1234`\n- rel', '````\na ``` b\n````', '---'].join('\n\n'),
    )
  })
})

describe('clickup provider', () => {
  it('sends the token bare, and tests against the one workspace the token sees', async () => {
    const r = await clickupProvider.test(conn())
    expect(calls[0]!.headers.authorization).toBe('pk_x')
    expect(r).toEqual({ botActorId: '5', summary: 'ClickUp workspace "Acme" as ibrahim-bot' })
    expect(await code(clickupProvider.test(conn({}, 'pk_bad')))).toBe('clickup_unauthorized')
  })

  it('asks which workspace when the token sees several, naming them', async () => {
    teams.push({ id: '88', name: 'Other' })
    await expect(clickupProvider.test(conn())).rejects.toThrow(/Acme \(77\), Other \(88\)/)
    expect((await clickupProvider.test(conn({ teamId: '77' }))).summary).toContain('"Acme"')
    expect(await code(clickupProvider.test(conn({ teamId: '99' })))).toBe('clickup_team_unknown')
  })

  it('walks space → folder → list into one flat list with its path', async () => {
    expect(await clickupProvider.listTargets(conn())).toEqual([
      { id: LIST_BARE, name: 'Loose', hint: 'Eng' },
      { id: LIST, name: 'Backend', hint: 'Eng / Platform' },
    ])
    expect((await clickupProvider.listTargets(conn(), 'platform')).map((t) => t.id)).toEqual([LIST])
  })

  it('describe maps status type to category and finds the case-link field by name only', async () => {
    const d = (await clickupProvider.describeTarget(conn(), { listId: LIST })) as any
    expect(d).toMatchObject({ name: 'Backend', path: 'Eng / Platform / Backend', ready: true, stored: false, caseLinkField: { id: 'cf-case' }, prioritiesEnabled: true })
    expect(d.statuses).toEqual([
      { id: 'st1', name: 'to do', category: 'todo' },
      { id: 'in progress', name: 'in progress', category: 'in_progress' },
      { id: 'st3', name: 'fixed', category: 'done' },
      { id: 'st4', name: 'closed', category: 'done' },
    ])
    expect(d.urlFields.map((f: any) => f.name)).toEqual(['Website', 'Ibrahim case'])
    // "Website" is a URL field too, and is not ours to write into
    const bare = (await clickupProvider.describeTarget(conn(), { listId: LIST_BARE })) as any
    expect(bare).toMatchObject({ path: 'Eng / Loose', ready: false, caseLinkField: null })
    expect(await code(clickupProvider.describeTarget(conn(), { listId: '999' }))).toBe('clickup_list_not_found')
  })

  it('a saved field wins; one that vanished is named and falls back', async () => {
    const saved = conn({ caseLinkFields: JSON.stringify({ [LIST_BARE]: 'cf-web', [LIST]: 'cf-gone' }) })
    expect(await clickupProvider.describeTarget(saved, { listId: LIST_BARE })).toMatchObject({ ready: true, stored: true, caseLinkField: { name: 'Website' } })
    const stale = (await clickupProvider.describeTarget(saved, { listId: LIST })) as any
    expect(stale).toMatchObject({ stored: false, caseLinkField: { id: 'cf-case' } })
    expect(stale.problems).toHaveLength(1)
    expect(parseCaseLinkFields('{bad')).toEqual({})
  })

  it('creates a task with the case link in the custom field, one shared tag, and the default priority map', async () => {
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.path).toBe(`/api/v2/list/${LIST}/task`)
    expect(post.body).toMatchObject({
      name: 'Checkout 500s',
      markdown_content: 'hello',
      tags: ['ibrahim'],
      custom_fields: [{ id: 'cf-case', value: 'https://app.test/support/cases/case-1' }],
      priority: 1,
      notify_all: false,
    })
    expect(rec).toMatchObject({
      remoteId: '86abc1',
      key: 'DEV-1',
      url: 'https://app.clickup.com/t/86abc1',
      status: { name: 'to do', category: 'todo' },
      priority: { id: '1', name: 'urgent' },
      assignee: 'dana',
      container: { id: LIST, name: 'Backend' },
    })
    await clickupProvider.create(conn({ priorityP1: '2' }), { listId: LIST }, draft())
    expect(calls.filter((c) => c.method === 'POST').at(-1)!.body.priority).toBe(2)
  })

  it('still creates the task where the Priority ClickApp is off', async () => {
    prioritiesOff = true
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    expect(rec.priority).toBeNull()
    const posts = calls.filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(2)
    expect('priority' in posts[1]!.body).toBe(false)
    expect(tasks.size).toBe(1)
  })

  it('refuses a list with no case-link field, for create and for the idempotency lookup', async () => {
    expect(await code(clickupProvider.create(conn(), { listId: LIST_BARE }, draft()))).toBe('clickup_case_link_missing')
    expect(await code(clickupProvider.findCreatedFor(conn(), { listId: LIST_BARE }, draft().caseRef))).toBe('clickup_case_link_missing')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('finds the task already created for a case through the custom-field filter, closed ones included', async () => {
    expect(await clickupProvider.findCreatedFor(conn(), { listId: LIST }, draft().caseRef)).toBeNull()
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    expect((await clickupProvider.findCreatedFor(conn(), { listId: LIST }, draft().caseRef))!.remoteId).toBe(rec.remoteId)
    const q = calls.at(-1)!.query
    expect(JSON.parse(q.get('custom_fields')!)).toEqual([{ field_id: 'cf-case', operator: '=', value: 'https://app.test/support/cases/case-1' }])
    expect(q.get('include_closed')).toBe('true')
  })

  it('resolves a task id, a custom id through the workspace, and a link; refuses other hosts', async () => {
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    expect(parseTaskRef('86abc1')).toEqual({ id: '86abc1', custom: false })
    expect(parseTaskRef('DEV-1')).toEqual({ id: 'DEV-1', custom: true })
    expect(parseTaskRef('https://app.clickup.com/t/86abc1')).toEqual({ id: '86abc1', custom: false })
    expect(parseTaskRef('https://app.clickup.com/t/77/DEV-1')).toEqual({ id: 'DEV-1', custom: true })
    expect(() => parseTaskRef('https://evil.test/t/86abc1')).toThrow(/not ClickUp/)
    expect((await clickupProvider.resolve(conn(), 'DEV-1')).remoteId).toBe(rec.remoteId)
    expect(calls.at(-1)!.query.get('team_id')).toBe('77')
    expect((await clickupProvider.resolve(conn(), rec.url)).remoteId).toBe(rec.remoteId)
    expect(await code(clickupProvider.get(conn(), 'nope'))).toBe('clickup_task_not_found')
    tasks.get(rec.remoteId)!.archived = true
    expect(await code(clickupProvider.get(conn(), rec.remoteId))).toBe('clickup_task_not_found')
  })

  it('searches the configured lists by name, newest first; a raw filter is passed as query params', async () => {
    await clickupProvider.create(conn(), { listId: LIST }, draft({ title: 'Checkout 500s' }))
    await clickupProvider.create(conn(), { listId: LIST }, draft({ title: 'Login slow' }))
    expect((await clickupProvider.search(conn(), '', { advanced: false })).map((r) => r.title)).toEqual(['Login slow', 'Checkout 500s'])
    expect(calls.at(-1)!.query.getAll('list_ids[]')).toEqual([LIST])
    expect((await clickupProvider.search(conn(), 'checkout', { advanced: false })).map((r) => r.title)).toEqual(['Checkout 500s'])
    expect((await clickupProvider.search(conn(), 'DEV-2', { advanced: false })).map((r) => r.title)).toEqual(['Login slow'])
    await clickupProvider.search(conn(), '{"statuses":["to do"],"page":0}', { advanced: true })
    expect(calls.at(-1)!.query.getAll('statuses[]')).toEqual(['to do'])
    expect(await code(clickupProvider.search(conn(), 'nope', { advanced: true }))).toBe('clickup_filter_invalid')
    expect(await code(clickupProvider.search(conn(), '{"bad key":1}', { advanced: true }))).toBe('clickup_filter_invalid')
  })

  it('targetSettings accepts only a URL field of that list, and merges into the config field', async () => {
    const patch = await clickupProvider.targetSettings!(conn({ caseLinkFields: JSON.stringify({ [LIST]: 'cf-case' }) }), { listId: LIST_BARE, caseLinkFieldId: 'cf-web' })
    expect(JSON.parse(patch.caseLinkFields!)).toEqual({ [LIST]: 'cf-case', [LIST_BARE]: 'cf-web' })
    expect(await code(clickupProvider.targetSettings!(conn(), { listId: LIST, caseLinkFieldId: 'cf-txt' }))).toBe('clickup_field_unknown')
    const cleared = await clickupProvider.targetSettings!(conn({ caseLinkFields: JSON.stringify({ [LIST]: 'cf-web' }) }), { listId: LIST, caseLinkFieldId: '' })
    expect(JSON.parse(cleared.caseLinkFields!)).toEqual({})
  })

  it('waits out a short rate limit once, then gives up', async () => {
    rateLimited = 1
    expect((await clickupProvider.test(conn())).botActorId).toBe('5')
    rateLimited = 2
    expect(await code(clickupProvider.test(conn()))).toBe('clickup_rate_limited')
  })

  it('the connector config is strict', () => {
    const schema = CONNECTOR_REGISTRY.clickup!.config
    expect(schema.safeParse({ teamId: '77', defaultListId: LIST, caseLinkFields: '{}' }).success).toBe(true)
    expect(schema.safeParse({ teamId: 'acme' }).success).toBe(false)
    expect(schema.safeParse({ caseLinkFields: '[1]' }).success).toBe(false)
    expect(schema.safeParse({ siteUrl: 'https://x' }).success).toBe(false)
  })
})

// ─── TRACKER_SYNC step 4 (CLICKUP.md C2) — the two-way half ──────────────────

describe('clickup two-way', () => {
  const { createHmac } = require('node:crypto') as typeof import('node:crypto')

  it('sets a status directly by id or name, and says so when the list no longer has it', async () => {
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    expect(await clickupProvider.setStatus(conn(), rec.remoteId, 'st3')).toEqual({ ok: true })
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { status: 'fixed' } })
    expect((await clickupProvider.get(conn(), rec.remoteId)).status).toMatchObject({ name: 'fixed', category: 'done' })
    expect(await clickupProvider.setStatus(conn(), rec.remoteId, 'In Progress')).toEqual({ ok: true })
    expect(await clickupProvider.setStatus(conn(), rec.remoteId, 'shipped')).toEqual({ ok: false, reason: 'status "shipped" does not exist in list Backend' })
  })

  it('sets a priority from the fixed map, and names the ClickApp when the space has it off', async () => {
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    expect(await clickupProvider.setPriority(conn(), rec.remoteId, 'P3')).toEqual({ ok: true })
    expect(calls.at(-1)!.body).toEqual({ priority: 3 })
    prioritiesOff = true
    expect(await clickupProvider.setPriority(conn(), rec.remoteId, 'P1')).toMatchObject({ ok: false, reason: expect.stringContaining('Priority ClickApp') })
  })

  it('posts a comment as plain text and never notifies all', async () => {
    const rec = await clickupProvider.create(conn(), { listId: LIST }, draft())
    const doc = { blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'Dana on ' }, { type: 'link' as const, text: 'SUP-12', href: 'https://app.test/c' }] }] }
    const { commentId } = await clickupProvider.addComment(conn(), rec.remoteId, doc)
    expect(calls.at(-1)!.body).toEqual({ comment_text: 'Dana on SUP-12 (https://app.test/c)', notify_all: false })
    expect(await clickupProvider.comment(conn(), rec.remoteId, commentId)).toMatchObject({ id: commentId, authorId: '5', authorName: 'ibrahim-bot' })
  })

  it('comment paging stops at `since`, and "older than we looked" is never reported as deleted', async () => {
    for (let i = 0; i < 130; i++) taskComments.push({ id: i, comment_text: `c${i}`, user: { id: 9, username: 'dana' }, date: String(1_760_000_000_000 - i * 1000) })
    const since = new Date(1_760_000_000_000 - 30 * 1000).toISOString()
    const recent = await clickupProvider.commentsSince(conn(), 't1', since)
    expect(recent).toHaveLength(31)
    // two pages were enough — it did not walk all 130
    expect(calls.filter((c) => c.path.endsWith('/comment'))).toHaveLength(2)
    expect((await clickupProvider.comment(conn(), 't1', '60'))!.body).toBe('c60')
    expect(await code(clickupProvider.comment(conn(), 't1', '129'))).toBe('clickup_comment_out_of_reach')
    taskComments.length = 10
    expect(await clickupProvider.comment(conn(), 't1', '99')).toBeNull()
  })

  it('changedSince is one workspace query across the lists', async () => {
    const a = await clickupProvider.create(conn(), { listId: LIST }, draft())
    await clickupProvider.create(conn(), { listId: LIST }, draft({ title: 'unlinked' }))
    calls.length = 0
    const out = await clickupProvider.changedSince(conn(), [{ remoteId: a.remoteId, containerId: LIST }], '2026-10-01T00:00:00.000Z')
    expect(out.map((r) => r.remoteId)).toEqual([a.remoteId])
    const q = calls.find((c) => c.path === '/api/v2/team/77/task')!.query
    expect(q.get('date_updated_gt')).toBe(String(Date.parse('2026-10-01T00:00:00.000Z')))
    expect(q.getAll('list_ids[]')).toEqual([LIST])
  })

  it('register stores the returned secret, and deletes our old webhook first', async () => {
    const first = await clickupProvider.webhook.register!(conn(), 'https://ibrahim.test/hook')
    expect(first).toEqual({ secrets: { webhookSecret: 'cu-secret' }, config: { webhookId: 'wh-new' } })
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    expect(calls.at(-1)!.body).toMatchObject({ endpoint: 'https://ibrahim.test/hook', events: expect.arrayContaining(['taskStatusUpdated', 'taskCommentPosted', 'taskDeleted']) })
    calls.length = 0
    await clickupProvider.webhook.register!(conn({ webhookId: 'wh-old' }), 'https://ibrahim.test/hook')
    expect(calls.map((c) => `${c.method} ${c.path}`).filter((x) => /webhook/.test(x))).toEqual(['DELETE /api/v2/webhook/wh-old', 'POST /api/v2/team/77/webhook'])
  })

  it('verifies X-Signature and parses thin events with the history item as the dedup id', () => {
    const body = { event: 'taskStatusUpdated', task_id: '86abc1', webhook_id: 'wh-1', history_items: [{ id: 'h-1', user: { id: 5 } }] }
    const raw = Buffer.from(JSON.stringify(body))
    const signed = { ...conn(), secrets: { apiToken: 'pk_x', webhookSecret: 'shh' } }
    expect(clickupProvider.webhook.verify(conn(), {}, raw).status).toBe('unverifiable')
    expect(clickupProvider.webhook.verify(signed, { 'x-signature': createHmac('sha256', 'shh').update(raw).digest('hex') }, raw).status).toBe('verified')
    expect(clickupProvider.webhook.verify(signed, { 'x-signature': 'nope' }, raw).status).toBe('failed')
    const parse = (b: object) => clickupProvider.webhook.parse(conn(), {}, Buffer.from(JSON.stringify(b)))
    expect(parse(body)).toEqual([{ kind: 'record.changed', remoteId: '86abc1', actorId: '5', eventId: 'wh-1:h-1' }])
    expect(parse({ ...body, event: 'taskDeleted' })[0]).toMatchObject({ kind: 'record.deleted' })
    expect(parse({ ...body, event: 'taskCommentPosted', history_items: [{ id: 'h-2', user: { id: 9 }, comment: { id: 77 } }] })[0]).toEqual({
      kind: 'comment.changed', remoteId: '86abc1', commentId: '77', actorId: '9', eventId: 'wh-1:h-2',
    })
    expect(parse({ event: 'listCreated' })).toEqual([])
  })
})

// ─── the engine routes, with ClickUp as the provider ─────────────────────────

const { buildApp } = await import('../src/app.js')
const { closeDb } = await import('../src/db/index.js')
const { closeAllPools } = await import('../src/modules/data-sources/pools.js')
const { closeSupportSweepRedis } = await import('../src/modules/support/scheduling.js')
const { closeQueues } = await import('../src/queue/index.js')

describe('tracker engine over clickup', () => {
  let app: FastifyInstance
  const run = Date.now()
  let owner: { cookie: string; workspaceId: string }
  let connectorId: string
  let caseId: string
  const keep = new Map<string, Task>()

  const as = (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
  })

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    const reg = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: `cu${run}@example.com`, password: 'correct-horse-battery', name: 'owner' } })
    expect(reg.statusCode).toBe(201)
    const cookie = reg.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    owner = { cookie, workspaceId: me.json().workspaces[0].id }
    reset()
    const created = await app.inject(
      as({ method: 'POST', url: '/api/v1/data-sources', payload: { slug: `clickup-${run}`, name: 'Acme ClickUp', type: 'clickup', config: { defaultListId: LIST_BARE }, secrets: { apiToken: 'pk_x' } } }),
    )
    expect(created.statusCode, created.body).toBe(201)
    connectorId = created.json().id
    const c = await app.inject(as({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Checkout 500s', type: 'incident', priority: 'P2' } }))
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

  // the per-test reset wipes the stub; carry the created task across these steps
  beforeEach(() => {
    for (const [k, v] of keep) tasks.set(k, v)
    seq = keep.size
  })

  it('lists and tests the connector, and refuses a create into a list with no case-link field', async () => {
    const list = await app.inject(as({ method: 'GET', url: '/api/v1/trackers/connectors' }))
    expect(list.json().items).toEqual([expect.objectContaining({ id: connectorId, provider: 'clickup', label: 'ClickUp', defaultTarget: { listId: LIST_BARE } })])
    const test = await app.inject(as({ method: 'POST', url: `/api/v1/data-sources/${connectorId}/test` }))
    expect(test.json()).toMatchObject({ ok: true, message: 'ClickUp workspace "Acme" as ibrahim-bot' })
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('clickup_case_link_missing')
    const prep = await app.inject(as({ method: 'POST', url: `/api/v1/trackers/${connectorId}/targets/prepare`, payload: { listId: LIST_BARE } }))
    expect(prep.json().error.code).toBe('prepare_unsupported')
  })

  it('saves the case-link field choice through the settings route', async () => {
    const res = await app.inject(as({ method: 'PUT', url: `/api/v1/trackers/${connectorId}/targets/settings`, payload: { listId: LIST_BARE, caseLinkFieldId: 'cf-web' } }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ ready: true, stored: true, caseLinkField: { name: 'Website' } })
    const src = await app.inject(as({ method: 'GET', url: `/api/v1/data-sources/${connectorId}` }))
    expect(JSON.parse(src.json().config.caseLinkFields)).toEqual({ [LIST_BARE]: 'cf-web' })
  })

  it('creates a task, reuses it on a second create, and links by custom id without duplicating', async () => {
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode, res.body).toBe(201)
    const { link } = res.json()
    expect(link).toMatchObject({ provider: 'clickup', key: 'DEV-1', origin: 'created', status: 'to do', statusCategory: 'todo', priority: 'high' })
    expect(link.container).toEqual({ id: LIST_BARE, name: 'Loose' })
    const task = tasks.get(link.remoteId)!
    keep.set(task.id, task)
    expect(task.fields['cf-web']).toContain(`/support/cases/${caseId}`)
    expect(task.body.markdown_content).toContain(`/support/cases/${caseId}`)

    const again = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(again.json()).toMatchObject({ reused: true, link: { id: link.id } })
    expect(tasks.size).toBe(1)
    const linked = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/link`, payload: { connectorId, ref: 'DEV-1' } }))
    expect(linked.json()).toMatchObject({ existed: true, link: { id: link.id, origin: 'created' } })
  })

  it('a refresh follows a status change, and a deleted task keeps its snapshot', async () => {
    const [task] = [...keep.values()]
    task!.status = { status: 'fixed', type: 'done' }
    const links = (await app.inject(as({ method: 'GET', url: `/api/v1/support/cases/${caseId}/trackers` }))).json().items
    const url = `/api/v1/support/cases/${caseId}/trackers/${links[0].id}/refresh`
    expect((await app.inject(as({ method: 'POST', url }))).json()).toMatchObject({ status: 'fixed', statusCategory: 'done', missing: false })
    keep.clear()
    tasks.clear()
    expect((await app.inject(as({ method: 'POST', url }))).json()).toMatchObject({ key: 'DEV-1', status: 'fixed', missing: true })
  })
})
