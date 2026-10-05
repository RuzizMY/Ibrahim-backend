import { z } from 'zod'
import { bodyDigest, parseJson, verifyHmacSha256 } from '../hmac.js'
import {
  headerOf,
  TrackerError,
  type CaseRef,
  type RemoteComment,
  type RemoteRecord,
  type StatusCategory,
  type TrackerConn,
  type TrackerEvent,
  type TrackerProvider,
} from '../provider.js'
import { docToCommentText } from '../record-builder.js'
import { clickupRequest } from './client.js'
import { toMarkdown } from './render.js'

/**
 * CLICKUP.md §4 — the tracker contract over ClickUp API v2.
 *
 * A record is a TASK in a LIST. Two things shape this file. A status is set
 * directly and its `type` is the category, so there is no transition logic. And,
 * like Notion, a retried create can only find its own task through a URL custom
 * field holding the case link — which ClickUp's API cannot create, so a list
 * without one is refused with the two clicks that fix it.
 */

export interface ClickUpTarget {
  listId: string
}

export const CASE_LINK_NAME = 'Ibrahim case'

const ID = /^[A-Za-z0-9_-]{1,40}$/
const targetSchema = z.object({ listId: z.string().trim().regex(/^\d{1,30}$/, 'a ClickUp list id') })
const settingsSchema = z.object({ listId: z.string().trim().regex(/^\d{1,30}$/), caseLinkFieldId: z.string().trim().max(64) })

/** how many spaces discovery walks — two calls each, against a per-token rate limit */
const SPACE_LIMIT = 20
const SEARCH_LIMIT = 20
/** CLICKUP.md §2 — priority ids are fixed, so a blank mapping has an obvious default */
const DEFAULT_PRIORITY: Record<string, string> = { P1: '1', P2: '2', P3: '3', P4: '4' }

// ─── shapes ClickUp answers with ─────────────────────────────────────────────

interface CuStatus {
  id?: string
  status: string
  type?: string
}
interface CuList {
  id: string
  name: string
  statuses?: CuStatus[]
  space?: { id: string; name?: string }
  folder?: { id: string; name?: string; hidden?: boolean }
}
interface CuField {
  id: string
  name: string
  type: string
}
interface CuTask {
  id: string
  custom_id?: string | null
  name?: string
  url?: string
  status?: CuStatus | null
  priority?: { id: string; priority: string } | null
  assignees?: Array<{ username?: string }>
  list?: { id: string; name?: string }
  date_updated?: string | null
  archived?: boolean
}

const CATEGORY: Record<string, StatusCategory> = { open: 'todo', custom: 'in_progress', done: 'done', closed: 'done' }

/** status ids are list-scoped and not always present — the name is unique within a list either way */
const statusOf = (s: CuStatus) => ({ id: s.id ?? s.status, name: s.status, category: CATEGORY[s.type ?? ''] ?? 'in_progress' })

function toRecord(t: CuTask): RemoteRecord {
  const ms = Number(t.date_updated)
  return {
    remoteId: t.id,
    key: t.custom_id || null,
    title: t.name ?? '',
    url: t.url ?? `https://app.clickup.com/t/${t.id}`,
    status: t.status ? statusOf(t.status) : null,
    priority: t.priority ? { id: String(t.priority.id), name: t.priority.priority } : null,
    assignee: t.assignees?.[0]?.username ?? null,
    container: { id: t.list?.id ?? '', name: t.list?.name ?? '' },
    updatedAt: Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null,
  }
}

/** `caseLinkFields` config: a JSON object in a string (list id → URL field id), because config is flat. */
export function parseCaseLinkFields(raw: string | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string' && ID.test(e[0])))
  } catch {
    return {}
  }
}

/**
 * The ClickUp workspace ("team") this connector works in. Asked on the form when
 * the token sees several; when it sees exactly one there is nothing to ask.
 */
async function teamOf(c: TrackerConn): Promise<string> {
  const set = c.config.teamId?.trim()
  if (set) return set
  const { teams = [] } = await clickupRequest<{ teams?: Array<{ id: string; name: string }> }>(c, { path: '/team' })
  if (teams.length === 1) return teams[0]!.id
  if (teams.length === 0) throw new TrackerError('clickup_no_team', 'This ClickUp token is not a member of any workspace')
  throw new TrackerError(
    'clickup_team_required',
    `This token sees ${teams.length} ClickUp workspaces — set the workspace id on the connector: ${teams.map((t) => `${t.name} (${t.id})`).join(', ')}`,
  )
}

async function getList(c: TrackerConn, listId: string): Promise<CuList> {
  if (!/^\d{1,30}$/.test(listId)) throw new TrackerError('clickup_target_invalid', 'That is not a ClickUp list id')
  const list = await clickupRequest<CuList | null>(c, { path: `/list/${listId}`, allowMissing: true })
  if (!list) throw new TrackerError('clickup_list_not_found', 'ClickUp has no such list that this token can see', 404)
  return list
}

const urlFields = async (c: TrackerConn, listId: string): Promise<CuField[]> =>
  ((await clickupRequest<{ fields?: CuField[] }>(c, { path: `/list/${listId}/field` })).fields ?? []).filter((f) => f.type === 'url')

/**
 * Which URL field holds the case link on this list: the saved choice while it
 * still exists, else the one named "Ibrahim case". Never any other URL field —
 * writing our link into somebody's "Website" column is worse than refusing.
 */
function pickCaseLink(c: TrackerConn, listId: string, fields: CuField[]): { field: CuField | null; stored: boolean; problem: string | null } {
  const saved = parseCaseLinkFields(c.config.caseLinkFields)[listId]
  if (saved) {
    const f = fields.find((x) => x.id === saved)
    if (f) return { field: f, stored: true, problem: null }
  }
  const named = fields.find((f) => f.name.trim().toLowerCase() === CASE_LINK_NAME.toLowerCase()) ?? null
  return { field: named, stored: false, problem: saved ? 'the URL field saved as the case link no longer exists on this list' : null }
}

const listPath = (l: CuList) => [l.space?.name, l.folder && !l.folder.hidden ? l.folder.name : null, l.name].filter(Boolean).join(' / ')

function missingCaseLink(list: CuList): TrackerError {
  return new TrackerError(
    'clickup_case_link_missing',
    `List "${list.name}" has no URL custom field for the case link. In ClickUp: + Add field → Website → name it "${CASE_LINK_NAME}" ` +
      '(create it on the space so every list gets it). Without it a retried create cannot find the task it already made.',
  )
}

async function getTask(c: TrackerConn, id: string, custom = false): Promise<RemoteRecord> {
  const task = await clickupRequest<CuTask | null>(c, {
    path: `/task/${encodeURIComponent(id)}`,
    query: custom ? { custom_task_ids: true, team_id: await teamOf(c) } : {},
    allowMissing: true,
  })
  if (!task || task.archived) {
    throw new TrackerError('clickup_task_not_found', `ClickUp has no task ${id} that this token can see (deleted, archived, or in another workspace)`, 404)
  }
  return toRecord(task)
}

/** A task id, a custom id (`DEV-12`), or an app.clickup.com link → what to GET, and how. */
export function parseTaskRef(ref: string): { id: string; custom: boolean } {
  const s = ref.trim()
  const of = (id: string) => ({ id, custom: /-/.test(id) })
  if (ID.test(s)) return of(s)
  let url: URL
  try {
    url = new URL(s)
  } catch {
    throw new TrackerError('clickup_bad_ref', `"${s.slice(0, 80)}" is not a ClickUp task id or link`)
  }
  if (!/(^|\.)clickup\.com$/.test(url.hostname)) throw new TrackerError('clickup_bad_ref', `That link is for ${url.hostname}, not ClickUp`)
  // /t/<id> and /t/<teamId>/<CUSTOM-ID>
  const m = /\/t\/(?:\d+\/)?([A-Za-z0-9_-]{1,40})\/?$/.exec(url.pathname)
  if (!m) throw new TrackerError('clickup_bad_ref', 'That link does not name a ClickUp task')
  return of(m[1]!)
}

/** Lists a search covers: the default and any with a saved case-link field; none = the whole workspace. */
function searchLists(c: TrackerConn): string[] {
  const ids = new Set<string>(Object.keys(parseCaseLinkFields(c.config.caseLinkFields)))
  const dflt = c.config.defaultListId?.trim()
  if (dflt) ids.add(dflt)
  return [...ids].filter((id) => /^\d{1,30}$/.test(id))
}

interface CuComment {
  id: string | number
  comment_text?: string
  user?: { id?: number | string; username?: string }
  date?: string
}

const isoMs = (ms: string | undefined) => {
  const n = Number(ms)
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : ''
}

const toComment = (x: CuComment): RemoteComment => ({
  id: String(x.id),
  authorId: x.user?.id != null ? String(x.user.id) : '',
  authorName: x.user?.username ?? '',
  body: x.comment_text ?? '',
  createdAt: isoMs(x.date),
  // ClickUp reports one date per comment; an edit is noticed through the webhook
  updatedAt: isoMs(x.date),
})

const COMMENT_PAGE = 25
const COMMENT_PAGES_MAX = 4

/** Newest first, 25 a page. `exhausted` says whether the walk reached the first comment. */
async function walkComments(c: TrackerConn, taskId: string, stop: (x: CuComment) => boolean): Promise<{ comments: CuComment[]; exhausted: boolean }> {
  const out: CuComment[] = []
  let cursor: { start?: string; start_id?: string } = {}
  for (let page = 0; page < COMMENT_PAGES_MAX; page++) {
    const { comments = [] } = await clickupRequest<{ comments?: CuComment[] }>(c, { path: `/task/${encodeURIComponent(taskId)}/comment`, query: cursor })
    for (const x of comments) {
      if (stop(x)) return { comments: out, exhausted: true }
      out.push(x)
    }
    if (comments.length < COMMENT_PAGE) return { comments: out, exhausted: true }
    const last = comments.at(-1)!
    cursor = { start: last.date, start_id: String(last.id) }
  }
  return { comments: out, exhausted: false }
}

const WEBHOOK_EVENTS = ['taskStatusUpdated', 'taskPriorityUpdated', 'taskUpdated', 'taskDeleted', 'taskMoved', 'taskCommentPosted', 'taskCommentUpdated']

export const clickupProvider: TrackerProvider<ClickUpTarget> = {
  kind: 'clickup',
  label: 'ClickUp',
  targetSchema,

  async test(c) {
    const { user } = await clickupRequest<{ user?: { id: number | string; username?: string } }>(c, { path: '/user' })
    const { teams = [] } = await clickupRequest<{ teams?: Array<{ id: string; name: string }> }>(c, { path: '/team' })
    const who = user?.username ? ` as ${user.username}` : ''
    const set = c.config.teamId?.trim()
    const team = set ? teams.find((t) => t.id === set) : teams.length === 1 ? teams[0] : undefined
    if (set && !team) {
      throw new TrackerError('clickup_team_unknown', `This token is not a member of workspace ${set}. It sees: ${teams.map((t) => `${t.name} (${t.id})`).join(', ') || 'none'}`)
    }
    if (!team) await teamOf(c) // throws, naming the workspaces to choose from
    return { botActorId: String(user?.id ?? ''), summary: `ClickUp workspace "${team!.name}"${who}` }
  },

  async listTargets(c, q) {
    const teamId = await teamOf(c)
    const { spaces = [] } = await clickupRequest<{ spaces?: Array<{ id: string; name: string }> }>(c, {
      path: `/team/${teamId}/space`,
      query: { archived: false },
    })
    const perSpace = await Promise.all(
      spaces.slice(0, SPACE_LIMIT).map(async (s) => {
        const [folders, loose] = await Promise.all([
          clickupRequest<{ folders?: Array<{ id: string; name: string; lists?: CuList[] }> }>(c, { path: `/space/${s.id}/folder`, query: { archived: false } }),
          clickupRequest<{ lists?: CuList[] }>(c, { path: `/space/${s.id}/list`, query: { archived: false } }),
        ])
        return [
          ...(loose.lists ?? []).map((l) => ({ id: l.id, name: l.name, hint: s.name })),
          ...(folders.folders ?? []).flatMap((f) => (f.lists ?? []).map((l) => ({ id: l.id, name: l.name, hint: `${s.name} / ${f.name}` }))),
        ]
      }),
    )
    const needle = q?.trim().toLowerCase()
    return perSpace.flat().filter((t) => !needle || `${t.hint} ${t.name}`.toLowerCase().includes(needle))
  },

  async describeTarget(c, partial) {
    if (!partial.listId) throw new TrackerError('clickup_target_incomplete', 'Pick a list first')
    const list = await getList(c, partial.listId)
    const fields = await urlFields(c, list.id)
    const link = pickCaseLink(c, list.id, fields)
    // Priority is a per-space ClickApp; a space we cannot read is assumed on rather than blocking
    const space = list.space?.id
      ? await clickupRequest<{ features?: { priorities?: { enabled?: boolean } } } | null>(c, { path: `/space/${list.space.id}`, allowMissing: true })
      : null
    return {
      listId: list.id,
      name: list.name,
      path: listPath(list),
      statuses: (list.statuses ?? []).map(statusOf),
      urlFields: fields.map((f) => ({ id: f.id, name: f.name })),
      caseLinkField: link.field ? { id: link.field.id, name: link.field.name } : null,
      /** true when somebody chose the field; false = found by its conventional name */
      stored: link.stored,
      problems: link.problem ? [link.problem] : [],
      /** a create needs the case-link field: it is the idempotency key and the way back */
      ready: link.field !== null,
      caseLinkName: CASE_LINK_NAME,
      prioritiesEnabled: space?.features?.priorities?.enabled !== false,
    }
  },

  defaultTarget(c) {
    const parsed = targetSchema.safeParse({ listId: c.config.defaultListId })
    return parsed.success ? parsed.data : null
  },

  async create(c, target, draft) {
    const list = await getList(c, target.listId)
    const link = pickCaseLink(c, list.id, await urlFields(c, list.id)).field
    if (!link) throw missingCaseLink(list)
    const priority = Number(c.config[`priority${draft.priority}`]?.trim() || DEFAULT_PRIORITY[draft.priority])
    const body = {
      name: draft.title.replace(/\s+/g, ' ').trim() || `Case SUP-${draft.caseRef.caseNumber}`,
      markdown_content: toMarkdown(draft.body),
      // one shared tag, never one per case: tags are space-wide and would flood every picker
      tags: ['ibrahim'],
      custom_fields: [{ id: link.id, value: draft.caseRef.caseUrl }],
      notify_all: false,
      ...(priority >= 1 && priority <= 4 ? { priority } : {}),
    }
    let created: CuTask
    try {
      created = await clickupRequest<CuTask>(c, { method: 'POST', path: `/list/${list.id}/task`, body })
    } catch (err) {
      // The Priority ClickApp is per space; where it is off ClickUp refuses the field.
      // The task matters more than its priority, so it is created without one.
      if (!(err instanceof TrackerError && err.code === 'clickup_rejected' && /priorit/i.test(err.message)) || !('priority' in body)) throw err
      const { priority: _dropped, ...rest } = body
      created = await clickupRequest<CuTask>(c, { method: 'POST', path: `/list/${list.id}/task`, body: rest })
    }
    return getTask(c, created.id)
  },

  async findCreatedFor(c, target, ref: CaseRef) {
    const list = await getList(c, target.listId)
    const link = pickCaseLink(c, list.id, await urlFields(c, list.id)).field
    if (!link) throw missingCaseLink(list)
    const { tasks = [] } = await clickupRequest<{ tasks?: CuTask[] }>(c, {
      path: `/list/${list.id}/task`,
      query: {
        custom_fields: JSON.stringify([{ field_id: link.id, operator: '=', value: ref.caseUrl }]),
        include_closed: true,
        order_by: 'created',
        reverse: true,
      },
    })
    const live = tasks.filter((t) => !t.archived)
    return live[0] ? toRecord(live[0]) : null
  },

  async resolve(c, ref) {
    const { id, custom } = parseTaskRef(ref)
    return getTask(c, id, custom)
  },

  async search(c, q, opts) {
    const query = q.trim()
    const teamId = await teamOf(c)
    const base = { include_closed: true, order_by: 'updated', subtasks: false }
    if (opts.advanced) {
      if (!query) throw new TrackerError('clickup_filter_required', 'Type the filter as JSON, e.g. {"statuses":["in progress"]}')
      let filter: unknown
      try {
        filter = JSON.parse(query)
      } catch {
        throw new TrackerError('clickup_filter_invalid', 'The filter is not valid JSON')
      }
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        throw new TrackerError('clickup_filter_invalid', 'A ClickUp filter is a JSON object of task query parameters')
      }
      const params: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(filter)) {
        if (!/^[a-z_]{1,40}$/.test(k)) throw new TrackerError('clickup_filter_invalid', `"${k}" is not a ClickUp task query parameter`)
        params[k] = Array.isArray(v) ? v.map(String) : typeof v === 'object' ? JSON.stringify(v) : String(v)
      }
      const { tasks = [] } = await clickupRequest<{ tasks?: CuTask[] }>(c, { path: `/team/${teamId}/task`, query: { ...base, ...params } })
      return tasks.slice(0, SEARCH_LIMIT).map(toRecord)
    }

    // a pasted id or link is a lookup, not a search
    if (/^https?:\/\//.test(query) || /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(query)) {
      try {
        const { id, custom } = parseTaskRef(query)
        return [await getTask(c, id, custom)]
      } catch (err) {
        if (err instanceof TrackerError) return []
        throw err
      }
    }

    // The team task query has no name filter, so the words are matched here over
    // the most recently updated page (100 tasks) — recent work is what gets linked.
    const lists = searchLists(c)
    const { tasks = [] } = await clickupRequest<{ tasks?: CuTask[] }>(c, {
      path: `/team/${teamId}/task`,
      query: { ...base, ...(lists.length ? { list_ids: lists } : {}) },
    })
    const needle = query.toLowerCase()
    return tasks
      .filter((t) => !t.archived && (!needle || (t.name ?? '').toLowerCase().includes(needle) || (t.custom_id ?? '').toLowerCase() === needle))
      .slice(0, SEARCH_LIMIT)
      .map(toRecord)
  },

  get: (c, remoteId) => getTask(c, remoteId),

  // ── two-way ───────────────────────────────────────────────────────────────

  /** not relied on: whether a comment moves `date_updated` is unconfirmed, so comments get their own sweep */
  commentsTouchRecord: false,

  async whoami(c) {
    const { user } = await clickupRequest<{ user?: { id: number | string } }>(c, { path: '/user' })
    return user?.id != null ? String(user.id) : ''
  },

  /** one paged workspace query across the lists, instead of one call per task (§6) */
  async changedSince(c, records, since) {
    const wanted = new Set(records.map((r) => r.remoteId))
    const lists = [...new Set(records.map((r) => r.containerId).filter((id) => /^\d{1,30}$/.test(id)))]
    const teamId = await teamOf(c)
    const out: RemoteRecord[] = []
    for (let page = 0; page < 5; page++) {
      const { tasks = [] } = await clickupRequest<{ tasks?: CuTask[] }>(c, {
        path: `/team/${teamId}/task`,
        query: { date_updated_gt: Date.parse(since), include_closed: true, subtasks: true, page, ...(lists.length ? { list_ids: lists } : {}) },
      })
      out.push(...tasks.filter((t) => wanted.has(t.id)).map(toRecord))
      if (tasks.length < 100) break
    }
    return out
  },

  /** A ClickUp status is set directly — it can only fail when the list no longer has it. */
  async setStatus(c, remoteId, ref) {
    const task = await clickupRequest<CuTask>(c, { path: `/task/${encodeURIComponent(remoteId)}` })
    const list = await getList(c, task.list?.id ?? '')
    const needle = ref.trim().toLowerCase()
    const status = (list.statuses ?? []).find((s) => s.id === ref || s.status.trim().toLowerCase() === needle)
    if (!status) return { ok: false, reason: `status "${ref}" does not exist in list ${list.name}` }
    await clickupRequest(c, { method: 'PUT', path: `/task/${encodeURIComponent(remoteId)}`, body: { status: status.status } })
    return { ok: true }
  },

  async setPriority(c, remoteId, priority) {
    const n = Number(c.config[`priority${priority}`]?.trim() || DEFAULT_PRIORITY[priority])
    if (!(n >= 1 && n <= 4)) return { ok: true, skipped: true }
    try {
      await clickupRequest(c, { method: 'PUT', path: `/task/${encodeURIComponent(remoteId)}`, body: { priority: n } })
    } catch (err) {
      if (err instanceof TrackerError && err.code === 'clickup_rejected' && /priorit/i.test(err.message)) {
        return { ok: false, reason: 'the Priority ClickApp is off in this task\'s space' }
      }
      throw err
    }
    return { ok: true }
  },

  async addComment(c, remoteId, doc) {
    // never notify-all: a sync is not a person, and the task's watchers are told by ClickUp anyway
    const created = await clickupRequest<{ id: string | number }>(c, {
      method: 'POST',
      path: `/task/${encodeURIComponent(remoteId)}/comment`,
      body: { comment_text: docToCommentText(doc), notify_all: false },
    })
    return { commentId: String(created.id) }
  },

  async commentsSince(c, remoteId, since) {
    const from = Date.parse(since)
    const { comments } = await walkComments(c, remoteId, (x) => Number(x.date) < from)
    return comments.map(toComment)
  },

  async comment(c, remoteId, commentId) {
    let hit: CuComment | undefined
    const { exhausted } = await walkComments(c, remoteId, (x) => {
      if (String(x.id) === commentId) hit = x
      return hit !== undefined
    })
    if (hit) return toComment(hit)
    // "not in the newest hundred" is not "deleted" — saying so would mark a live comment as gone
    if (!exhausted) throw new TrackerError('clickup_comment_out_of_reach', 'That comment is older than the newest 100 on the task')
    return null
  },

  async statuses(c, target) {
    return ((await getList(c, target.listId)).statuses ?? []).map(statusOf)
  },

  webhook: {
    verify(c, headers, raw) {
      return verifyHmacSha256(raw, c.secrets.webhookSecret, headerOf(headers, 'x-signature'), { header: 'X-Signature' })
    },
    parse(_c, _headers, raw) {
      const body = parseJson(raw)
      const kind = String(body.event ?? '')
      const remoteId = typeof body.task_id === 'string' ? body.task_id : ''
      if (!remoteId) return []
      const item = Array.isArray(body.history_items) ? body.history_items[0] : undefined
      const eventId = `${body.webhook_id ?? 'hook'}:${item?.id ?? bodyDigest(raw)}`
      const actorId = item?.user?.id != null ? String(item.user.id) : null
      const base = { remoteId, actorId, eventId }
      const events: TrackerEvent[] = []
      if (['taskStatusUpdated', 'taskPriorityUpdated', 'taskUpdated', 'taskMoved'].includes(kind)) events.push({ kind: 'record.changed', ...base })
      else if (kind === 'taskDeleted') events.push({ kind: 'record.deleted', ...base })
      else if ((kind === 'taskCommentPosted' || kind === 'taskCommentUpdated') && item?.comment?.id != null) {
        events.push({ kind: 'comment.changed', commentId: String(item.comment.id), ...base })
      }
      return events
    },
    /**
     * CLICKUP.md §5 — the subscription is created through the API and the answer
     * carries the signing secret. Our previous webhook is deleted FIRST, so a
     * re-register (the fix for a suspended webhook) never leaves two delivering.
     */
    async register(c, url) {
      const teamId = await teamOf(c)
      const old = c.config.webhookId?.trim()
      if (old) await clickupRequest(c, { method: 'DELETE', path: `/webhook/${encodeURIComponent(old)}`, allowMissing: true }).catch(() => undefined)
      const res = await clickupRequest<{ id?: string; webhook?: { id?: string; secret?: string } }>(c, {
        method: 'POST',
        path: `/team/${teamId}/webhook`,
        body: { endpoint: url, events: WEBHOOK_EVENTS },
      })
      const secret = res.webhook?.secret
      const id = res.webhook?.id ?? res.id
      if (!secret || !id) throw new TrackerError('clickup_webhook_no_secret', 'ClickUp created the webhook but did not return a signing secret', 502)
      return { secrets: { webhookSecret: secret }, config: { webhookId: id } }
    },
  },

  /** Choose which URL field holds the case link on one list → the `caseLinkFields` config field. */
  async targetSettings(c, body) {
    const parsed = settingsSchema.safeParse(body)
    if (!parsed.success) throw new TrackerError('clickup_settings_invalid', parsed.error.issues.map((i) => i.message).join('; '))
    const list = await getList(c, parsed.data.listId)
    const all = parseCaseLinkFields(c.config.caseLinkFields)
    if (!parsed.data.caseLinkFieldId) delete all[list.id]
    else {
      const field = (await urlFields(c, list.id)).find((f) => f.id === parsed.data.caseLinkFieldId)
      if (!field) throw new TrackerError('clickup_field_unknown', `List "${list.name}" has no URL custom field with that id`)
      all[list.id] = field.id
    }
    return { caseLinkFields: JSON.stringify(all) }
  },
}
