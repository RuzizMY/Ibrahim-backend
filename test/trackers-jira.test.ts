import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * TRACKER_SYNC.md step 1 — the Jira provider over both dialects, against an
 * in-memory Jira behind a mocked `guardedFetch` (the egress guard is the only door
 * a provider has, so mocking it is mocking the network).
 *
 * The claims under test are the ones a real site would punish: Cloud and Data
 * Center differ in version, auth, body format and search route; a create only
 * sends fields that are on the screen; a required field we cannot fill is refused
 * before Jira refuses it; and a link names an issue by its stable id.
 */

type Call = { method: string; url: URL; headers: Record<string, string>; body: any }
const calls: Call[] = []
let handler: (c: Call) => { status: number; body?: unknown } = () => ({ status: 404 })

vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: async (_ws: string, url: URL, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const call: Call = { method: init.method ?? 'GET', url, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const r = handler(call)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
  },
}))

const { jiraProvider, parseIssueRef, requiredFieldSpecs, coerceFieldValue, jqlString, caseLabel } = await import(
  '../src/modules/trackers/jira/provider.js'
)
const { toAdf, toWiki, adfToText } = await import('../src/modules/trackers/jira/render.js')
const { createHmac } = await import('node:crypto')
const { inlineWithCommits } = await import('../src/modules/trackers/record-builder.js')
const { CONNECTOR_REGISTRY } = await import('../src/modules/data-sources/registry.js')
const { TrackerError } = await import('../src/modules/trackers/provider.js')

const CLOUD = {
  workspaceId: 'ws',
  config: { deployment: 'cloud', siteUrl: 'https://acme.atlassian.net', email: 'bot@acme.io', priorityP1: '1' },
  secrets: { apiToken: 'tok' },
}
const DC = {
  workspaceId: 'ws',
  config: { deployment: 'datacenter', siteUrl: 'https://jira.internal', priorityP1: '1' },
  secrets: { personalAccessToken: 'pat' },
}

const issue = (id: string, key: string, extra: Record<string, unknown> = {}) => ({
  id,
  key,
  fields: {
    summary: 'Checkout 500s',
    status: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    priority: { id: '1', name: 'Highest' },
    assignee: { displayName: 'Dana' },
    project: { id: '100', key: 'OPS', name: 'Operations' },
    updated: '2026-10-01T10:00:00.000+0000',
    ...extra,
  },
})

const CASE_REF = { caseId: '11111111-2222-3333-4444-555555555555', caseNumber: 42, caseUrl: 'https://ibrahim.test/support/cases/x' }
const draft = (fields: Record<string, unknown> = {}) => ({
  title: 'Checkout 500s',
  body: { blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'hello [world]' }] }] },
  priority: 'P1' as const,
  caseRef: CASE_REF,
  fields,
})

beforeEach(() => {
  calls.length = 0
  handler = () => ({ status: 404 })
})

describe('connector config', () => {
  const spec = CONNECTOR_REGISTRY.jira!

  it('is a tracker with a real ping, and keeps tokens out of config', () => {
    expect(spec.category).toBe('tracker')
    expect(spec.hasDriver).toBe(true)
    expect(spec.secretKeys).toEqual(['apiToken', 'personalAccessToken', 'webhookToken', 'webhookSecret'])
    expect(() => spec.config.parse({ ...CLOUD.config, apiToken: 'x' })).toThrow()
  })

  it('requires https and an email on Cloud, neither on Data Center', () => {
    expect(() => spec.config.parse({ deployment: 'cloud', siteUrl: 'http://acme.atlassian.net', email: 'a@b.c' })).toThrow(/https/)
    expect(() => spec.config.parse({ deployment: 'cloud', siteUrl: 'https://acme.atlassian.net' })).toThrow(/email/)
    const dc = spec.config.parse({ deployment: 'datacenter', siteUrl: 'http://jira.internal:8080/' })
    expect(dc.siteUrl).toBe('http://jira.internal:8080')
  })
})

describe('dialects', () => {
  it('Cloud: REST v3, basic auth, ADF body, /search/jql', async () => {
    handler = (c) => {
      if (c.url.pathname.endsWith('/search/jql')) return { status: 200, body: { issues: [issue('10001', 'OPS-1')] } }
      return { status: 404 }
    }
    const found = await jiraProvider.search(CLOUD, 'checkout', { advanced: false })
    expect(found[0]).toMatchObject({ remoteId: '10001', key: 'OPS-1', url: 'https://acme.atlassian.net/browse/OPS-1' })
    expect(found[0]!.status).toEqual({ id: '3', name: 'In Progress', category: 'in_progress' })
    const call = calls[0]!
    expect(call.url.pathname).toBe('/rest/api/3/search/jql')
    expect(call.headers.authorization).toBe(`Basic ${Buffer.from('bot@acme.io:tok').toString('base64')}`)
    expect(call.body.jql).toBe('text ~ "checkout" ORDER BY updated DESC')
  })

  it('Data Center: REST v2, bearer PAT, /search', async () => {
    handler = (c) => (c.url.pathname === '/rest/api/2/search' ? { status: 200, body: { issues: [] } } : { status: 404 })
    await jiraProvider.search(DC, '', { advanced: false })
    expect(calls[0]!.headers.authorization).toBe('Bearer pat')
    // an empty query is bounded: Cloud refuses an unbounded JQL, and recent is the useful default
    expect(calls[0]!.body.jql).toBe('updated >= -30d ORDER BY updated DESC')
  })

  it('names a deployment mismatch instead of failing obscurely', async () => {
    handler = (c) =>
      c.url.pathname.endsWith('/serverInfo') ? { status: 200, body: { deploymentType: 'DataCenter', version: '9.12.0' } } : { status: 404 }
    await expect(jiraProvider.test(CLOUD)).rejects.toThrow(/Data ?Center 9\.12\.0.*switch the connector to Data Center/)
  })

  it('test reports who answered and how many projects are visible', async () => {
    handler = (c) => {
      const p = c.url.pathname
      if (p.endsWith('/serverInfo')) return { status: 200, body: { deploymentType: 'Cloud' } }
      if (p.endsWith('/myself')) return { status: 200, body: { accountId: 'acc-1', displayName: 'Ibrahim Bot' } }
      if (p.endsWith('/project/search')) return { status: 200, body: { total: 7, values: [{}] } }
      return { status: 404 }
    }
    await expect(jiraProvider.test(CLOUD)).resolves.toEqual({ botActorId: 'acc-1', summary: 'Jira Cloud as Ibrahim Bot · 7 projects visible' })
  })

  it('turns 401 into a sentence, not a status code', async () => {
    handler = () => ({ status: 401 })
    await expect(jiraProvider.get(CLOUD, '1')).rejects.toThrow('Jira rejected the credentials')
  })
})

describe('create', () => {
  const meta = (fields: unknown[]) => (c: Call) => {
    const p = c.url.pathname
    if (p.includes('/issue/createmeta/')) return { status: 200, body: { fields } }
    if (c.method === 'POST' && p.endsWith('/issue')) return { status: 201, body: { id: '10050', key: 'OPS-50' } }
    if (c.method === 'PUT' && p.includes('/properties/ibrahim')) return { status: 204 }
    if (p.endsWith('/issue/10050')) return { status: 200, body: issue('10050', 'OPS-50') }
    return { status: 404 }
  }

  it('sends only what the create screen offers, with the idempotency label', async () => {
    handler = meta([
      { fieldId: 'summary', name: 'Summary', required: true },
      { fieldId: 'description', name: 'Description', required: false },
      { fieldId: 'labels', name: 'Labels', required: false },
      // no priority on this screen — sending it would make Jira refuse the create
    ])
    const rec = await jiraProvider.create(CLOUD, { projectKey: 'OPS', issueTypeId: '10001' }, draft())
    expect(rec).toMatchObject({ remoteId: '10050', key: 'OPS-50' })
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.body.fields).toMatchObject({
      project: { key: 'OPS' },
      issuetype: { id: '10001' },
      summary: 'Checkout 500s',
      labels: ['ibrahim', caseLabel(CASE_REF.caseId)],
    })
    expect(post.body.fields.priority).toBeUndefined()
    expect(post.body.fields.description).toMatchObject({ type: 'doc', version: 1 })
  })

  it('maps priority when the screen has it, and writes wiki markup on Data Center', async () => {
    handler = meta([
      { fieldId: 'description', name: 'Description', required: false },
      { fieldId: 'priority', name: 'Priority', required: false },
    ])
    await jiraProvider.create(DC, { projectKey: 'OPS', issueTypeId: '10001' }, draft())
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url.pathname).toBe('/rest/api/2/issue')
    expect(post.body.fields.priority).toEqual({ id: '1' })
    expect(post.body.fields.description).toBe('hello \\[world\\]')
  })

  it('refuses a missing required field before Jira does', async () => {
    handler = meta([{ fieldId: 'customfield_1', name: 'Team', required: true, schema: { type: 'option' }, allowedValues: [{ id: '7', value: 'Payments' }] }])
    await expect(jiraProvider.create(CLOUD, { projectKey: 'OPS', issueTypeId: '10001' }, draft())).rejects.toThrow(/"Team": pick one/)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    await jiraProvider.create(CLOUD, { projectKey: 'OPS', issueTypeId: '10001' }, draft({ customfield_1: '7' }))
    expect(calls.find((c) => c.method === 'POST')!.body.fields.customfield_1).toEqual({ id: '7' })
  })

  it('finds an issue a timed-out attempt already created, by label', async () => {
    handler = (c) => (c.url.pathname.endsWith('/search/jql') ? { status: 200, body: { issues: [issue('10050', 'OPS-50')] } } : { status: 404 })
    const found = await jiraProvider.findCreatedFor(CLOUD, { projectKey: 'OPS', issueTypeId: '1' }, CASE_REF)
    expect(found?.remoteId).toBe('10050')
    expect(calls[0]!.body.jql).toBe(`project = "OPS" AND labels = "${caseLabel(CASE_REF.caseId)}" ORDER BY created ASC`)
  })
})

describe('references', () => {
  const site = 'https://acme.atlassian.net'
  it('accepts a key, an id, or a browse link on this site', () => {
    expect(parseIssueRef(site, ' ops-12 ')).toBe('OPS-12')
    expect(parseIssueRef(site, '10050')).toBe('10050')
    expect(parseIssueRef(site, `${site}/browse/OPS-12`)).toBe('OPS-12')
    expect(parseIssueRef(site, `${site}/jira/software/projects/OPS/boards/1?selectedIssue=OPS-9`)).toBe('OPS-9')
  })
  it('refuses another site and things that are not issues', () => {
    expect(() => parseIssueRef(site, 'https://other.atlassian.net/browse/OPS-1')).toThrow(/other\.atlassian\.net/)
    expect(() => parseIssueRef(site, 'checkout is broken')).toThrow(TrackerError)
  })
  it('a missing issue is a 404 that says so', async () => {
    handler = () => ({ status: 404 })
    await expect(jiraProvider.resolve(CLOUD, 'OPS-404')).rejects.toMatchObject({ code: 'jira_issue_not_found', statusCode: 404 })
  })
  it('escapes JQL string literals', () => {
    expect(jqlString('say "hi" \\ bye')).toBe('"say \\"hi\\" \\\\ bye"')
  })
})

describe('required fields', () => {
  it('skips what the engine fills and anything with a default', () => {
    const specs = requiredFieldSpecs([
      { fieldId: 'summary', name: 'Summary', required: true },
      { fieldId: 'reporter', name: 'Reporter', required: true },
      { fieldId: 'customfield_2', name: 'Env', required: true, hasDefaultValue: true },
      { fieldId: 'customfield_3', name: 'Notes', required: true, schema: { type: 'string', custom: 'x:textarea' } },
      { fieldId: 'customfield_4', name: 'Approver', required: true, schema: { type: 'user' } },
    ])
    expect(specs.map((s) => [s.id, s.kind])).toEqual([
      ['customfield_3', 'textarea'],
      ['customfield_4', 'unsupported'],
    ])
  })
  it('a Cloud textarea is ADF; an unsupported field says what to do', () => {
    const notes = { id: 'c3', name: 'Notes', kind: 'textarea' as const }
    expect(coerceFieldValue(notes, 'x', true)).toMatchObject({ type: 'doc' })
    expect(coerceFieldValue(notes, 'x', false)).toBe('x')
    expect(() => coerceFieldValue({ id: 'c4', name: 'Approver', kind: 'unsupported' }, 'u', true)).toThrow(/default value in Jira/)
  })
})

describe('rendering', () => {
  const doc = {
    blocks: [
      { type: 'heading' as const, level: 3 as const, content: [{ type: 'text' as const, text: 'Linked' }] },
      {
        type: 'bullets' as const,
        items: [[{ type: 'text' as const, text: 'deploy: ', bold: true }, { type: 'link' as const, text: 'v1 [rc]', href: 'https://x.test/a|b' }]],
      },
      { type: 'paragraph' as const, content: [{ type: 'text' as const, text: '' }] },
      { type: 'code' as const, text: 'end {noformat} here' },
    ],
  }
  it('ADF drops empty text nodes and keeps marks', () => {
    const adf = toAdf(doc) as { content: any[] }
    expect(adf.content.map((n) => n.type)).toEqual(['heading', 'bulletList', 'codeBlock'])
    const item = adf.content[1].content[0].content[0].content
    expect(item[0]).toEqual({ type: 'text', text: 'deploy: ', marks: [{ type: 'strong' }] })
    expect(item[1].marks).toEqual([{ type: 'link', attrs: { href: 'https://x.test/a|b' } }])
  })
  it('wiki markup escapes formatting characters and cannot be ended early', () => {
    const wiki = toWiki(doc)
    expect(wiki).toContain('h3. Linked')
    expect(wiki).toContain('* *deploy: *[v1 \\[rc\\]|https://x.test/a%7Cb]')
    expect(wiki).toContain('end { noformat} here')
  })
})

describe('commit tokens in a record body', () => {
  const projectId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  it('render as a link when the case knows the commit, a short sha otherwise', () => {
    const known = new Map([[`${projectId}:abcdef1234`, { shortSha: 'abcdef1', url: 'https://github.com/o/r/commit/abcdef1234' }]])
    const out = inlineWithCommits(`fixed in [[commit:${projectId}:abcdef1234]] and [[commit:${projectId}:9999999999]].`, known)
    expect(out).toEqual([
      { type: 'text', text: 'fixed in ' },
      { type: 'link', text: 'abcdef1', href: 'https://github.com/o/r/commit/abcdef1234' },
      { type: 'text', text: ' and ' },
      { type: 'text', text: '9999999', code: true },
      { type: 'text', text: '.' },
    ])
  })
})

// ─── TRACKER_SYNC step 4 (JIRA.md J2) — the two-way half ─────────────────────

describe('two-way', () => {
  const transitions = [
    { id: '11', name: 'Start', to: { id: '3', name: 'In Progress' } },
    { id: '21', name: 'Finish', to: { id: '5', name: 'Done' } },
  ]

  it('reaches a status through the one transition that leads there, by id or by name', async () => {
    handler = (c) => {
      if (c.url.pathname.endsWith('/transitions') && c.method === 'GET') return { status: 200, body: { transitions } }
      if (c.url.pathname.endsWith('/transitions')) return { status: 204 }
      if (c.url.pathname.endsWith('/issue/10001')) return { status: 200, body: issue('10001', 'OPS-1', { status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } } }) }
      return { status: 404 }
    }
    expect(await jiraProvider.setStatus(CLOUD, '10001', '5')).toEqual({ ok: true })
    expect(calls.at(-1)!.body).toEqual({ transition: { id: '21' } })
    expect(await jiraProvider.setStatus(CLOUD, '10001', 'in progress')).toEqual({ ok: true })
    expect(calls.at(-1)!.body).toEqual({ transition: { id: '11' } })
  })

  it('does nothing when already there, and says why when the workflow offers no hop — never a multi-hop guess', async () => {
    handler = (c) => {
      if (c.url.pathname.endsWith('/transitions')) return { status: 200, body: { transitions: [transitions[0]] } }
      if (c.url.pathname.endsWith('/issue/10001')) return { status: 200, body: issue('10001', 'OPS-1') }
      return { status: 404 }
    }
    expect(await jiraProvider.setStatus(CLOUD, '10001', '3')).toEqual({ ok: true })
    expect(calls.some((c) => c.url.pathname.endsWith('/transitions'))).toBe(false)
    const res = await jiraProvider.setStatus(CLOUD, '10001', 'Done')
    expect(res).toMatchObject({ ok: false })
    expect((res as { reason: string }).reason).toMatch(/no transition to "Done" from "In Progress" \(available: In Progress\)/)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('sends a priority only when one is mapped', async () => {
    handler = () => ({ status: 204 })
    expect(await jiraProvider.setPriority(CLOUD, '10001', 'P2')).toEqual({ ok: true, skipped: true })
    expect(calls).toHaveLength(0)
    expect(await jiraProvider.setPriority(CLOUD, '10001', 'P1')).toEqual({ ok: true })
    expect(calls[0]).toMatchObject({ method: 'PUT', body: { fields: { priority: { id: '1' } } } })
  })

  it('comments: ADF out and text back on Cloud, wiki both ways on Data Center', async () => {
    const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'fix is ' }, { type: 'text', text: 'merged', marks: [{ type: 'strong' }] }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] }] }] }
    expect(adfToText(adf)).toBe('fix is merged\n\n- one')
    handler = (c) => {
      if (c.method === 'POST') return { status: 201, body: { id: '900' } }
      if (c.url.pathname.endsWith('/comment/900')) return { status: 200, body: { id: '900', author: { accountId: 'acc-1', displayName: 'Dana' }, body: adf, created: '2026-10-04T10:00:00.000+0000', updated: '2026-10-04T10:05:00.000+0000' } }
      if (c.url.pathname.endsWith('/comment/901')) return { status: 404 }
      return { status: 200, body: { comments: [{ id: '1', author: { name: 'dana' }, body: 'old', updated: '2026-10-01T00:00:00.000+0000' }, { id: '2', author: { name: 'dana' }, body: 'h1. new', updated: '2026-10-04T12:00:00.000+0000' }] } }
    }
    const doc = { blocks: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'hello' }] }] }
    expect(await jiraProvider.addComment(CLOUD, '10001', doc)).toEqual({ commentId: '900' })
    expect(calls[0]!.body.body.type).toBe('doc')
    await jiraProvider.addComment(DC, '10001', doc)
    expect(calls[1]!.body).toEqual({ body: 'hello' })
    expect(await jiraProvider.comment(CLOUD, '10001', '900')).toMatchObject({ id: '900', authorId: 'acc-1', authorName: 'Dana', body: 'fix is merged\n\n- one' })
    expect(await jiraProvider.comment(CLOUD, '10001', '901')).toBeNull()
    expect((await jiraProvider.commentsSince(DC, '10001', '2026-10-03T00:00:00.000Z')).map((c) => c.body)).toEqual(['h1. new'])
  })

  it('changedSince asks with a relative window, never an absolute date in an unknown timezone', async () => {
    handler = () => ({ status: 200, body: { issues: [issue('10001', 'OPS-1')] } })
    const since = new Date(Date.now() - 10 * 60_000).toISOString()
    const out = await jiraProvider.changedSince(CLOUD, [{ remoteId: '10001', containerId: 'OPS' }, { remoteId: 'x; DROP', containerId: '' }], since)
    expect(out.map((r) => r.remoteId)).toEqual(['10001'])
    expect(calls[0]!.body.jql).toMatch(/^id in \(10001\) AND updated >= -1[12]m$/)
  })

  it('lists the statuses of the target issue type with their category', async () => {
    handler = () => ({ status: 200, body: [{ id: '10001', statuses: [{ id: '1', name: 'To Do', statusCategory: { key: 'new' } }, { id: '5', name: 'Done', statusCategory: { key: 'done' } }] }, { id: '10002', statuses: [{ id: '9', name: 'Other', statusCategory: { key: 'indeterminate' } }] }] })
    expect(await jiraProvider.statuses(CLOUD, { projectKey: 'OPS', issueTypeId: '10001' })).toEqual([
      { id: '1', name: 'To Do', category: 'todo' },
      { id: '5', name: 'Done', category: 'done' },
    ])
  })

  it('webhook: X-Hub-Signature over the raw bytes; no secret is unverifiable, not valid', () => {
    const raw = Buffer.from(JSON.stringify({ webhookEvent: 'jira:issue_updated', issue: { id: 10001 }, user: { accountId: 'acc-1' } }))
    const signed = { ...CLOUD, secrets: { ...CLOUD.secrets, webhookSecret: 'shh' } }
    const sig = `sha256=${createHmac('sha256', 'shh').update(raw).digest('hex')}`
    expect(jiraProvider.webhook.verify(CLOUD, {}, raw).status).toBe('unverifiable')
    expect(jiraProvider.webhook.verify(signed, {}, raw).status).toBe('failed')
    expect(jiraProvider.webhook.verify(signed, { 'x-hub-signature': 'sha256=00' }, raw).status).toBe('failed')
    expect(jiraProvider.webhook.verify(signed, { 'x-hub-signature': sig }, raw).status).toBe('verified')
    expect(jiraProvider.webhook.verify(signed, { 'x-hub-signature': sig }, Buffer.concat([raw, Buffer.from(' ')])).status).toBe('failed')
  })

  it('webhook: thin events — ids, actor and a dedup id, nothing else', () => {
    const parse = (body: object, headers = {}) => jiraProvider.webhook.parse(CLOUD, headers, Buffer.from(JSON.stringify(body)))
    expect(parse({ webhookEvent: 'jira:issue_updated', issue: { id: 10001, fields: { status: { name: 'Done' } } }, user: { accountId: 'acc-1' } }, { 'x-atlassian-webhook-identifier': 'w-1' })).toEqual([
      { kind: 'record.changed', remoteId: '10001', actorId: 'acc-1', eventId: 'w-1' },
    ])
    expect(parse({ webhookEvent: 'jira:issue_deleted', issue: { id: '10001' }, user: { name: 'dana' } })[0]).toMatchObject({ kind: 'record.deleted', actorId: 'dana' })
    expect(parse({ webhookEvent: 'comment_created', issue: { id: '10001' }, comment: { id: 77, author: { accountId: 'acc-2' } } })[0]).toMatchObject({ kind: 'comment.changed', commentId: '77', actorId: 'acc-2' })
    expect(parse({ webhookEvent: 'sprint_started' })).toEqual([])
    expect(parse({ webhookEvent: 'jira:issue_created', issue: { id: '1' } })).toEqual([])
  })
})
