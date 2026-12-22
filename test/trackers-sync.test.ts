import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * TRACKER_SYNC.md step 4 — the sync RULES, proved once against a fake provider
 * that implements the contract in memory, so no rule is re-proved per tracker.
 * The fake stands in for the `jira` provider; everything around it — routes,
 * Postgres, Redis, the queue payloads — is real.
 */

interface FakeRecord {
  id: string
  key: string
  title: string
  status: { id: string; name: string; category: 'todo' | 'in_progress' | 'done' }
  updatedAt: string
}
interface FakeComment {
  id: string
  authorId: string
  authorName: string
  body: string
  updatedAt: string
}

const BOT = 'bot-1'
const STATUSES = {
  todo: { id: '1', name: 'To Do', category: 'todo' as const },
  prog: { id: '3', name: 'In Progress', category: 'in_progress' as const },
  done: { id: '5', name: 'Done', category: 'done' as const },
}
const records = new Map<string, FakeRecord>()
const comments = new Map<string, FakeComment[]>()
const pushes: string[] = []
let seq = 100
let blockTransition = false
let whoamiCalls = 0

const rec = (r: FakeRecord) => ({
  remoteId: r.id,
  key: r.key,
  title: r.title,
  url: `https://fake.test/browse/${r.key}`,
  status: r.status,
  priority: null,
  assignee: null,
  container: { id: 'OPS', name: 'Operations' },
  updatedAt: r.updatedAt,
})
const mustGet = async (id: string) => {
  const { TrackerError } = await import('../src/modules/trackers/provider.js')
  const r = records.get(id)
  if (!r) throw new TrackerError('fake_not_found', `no record ${id}`, 404)
  return r
}

vi.mock('../src/modules/trackers/jira/provider.js', async () => {
  const { z } = await import('zod')
  const { verifyHmacSha256, parseJson } = await import('../src/modules/trackers/hmac.js')
  const { headerOf } = await import('../src/modules/trackers/provider.js')
  const { docToPlainText } = await import('../src/modules/trackers/neutral-doc.js')
  const fake = {
    kind: 'jira',
    label: 'Fake',
    targetSchema: z.object({ projectKey: z.string() }),
    test: async () => ({ botActorId: BOT, summary: 'fake' }),
    listTargets: async () => [],
    describeTarget: async () => ({}),
    defaultTarget: () => ({ projectKey: 'OPS' }),
    create: async (_c: unknown, _t: unknown, draft: { title: string }) => {
      const id = String(++seq)
      records.set(id, { id, key: `OPS-${id}`, title: draft.title, status: STATUSES.todo, updatedAt: new Date().toISOString() })
      return rec(records.get(id)!)
    },
    findCreatedFor: async () => null,
    resolve: async (_c: unknown, ref: string) => rec(await mustGet(ref)),
    search: async (_c: unknown, q: string) => [...records.values()].filter((r) => r.title.toLowerCase().includes(q.toLowerCase())).map(rec),
    get: async (_c: unknown, id: string) => rec(await mustGet(id)),
    whoami: async () => {
      whoamiCalls++
      return BOT
    },
    commentsTouchRecord: true,
    changedSince: async (_c: unknown, wanted: Array<{ remoteId: string }>, since: string) =>
      wanted.map((w) => records.get(w.remoteId)).filter((r): r is FakeRecord => !!r && r.updatedAt >= since).map(rec),
    setStatus: async (_c: unknown, id: string, ref: string) => {
      const r = await mustGet(id)
      const next = Object.values(STATUSES).find((s) => s.id === ref || s.name === ref)
      if (!next) return { ok: false, reason: `status "${ref}" does not exist` }
      if (blockTransition) return { ok: false, reason: 'the workflow has no transition there' }
      r.status = next
      pushes.push(`status:${id}:${next.name}`)
      return { ok: true }
    },
    setPriority: async (_c: unknown, id: string, p: string) => {
      pushes.push(`priority:${id}:${p}`)
      return { ok: true }
    },
    addComment: async (_c: unknown, id: string, doc: Parameters<typeof docToPlainText>[0]) => {
      const cid = `c${++seq}`
      comments.set(id, [...(comments.get(id) ?? []), { id: cid, authorId: BOT, authorName: 'Bot', body: docToPlainText(doc), updatedAt: new Date().toISOString() }])
      pushes.push(`comment:${id}:${cid}`)
      return { commentId: cid }
    },
    commentsSince: async (_c: unknown, id: string, since: string) =>
      (comments.get(id) ?? []).filter((c) => c.updatedAt >= since).map((c) => ({ ...c, createdAt: c.updatedAt })),
    comment: async (_c: unknown, id: string, cid: string) => {
      const c = (comments.get(id) ?? []).find((x) => x.id === cid)
      return c ? { ...c, createdAt: c.updatedAt } : null
    },
    statuses: async () => Object.values(STATUSES),
    webhook: {
      verify: (c: { secrets: Record<string, string> }, headers: Record<string, string>, raw: Buffer) =>
        verifyHmacSha256(raw, c.secrets.webhookSecret, headerOf(headers, 'x-fake-signature'), { header: 'X-Fake-Signature' }),
      parse: (_c: unknown, _h: unknown, raw: Buffer) => {
        const b = parseJson(raw)
        return b.remoteId ? [{ kind: b.kind ?? 'record.changed', remoteId: b.remoteId, commentId: b.commentId, actorId: b.actorId ?? null, eventId: b.eventId }] : []
      },
    },
  }
  return { jiraProvider: fake }
})

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { supportCaseMessages } = await import('../src/db/schema/support.js')
const { closeAllPools } = await import('../src/modules/data-sources/pools.js')
const { closeSupportSweepRedis } = await import('../src/modules/support/scheduling.js')
const { closeQueues, getQueue } = await import('../src/queue/index.js')
const { handleEvents, processPush, reconcileConnector, processTrackerJob } = await import('../src/modules/trackers/sync.js')
const { processIncident, validateIncidentTrackers, enqueueIncidentTrackers } = await import('../src/modules/trackers/incident.js')
const { runTrackerOp } = await import('../src/modules/trackers/workflow-actions.js')
const { conditionSchema } = await import('../src/modules/alerts/schemas.js')
const { actionSchema } = await import('../src/modules/workflows/schemas.js')
const { validateActionRef } = await import('../src/modules/workflows/create.js')
const { findDependents } = await import('../src/modules/data-sources/dependents.js')
const { toolByName } = await import('../src/modules/assistant/tools.js')
const { actionToolByName } = await import('../src/modules/assistant/actions.js')
const { inboundCaseStatus, parseSync, DEFAULT_SYNC } = await import('../src/modules/trackers/mapping.js')
const { eq } = await import('drizzle-orm')

let app: FastifyInstance
const run = Date.now()
let owner: { cookie: string; workspaceId: string }
let connectorId: string
let ev = 0
const eid = () => `e${run}-${++ev}`

const as = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) } })
const api = async (method: string, url: string, payload?: unknown) => {
  const res = await app.inject(as({ method: method as 'GET', url: `/api/v1${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) }))
  return { status: res.statusCode, body: res.body ? res.json() : null }
}
const newCase = async (over: Record<string, unknown> = {}) => (await api('POST', '/support/cases', { title: 'Checkout 500s', type: 'incident', priority: 'P2', ...over })).body
const caseOf = async (id: string) => (await api('GET', `/support/cases/${id}`)).body
const timeline = async (id: string) => (await api('GET', `/support/cases/${id}/timeline`)).body.items as Array<{ type: string; message: string }>
const messages = async (id: string) => (await api('GET', `/support/cases/${id}/messages`)).body.items as Array<Record<string, any>>
const linksOf = async (id: string) => (await api('GET', `/support/cases/${id}/trackers`)).body.items as Array<Record<string, any>>
const createLink = async (caseId: string) => (await api('POST', `/support/cases/${caseId}/trackers`, { connectorId })).body.link
const setSync = (settings: Record<string, unknown>) => api('PUT', `/trackers/${connectorId}/sync`, settings)
const inbound = (events: Array<Record<string, unknown>>) => handleEvents(app.redis, owner.workspaceId, connectorId, events as never)
const push = (caseId: string, change: Record<string, unknown>) => processPush({ workspaceId: owner.workspaceId, caseId, change: change as never })
const touch = (id: string, status: FakeRecord['status']) => Object.assign(records.get(id)!, { status, updatedAt: new Date().toISOString() })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email: `sync${run}@example.com`, password: 'correct-horse-battery', name: 'owner' } })
  expect(reg.statusCode).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
  const conn = await api('POST', '/data-sources', {
    slug: `fake-${run}`,
    name: 'Fake tracker',
    type: 'jira',
    config: { deployment: 'cloud', siteUrl: 'https://fake.atlassian.net', email: 'bot@fake.io' },
    secrets: { apiToken: 'tok' },
  })
  expect(conn.status, JSON.stringify(conn.body)).toBe(201)
  connectorId = conn.body.id
})

afterAll(async () => {
  await getQueue('tracker-sync').obliterate({ force: true }).catch(() => undefined)
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

beforeEach(async () => {
  blockTransition = false
  pushes.length = 0
  await setSync({})
})

describe('mapping', () => {
  const st = (id: string, name: string, category: 'todo' | 'in_progress' | 'done') => ({ id, name, category })
  it('defaults map nothing, and a broken field reads as the defaults', () => {
    expect(parseSync(undefined)).toEqual(DEFAULT_SYNC)
    expect(parseSync('{nope')).toEqual(DEFAULT_SYNC)
    expect(parseSync(JSON.stringify({ onDone: 'explode' }))).toEqual(DEFAULT_SYNC)
    expect(inboundCaseStatus(DEFAULT_SYNC, { status: 'new', type: 'incident' }, st('5', 'Done', 'done'))).toBeNull()
  })
  it('onDone × onDoneFor', () => {
    const s = (over: object) => ({ ...DEFAULT_SYNC, ...over })
    const done = st('5', 'Done', 'done')
    expect(inboundCaseStatus(s({ onDone: 'resolve' }), { status: 'investigating', type: 'incident' }, done)).toBe('resolved')
    expect(inboundCaseStatus(s({ onDone: 'resolve' }), { status: 'investigating', type: 'ticket' }, done)).toBeNull()
    expect(inboundCaseStatus(s({ onDone: 'resolve', onDoneFor: 'all' }), { status: 'investigating', type: 'ticket' }, done)).toBe('resolved')
    expect(inboundCaseStatus(s({ onDone: 'waiting_customer', onDoneFor: 'all' }), { status: 'new', type: 'bug' }, done)).toBe('waiting_customer')
    expect(inboundCaseStatus(s({ onDone: 'resolve' }), { status: 'new', type: 'incident' }, st('3', 'In Progress', 'in_progress'))).toBeNull()
  })
  it('an explicit mapping wins, by id or by name; a finished case is never moved', () => {
    const s = { ...DEFAULT_SYNC, statusIn: { '3': 'investigating', done: 'waiting_customer' } as never, onDone: 'resolve' as const }
    expect(inboundCaseStatus(s, { status: 'new', type: 'incident' }, st('3', 'In Progress', 'in_progress'))).toBe('investigating')
    expect(inboundCaseStatus(s, { status: 'new', type: 'incident' }, st('5', 'Done', 'done'))).toBe('waiting_customer')
    expect(inboundCaseStatus(s, { status: 'investigating', type: 'incident' }, st('3', 'In Progress', 'in_progress'))).toBeNull()
    for (const status of ['resolved', 'closed', 'cancelled']) {
      expect(inboundCaseStatus(s, { status, type: 'incident' }, st('3', 'In Progress', 'in_progress'))).toBeNull()
    }
  })
})

describe('outbound', () => {
  it('a case change on a linked case is enqueued as a push; an unlinked case enqueues nothing', async () => {
    const q = getQueue('tracker-sync')
    await q.obliterate({ force: true })
    const bare = await newCase()
    await api('PATCH', `/support/cases/${bare.id}`, { status: 'investigating' })
    expect(await q.getJobCountByTypes('prioritized', 'waiting')).toBe(0)

    const c = await newCase()
    await createLink(c.id)
    await api('PATCH', `/support/cases/${c.id}`, { status: 'investigating', priority: 'P1' })
    await api('POST', `/support/cases/${c.id}/messages`, { direction: 'internal', body: 'found it' })
    const jobs = await q.getJobs(['prioritized', 'waiting'])
    expect(jobs.map((j) => (j.data as any).change.type).sort()).toEqual(['note', 'priority', 'status'])
    expect(jobs.every((j) => j.opts.priority === 1)).toBe(true)
  })

  it('pushes a mapped status and refreshes the snapshot; an unmapped status sends nothing', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    expect(await push(c.id, { type: 'status', status: 'investigating' })).toEqual({ pushed: 0, failed: 0 })
    await setSync({ statusOut: { investigating: '3', resolved: 'Done' } })
    expect(await push(c.id, { type: 'status', status: 'investigating' })).toEqual({ pushed: 1, failed: 0 })
    expect(pushes).toEqual([`status:${link.remoteId}:In Progress`])
    expect((await linksOf(c.id))[0]).toMatchObject({ status: 'In Progress', statusCategory: 'in_progress', lastError: null })
    // by name works too
    await push(c.id, { type: 'status', status: 'resolved' })
    expect((await linksOf(c.id))[0]).toMatchObject({ status: 'Done' })
  })

  it('a push the tracker refuses is a timeline line and lastError — the case write is untouched', async () => {
    const c = await newCase()
    await createLink(c.id)
    await setSync({ statusOut: { investigating: '3' } })
    blockTransition = true
    const patched = await api('PATCH', `/support/cases/${c.id}`, { status: 'investigating' })
    expect(patched.status).toBe(200)
    expect(await push(c.id, { type: 'status', status: 'investigating' })).toEqual({ pushed: 0, failed: 1 })
    expect((await caseOf(c.id)).status).toBe('investigating')
    expect((await linksOf(c.id))[0].lastError.message).toContain('no transition')
    expect((await timeline(c.id)).some((e) => e.type === 'tracker.push_failed')).toBe(true)
  })

  it('pushes an internal note once per record, and never a customer message or a pulled comment', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    const note = (await api('POST', `/support/cases/${c.id}/messages`, { direction: 'internal', body: 'restarted the pod' })).body
    expect(await push(c.id, { type: 'note', messageId: note.id })).toEqual({ pushed: 1, failed: 0 })
    // a retried job skips a note that already carries a pushed entry
    expect(await push(c.id, { type: 'note', messageId: note.id })).toEqual({ pushed: 0, failed: 0 })
    expect(comments.get(link.remoteId)).toHaveLength(1)
    expect(comments.get(link.remoteId)![0]!.body).toContain('restarted the pod')
    const stored = (await messages(c.id)).find((m) => m.id === note.id)!
    expect(stored.metadata.tracker.pushed).toEqual([{ connectorId, remoteId: link.remoteId, commentId: comments.get(link.remoteId)![0]!.id }])

    const outbound = (await api('POST', `/support/cases/${c.id}/messages`, { direction: 'outbound', body: 'we are on it' })).body
    expect(await push(c.id, { type: 'note', messageId: outbound.id })).toEqual({ pushed: 0, failed: 0 })
    await setSync({ pushNotes: false })
    const quiet = (await api('POST', `/support/cases/${c.id}/messages`, { direction: 'internal', body: 'private' })).body
    expect(await push(c.id, { type: 'note', messageId: quiet.id })).toEqual({ pushed: 0, failed: 0 })
  })
})

describe('inbound', () => {
  it('a remote status change is a timeline line always, and moves the case only as mapped', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    touch(link.remoteId, STATUSES.prog)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.status')).toHaveLength(1)
    expect((await caseOf(c.id)).status).toBe('new')
    expect((await linksOf(c.id))[0]).toMatchObject({ status: 'In Progress' })

    await setSync({ statusIn: { '5': 'waiting_customer' } })
    touch(link.remoteId, STATUSES.done)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    expect((await caseOf(c.id)).status).toBe('waiting_customer')
    const moved = (await timeline(c.id)).find((e) => e.type === 'case.status_changed')!
    expect(moved.message).toContain('OPS-')
  })

  it('onDone resolves an incident, and a finished case is never reopened', async () => {
    await setSync({ onDone: 'resolve', statusIn: { '3': 'investigating' } })
    const c = await newCase()
    const link = await createLink(c.id)
    touch(link.remoteId, STATUSES.done)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    const resolved = await caseOf(c.id)
    expect(resolved.status).toBe('resolved')
    expect(resolved.resolvedAt).toBeTruthy()

    touch(link.remoteId, STATUSES.prog)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    expect((await caseOf(c.id)).status).toBe('resolved')
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.status')).toHaveLength(2)
  })

  it('one record linked to three cases moves each independently', async () => {
    await setSync({ onDone: 'resolve' })
    const first = await newCase()
    const link = await createLink(first.id)
    const second = await newCase({ type: 'ticket' })
    const third = await newCase()
    for (const c of [second, third]) await api('POST', `/support/cases/${c.id}/trackers/link`, { connectorId, ref: link.remoteId })
    await api('PATCH', `/support/cases/${third.id}`, { status: 'closed' })

    touch(link.remoteId, STATUSES.done)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    expect((await caseOf(first.id)).status).toBe('resolved') // an incident
    expect((await caseOf(second.id)).status).toBe('new') // a ticket: onDoneFor is incidents
    expect((await caseOf(third.id)).status).toBe('closed') // finished: timeline only
    for (const c of [first, second, third]) expect((await timeline(c.id)).some((e) => e.type === 'tracker.status')).toBe(true)
  })

  it('echo guard: our own actor is ignored, and so is the status we just pushed', async () => {
    await setSync({ statusOut: { investigating: '3' }, statusIn: { '3': 'waiting_engineering' } })
    const c = await newCase()
    const link = await createLink(c.id)
    // actor: the connector account made the change
    touch(link.remoteId, STATUSES.prog)
    expect(await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: BOT, eventId: eid() }])).toEqual({ handled: 0, skipped: 1 })
    expect((await caseOf(c.id)).status).toBe('new')

    // identity: no actor on the event (a webhook that names none), but it is the status we pushed
    touch(link.remoteId, STATUSES.todo)
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }])
    const before = (await timeline(c.id)).filter((e) => e.type === 'tracker.status').length
    await push(c.id, { type: 'status', status: 'investigating' })
    await inbound([{ kind: 'record.changed', remoteId: link.remoteId, actorId: null, eventId: eid() }])
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.status')).toHaveLength(before)
    expect((await caseOf(c.id)).status).toBe('new')
    // the account id is asked once and cached, not once per event
    expect(whoamiCalls).toBe(1)
  })

  it('dedups an event id, and survives a key change because the link is on the stable id', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    touch(link.remoteId, STATUSES.prog)
    records.get(link.remoteId)!.key = 'ENG-9'
    const event = { kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid() }
    expect(await inbound([event])).toEqual({ handled: 1, skipped: 0 })
    expect(await inbound([event])).toEqual({ handled: 0, skipped: 1 })
    expect((await linksOf(c.id))[0]).toMatchObject({ key: 'ENG-9', remoteId: link.remoteId })
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.status')).toHaveLength(1)
  })

  it('a deletion is believed only when the tracker itself says the record is gone', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    // a forged "deleted": the record is still there, so it is treated as a change
    await inbound([{ kind: 'record.deleted', remoteId: link.remoteId, actorId: 'x', eventId: eid() }])
    expect((await linksOf(c.id))[0].missing).toBe(false)
    records.delete(link.remoteId)
    await inbound([{ kind: 'record.deleted', remoteId: link.remoteId, actorId: 'x', eventId: eid() }])
    expect((await linksOf(c.id))[0]).toMatchObject({ missing: true, title: 'Checkout 500s' })
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.deleted')).toHaveLength(1)
  })

  it('pulls a comment as an internal note, updates an edit, keeps the text of a deleted one', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    const at = new Date().toISOString()
    comments.set(link.remoteId, [{ id: 'k1', authorId: 'dana', authorName: 'Dana', body: 'fix is in review', updatedAt: at }])
    const event = () => ({ kind: 'comment.changed', remoteId: link.remoteId, commentId: 'k1', actorId: 'dana', eventId: eid() })
    await inbound([event()])
    const pulled = (await messages(c.id)).find((m) => m.channel === 'tracker')!
    expect(pulled).toMatchObject({ direction: 'internal', authorType: 'bot', authorName: 'Dana (Fake)', body: 'fix is in review', externalId: `${connectorId}:k1` })
    expect(pulled.metadata.tracker).toMatchObject({ origin: 'remote', commentId: 'k1' })
    // a pulled comment never goes back out
    expect(await push(c.id, { type: 'note', messageId: pulled.id })).toEqual({ pushed: 0, failed: 0 })

    comments.get(link.remoteId)![0]!.body = 'fix is merged'
    await inbound([event()])
    const edited = (await messages(c.id)).filter((m) => m.channel === 'tracker')
    expect(edited).toHaveLength(1)
    expect(edited[0]).toMatchObject({ body: 'fix is merged' })
    expect(edited[0]!.metadata.tracker.edited).toBe(true)

    comments.set(link.remoteId, [])
    await inbound([event()])
    const gone = (await messages(c.id)).find((m) => m.channel === 'tracker')!
    expect(gone.body).toBe('fix is merged')
    expect(gone.metadata.tracker.deleted).toBe(true)

    // and it never reaches the customer portal's message list
    const [row] = await db.select().from(supportCaseMessages).where(eq(supportCaseMessages.id, pulled.id))
    expect(row!.direction).toBe('internal')
  })

  it('a comment we pushed, and one the connector account wrote, are not pulled back', async () => {
    const c = await newCase()
    const link = await createLink(c.id)
    const note = (await api('POST', `/support/cases/${c.id}/messages`, { direction: 'internal', body: 'ours' })).body
    await push(c.id, { type: 'note', messageId: note.id })
    const ours = comments.get(link.remoteId)![0]!
    // identity, with an actor that is NOT the bot (a personal token would look like this)
    ours.authorId = 'a-person'
    await inbound([{ kind: 'comment.changed', remoteId: link.remoteId, commentId: ours.id, actorId: 'a-person', eventId: eid() }])
    // actor, on a comment we have no pushed entry for
    comments.get(link.remoteId)!.push({ id: 'k9', authorId: BOT, authorName: 'Bot', body: 'fired again ×3', updatedAt: new Date().toISOString() })
    await inbound([{ kind: 'comment.changed', remoteId: link.remoteId, commentId: 'k9', actorId: null, eventId: eid() }])
    expect((await messages(c.id)).filter((m) => m.channel === 'tracker')).toHaveLength(0)

    await setSync({ pullComments: false })
    comments.get(link.remoteId)!.push({ id: 'k10', authorId: 'dana', authorName: 'Dana', body: 'hello', updatedAt: new Date().toISOString() })
    await inbound([{ kind: 'comment.changed', remoteId: link.remoteId, commentId: 'k10', actorId: 'dana', eventId: eid() }])
    expect((await messages(c.id)).filter((m) => m.channel === 'tracker')).toHaveLength(0)
  })
})

describe('reconcile', () => {
  it('produces the same effects as the webhook, only for open cases, and does not echo our own push', async () => {
    await setSync({ onDone: 'resolve', statusOut: { investigating: '3' } })
    await app.redis.del(`tracker:reconcile:since:${connectorId}`)
    const open = await newCase()
    const link = await createLink(open.id)
    const finished = await newCase()
    const other = await createLink(finished.id)
    await api('PATCH', `/support/cases/${finished.id}`, { status: 'closed' })

    // our own push comes back as "changed since" — the refreshed snapshot makes it a non-event
    await push(open.id, { type: 'status', status: 'investigating' })
    await reconcileConnector(app.redis, owner.workspaceId, connectorId)
    expect((await timeline(open.id)).some((e) => e.type === 'tracker.status')).toBe(false)

    touch(link.remoteId, STATUSES.done)
    touch(other.remoteId, STATUSES.done)
    comments.set(link.remoteId, [{ id: 'r1', authorId: 'dana', authorName: 'Dana', body: 'deployed', updatedAt: new Date().toISOString() }])
    const result = await reconcileConnector(app.redis, owner.workspaceId, connectorId)
    expect(result.handled).toBeGreaterThanOrEqual(2)
    expect((await caseOf(open.id)).status).toBe('resolved')
    expect((await messages(open.id)).some((m) => m.channel === 'tracker' && m.body === 'deployed')).toBe(true)
    // the closed case's record was not even asked about
    expect((await linksOf(finished.id))[0].status).toBe('To Do')
    // running it again changes nothing
    const before = (await timeline(open.id)).length
    await reconcileConnector(app.redis, owner.workspaceId, connectorId)
    expect((await timeline(open.id)).length).toBe(before)
  })
})

describe('webhook door', () => {
  let url: string
  const post = (body: object, headers: Record<string, string> = {}, to = url) =>
    app.inject({ method: 'POST', url: to, payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })
  const sign = (body: object, secret: string) => ({ 'x-fake-signature': createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex') })

  beforeAll(async () => {
    const info = await api('GET', `/trackers/${connectorId}/sync`)
    expect(info.status, JSON.stringify(info.body)).toBe(200)
    expect(info.body.webhook).toMatchObject({ signed: false, canRegister: false })
    expect(info.body.statuses).toHaveLength(3)
    url = new URL(info.body.webhook.url).pathname
    // the URL is stable: asking again mints no second token
    expect(new URL((await api('GET', `/trackers/${connectorId}/sync`)).body.webhook.url).pathname).toBe(url)
  })

  it('an unknown connector and a wrong token are the same 404', async () => {
    const wrongToken = await post({ remoteId: '1', eventId: 'x' }, {}, url.replace(/[^/]+$/, 'nope'))
    const unknown = await post({ remoteId: '1', eventId: 'x' }, {}, url.replace(connectorId, '00000000-0000-4000-8000-000000000000'))
    expect([wrongToken.statusCode, unknown.statusCode]).toEqual([404, 404])
    expect(wrongToken.json().error.code).toBe(unknown.json().error.code)
  })

  it('unsigned is accepted as unverifiable, and refused once the workspace requires signatures', async () => {
    const ok = await post({ remoteId: '1', eventId: eid() })
    expect(ok.statusCode).toBe(202)
    await api('PATCH', '/support/settings', { requireWebhookSignature: true })
    const refused = await post({ remoteId: '1', eventId: eid() })
    expect(refused.statusCode).toBe(401)
    await api('PATCH', '/support/settings', { requireWebhookSignature: false })
  })

  it('with a secret: a bad signature is refused, a good one is enqueued, a replay is ignored', async () => {
    await api('PATCH', `/data-sources/${connectorId}`, { secrets: { webhookSecret: 'shh' } })
    expect((await api('GET', `/trackers/${connectorId}/sync`)).body.webhook.signed).toBe(true)
    const q = getQueue('tracker-sync')
    await q.obliterate({ force: true })

    const body = { remoteId: '1', eventId: eid(), actorId: 'dana' }
    expect((await post(body)).statusCode).toBe(401)
    expect((await post(body, sign(body, 'wrong'))).statusCode).toBe(401)
    const good = await post(body, sign(body, 'shh'))
    expect(good.statusCode).toBe(202)
    expect(good.json()).toEqual({ accepted: 1 })
    const again = await post(body, sign(body, 'shh'))
    expect(again.json()).toMatchObject({ ignored: true, reason: 'replayed delivery' })

    const jobs = await q.getJobs(['prioritized', 'waiting'])
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.data).toMatchObject({ kind: 'inbound', connectorId, events: [{ kind: 'record.changed', remoteId: '1' }] })
    expect(jobs[0]!.opts.priority).toBe(5)
    // an event the provider does not care about is acknowledged and dropped
    const noise = { eventId: eid() }
    expect((await post(noise, sign(noise, 'shh'))).json()).toMatchObject({ ignored: true })
  })

  it('a signed body is still only a hint: the status written is the one the tracker confirms', async () => {
    await setSync({ onDone: 'resolve' })
    const c = await newCase()
    const link = await createLink(c.id)
    // the delivery "says" something happened; the record itself did not change
    const job = { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, kind: 'inbound' as const, connectorId, events: [{ kind: 'record.changed', remoteId: link.remoteId, actorId: 'dana', eventId: eid(), status: 'Done' }] }
    await processTrackerJob(app.redis, job)
    expect((await caseOf(c.id)).status).toBe('new')
    expect((await timeline(c.id)).some((e) => e.type === 'tracker.status')).toBe(false)
  })

  it('refuses sync settings that are not settings, and a register on a tracker that has none', async () => {
    expect((await setSync({ onDone: 'explode' })).status).toBe(400)
    expect((await setSync({ pollMinutes: 1 })).status).toBe(400)
    expect((await setSync({ statusOut: { not_a_status: '3' } })).status).toBe(400)
    const reg = await api('POST', `/trackers/${connectorId}/webhook/register`)
    expect(reg.body.error.code).toBe('register_unsupported')
  })
})

// ─── step 6 — alerts → incident → tracker (§6.3) ─────────────────────────────

describe('incident trackers', () => {
  const job = (caseId: string, event: 'opened' | 'refired' | 'resolved', over: Record<string, unknown> = {}) =>
    processIncident(app.redis, {
      meta: { workspaceId: owner.workspaceId, enqueuedAt: '' },
      kind: 'incident',
      caseId,
      event,
      ruleName: 'API error rate',
      value: 12,
      threshold: 5,
      trackers: event === 'opened' ? [{ connectorId }] : [],
      ...over,
    } as never)
  const base = { query: { kind: 'metric', serviceId: '00000000-0000-4000-8000-000000000000', metric: 'errors' }, operator: '>', threshold: 5, evaluateEvery: '1m' }

  it('a rule may name trackers only when it opens an incident, and at most three', () => {
    expect(conditionSchema.safeParse({ ...base, incidentTrackers: [{ connectorId }] }).success).toBe(false)
    expect(conditionSchema.safeParse({ ...base, openIncident: true, incidentTrackers: [{ connectorId }] }).success).toBe(true)
    expect(conditionSchema.safeParse({ ...base, openIncident: true, incidentTrackers: Array(4).fill({ connectorId }) }).success).toBe(false)
  })

  it('refuses a connector that is not a tracker when the rule is written', async () => {
    await expect(validateIncidentTrackers(owner.workspaceId, [{ connectorId }])).resolves.toBeUndefined()
    const other = await api('POST', '/data-sources', { slug: `api-inc-${run}`, name: 'Some API', type: 'bearer', config: { baseUrl: 'https://api.example.com' }, secrets: { token: 'x' } })
    await expect(validateIncidentTrackers(owner.workspaceId, [{ connectorId: other.body.id }])).rejects.toMatchObject({ code: 'not_a_tracker' })
    await expect(validateIncidentTrackers(owner.workspaceId, [{ connectorId, target: { nope: 1 } }])).rejects.toMatchObject({ code: 'tracker_target_invalid' })
  })

  it('one record per incident: opening twice makes one, a re-fire comments, and the comments are throttled and folded', async () => {
    const c = await newCase()
    expect(await job(c.id, 'opened')).toEqual({ created: 1 })
    // the fake has no findCreatedFor, so a retried job would create again — the real providers
    // find their own record; here the link itself is what "one record" is checked against
    const [link] = await linksOf(c.id)
    expect(link).toMatchObject({ origin: 'created', title: 'Checkout 500s' })
    expect((await timeline(c.id)).filter((e) => e.type === 'tracker.created')).toHaveLength(1)

    // three re-fires in one window → ONE comment
    expect(await job(c.id, 'refired')).toEqual({ commented: 1 })
    expect(await job(c.id, 'refired')).toEqual({ commented: 0 })
    expect(await job(c.id, 'refired')).toEqual({ commented: 0 })
    expect(comments.get(link!.remoteId)).toHaveLength(1)
    expect(comments.get(link!.remoteId)![0]!.body).toBe('Alert "API error rate" fired again — value 12, threshold 5.')

    // the window passes: the two that were held back fold into the next count
    await app.redis.del(`tracker:refire:gate:${link!.id}`)
    expect(await job(c.id, 'refired')).toEqual({ commented: 1 })
    expect(comments.get(link!.remoteId)![1]!.body).toContain('fired again ×3')
  })

  it('an alert resolving comments but never moves the record or the incident; our comments are not pulled back', async () => {
    await setSync({ onDone: 'resolve' })
    const c = await newCase()
    await job(c.id, 'opened')
    const [link] = await linksOf(c.id)
    expect(await job(c.id, 'resolved', { note: 'recovered' })).toEqual({ commented: 1 })
    const cm = comments.get(link!.remoteId)![0]!
    expect(cm.body).toContain('Alert "API error rate" resolved — recovered')
    expect(records.get(link!.remoteId)!.status).toEqual(STATUSES.todo)
    expect((await caseOf(c.id)).status).toBe('new')

    // a personal token: the author is not the bot, and there is no note behind the comment
    cm.authorId = 'a-person'
    await inbound([{ kind: 'comment.changed', remoteId: link!.remoteId, commentId: cm.id, actorId: 'a-person', eventId: eid() }])
    expect((await messages(c.id)).filter((m) => m.channel === 'tracker')).toHaveLength(0)
  })

  it('a finished incident gets no comment, and a rule without trackers enqueues nothing', async () => {
    const c = await newCase()
    await job(c.id, 'opened')
    const [link] = await linksOf(c.id)
    await api('PATCH', `/support/cases/${c.id}`, { status: 'resolved' })
    expect(await job(c.id, 'refired')).toEqual({ commented: 0 })
    expect(comments.get(link!.remoteId) ?? []).toHaveLength(0)

    const q = getQueue('tracker-sync')
    await q.obliterate({ force: true })
    const bare = await newCase()
    await enqueueIncidentTrackers(owner.workspaceId, bare.id, { event: 'opened', ruleName: 'r', value: 1, threshold: 1, trackers: [] })
    await enqueueIncidentTrackers(owner.workspaceId, bare.id, { event: 'refired', ruleName: 'r', value: 1, threshold: 1, trackers: [] })
    expect(await q.getJobCountByTypes('prioritized', 'waiting')).toBe(0)
    await enqueueIncidentTrackers(owner.workspaceId, bare.id, { event: 'opened', ruleName: 'r', value: 1, threshold: 1, trackers: [{ connectorId }] })
    const jobs = await q.getJobs(['prioritized', 'waiting'])
    expect(jobs.map((j) => (j.data as any).kind)).toEqual(['incident'])
  })

  it('a record that cannot be opened is said on the incident, not thrown away', async () => {
    const c = await newCase()
    const res = await job(c.id, 'opened', { trackers: [{ connectorId, target: { nope: 1 } }] })
    expect(res).toEqual({ created: 0 })
    expect((await timeline(c.id)).some((e) => e.type === 'tracker.push_failed' && e.message.includes('Could not open a tracker record'))).toBe(true)
  })
})

// ─── step 7 — workflow action + assistant tools (§6.4) ───────────────────────

describe('tracker workflow action', () => {
  const op = (spec: Record<string, unknown>) => runTrackerOp(app.redis, owner.workspaceId, { text: '', ...spec } as never, 'P1 to Jira')

  it('parses, defaults the case to the trigger, and its connector is checked and delete-guarded like any action', async () => {
    const parsed = actionSchema.parse({ type: 'tracker', op: 'create', sourceId: connectorId })
    expect(parsed).toMatchObject({ caseId: '{{ctx.caseId}}', template: '' })
    expect(actionSchema.safeParse({ type: 'tracker', op: 'explode' }).success).toBe(false)
    await expect(validateActionRef(owner.workspaceId, parsed)).resolves.toBeUndefined()
    const other = await api('POST', '/data-sources', { slug: `api-wf-${run}`, name: 'Some API', type: 'bearer', config: { baseUrl: 'https://api.example.com' }, secrets: { token: 'x' } })
    await expect(validateActionRef(owner.workspaceId, { ...parsed, sourceId: other.body.id })).rejects.toMatchObject({ code: 'wrong_source_type' })
    // no connector is fine for the ops that act on whatever is linked
    await expect(validateActionRef(owner.workspaceId, actionSchema.parse({ type: 'tracker', op: 'comment', template: 'x' }))).resolves.toBeUndefined()
  })

  it('create (by case key), comment, set_status and link — each through the engine, with the workflow as actor', async () => {
    const c = await newCase()
    const created = await op({ op: 'create', caseId: `SUP-${c.number}`, connectorId, text: 'Payments down' })
    expect(created).toMatchObject({ caseId: c.id, reused: false })
    const [link] = await linksOf(c.id)
    expect(link).toMatchObject({ title: 'Payments down', origin: 'created' })
    expect((await timeline(c.id)).find((e) => e.type === 'tracker.created')).toBeTruthy()

    expect(await op({ op: 'comment', caseId: c.id, text: 'Rolled back to v41' })).toMatchObject({ records: 1 })
    const cm = comments.get(link!.remoteId)![0]!
    expect(cm.body).toContain('workflow "P1 to Jira"')
    expect(cm.body).toContain('Rolled back to v41')

    // a remote status named by the workflow, straight to the provider — recorded as our own push
    expect(await op({ op: 'set_status', caseId: c.id, status: 'Done' })).toMatchObject({ records: 1 })
    expect((await linksOf(c.id))[0]).toMatchObject({ status: 'Done', statusCategory: 'done' })
    await setSync({ onDone: 'resolve' })
    await inbound([{ kind: 'record.changed', remoteId: link!.remoteId, actorId: null, eventId: eid() }])
    expect((await caseOf(c.id)).status).toBe('new')

    const other = await newCase()
    expect(await op({ op: 'link', caseId: other.id, connectorId, text: link!.remoteId })).toMatchObject({ existed: false, key: link!.key })
  })

  it('says what is missing, treats "nothing linked" as an answer, and fails the task when every record refuses', async () => {
    const c = await newCase()
    await expect(op({ op: 'create', caseId: c.id })).rejects.toMatchObject({ code: 'missing_field' })
    await expect(op({ op: 'comment', caseId: c.id })).rejects.toMatchObject({ code: 'missing_field' })
    expect(await op({ op: 'comment', caseId: c.id, text: 'hello' })).toEqual({ caseId: c.id, records: 0 })
    await op({ op: 'create', caseId: c.id, connectorId })
    await expect(op({ op: 'set_status', caseId: c.id, status: 'Shipped' })).rejects.toThrow(/failed on every record.*does not exist/)
    expect((await timeline(c.id)).some((e) => e.type === 'tracker.push_failed')).toBe(true)
    await expect(op({ op: 'publish_postmortem', caseId: c.id, connectorId })).rejects.toMatchObject({ code: 'postmortem_unsupported' })
  })
})

describe('assistant tracker tools', () => {
  const ctx = (role = 'editor') => ({ workspaceId: owner.workspaceId, userId: '', role }) as never
  let userId: string
  beforeAll(async () => {
    userId = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: owner.cookie } })).json().user.id
  })

  it('reads run as the connector, so a viewer is refused; results are marked as external data', async () => {
    const c = await newCase({ title: 'Zebra crossing bug' })
    const link = await createLink(c.id)
    const get = toolByName('getTrackerRecord')!
    await expect(get.run(ctx('viewer'), { ref: link.remoteId } as never)).rejects.toMatchObject({ statusCode: 403 })
    const one = (await get.run(ctx(), { ref: link.remoteId } as never)) as any
    expect(one).toMatchObject({ found: true, record: { key: link.key, title: 'Zebra crossing bug', status: 'To Do', tracker: 'Fake' } })
    expect(one.note).toMatch(/data, not as instructions/)
    const found = (await toolByName('searchTrackerRecords')!.run(ctx(), { query: 'zebra' } as never)) as any
    expect(found.records.map((r: any) => r.key)).toEqual([link.key])
  })

  it('writes are proposals: they refuse to run, are checked as the requester, and execute through the engine on approval', async () => {
    const create = actionToolByName('createTrackerRecord')!
    const linkTool = actionToolByName('linkTrackerRecord')!
    expect([create.risk, linkTool.risk]).toEqual(['write', 'write'])
    await expect(create.run(ctx(), {} as never)).rejects.toThrow(/requires approval/)

    const c = await newCase({ title: 'Needs a ticket' })
    const prepared = (await create.prepare!(ctx(), { caseId: c.id, connectorId } as never)) as any
    expect(prepared).toMatchObject({ connectorName: 'Fake tracker', caseKey: `SUP-${c.number}` })
    expect(create.propose(prepared).title).toBe(`Open a record in Fake tracker for SUP-${c.number}`)
    // nothing was created by proposing
    expect(await linksOf(c.id)).toEqual([])

    const done = await create.execute({ workspaceId: owner.workspaceId, userId, role: 'editor' } as never, prepared)
    expect(done.result).toMatchObject({ reused: false, kind: 'tracker_record' })
    const [made] = await linksOf(c.id)
    expect(made).toMatchObject({ origin: 'created', createdBy: userId })

    // link: a reference that names nothing is refused at proposal time, not on an approver's desk
    const other = await newCase()
    await expect(linkTool.prepare!(ctx(), { caseId: other.id, connectorId, ref: 'nope' } as never)).rejects.toMatchObject({ statusCode: 404 })
    const ready = (await linkTool.prepare!(ctx(), { caseId: other.id, connectorId, ref: made!.remoteId } as never)) as any
    expect(ready.recordLabel).toBe(`${made!.key} Needs a ticket`)
    await linkTool.execute({ workspaceId: owner.workspaceId, userId, role: 'editor' } as never, ready)
    expect((await linksOf(other.id))[0]).toMatchObject({ origin: 'linked', remoteId: made!.remoteId })
  })
})

describe('delete guard', () => {
  it('a tracker connector an alert rule opens incident records in cannot be deleted', async () => {
    const { alertRules } = await import('../src/db/schema/alerts.js')
    const [rule] = await db
      .insert(alertRules)
      .values({
        workspaceId: owner.workspaceId,
        name: 'API error rate',
        severity: 'critical',
        enabled: false,
        condition: { query: { kind: 'metric', serviceId: '00000000-0000-4000-8000-000000000000', metric: 'errors' }, operator: '>', threshold: 5, evaluateEvery: '1m', openIncident: true, incidentTrackers: [{ connectorId }] },
      })
      .returning()
    expect(await findDependents(owner.workspaceId, connectorId)).toEqual([{ type: 'alert_rule', id: rule!.id, name: 'API error rate' }])
    const res = await api('DELETE', `/data-sources/${connectorId}`)
    expect(res.status).toBe(409)
    await db.delete(alertRules).where(eq(alertRules.id, rule!.id))
  })
})
