import { z } from 'zod'
import { bodyDigest, parseJson, verifyHmacSha256 } from '../hmac.js'
import {
  headerOf,
  TrackerError,
  type CaseRef,
  type RecordDraft,
  type RemoteComment,
  type RemoteRecord,
  type StatusCategory,
  type TrackerConn,
  type TrackerEvent,
  type TrackerProvider,
} from '../provider.js'
import { dialectOf, jiraRequest } from './client.js'
import { adfToText, toAdf, toWiki } from './render.js'

/**
 * JIRA.md §4 — the tracker contract over Jira Cloud (REST v3) and Data Center (v2).
 *
 * The dialect differences that matter are three: the body format (ADF vs wiki
 * markup, in render.ts), the search route (`/search/jql` vs `/search`) and the
 * response key createmeta uses (`issueTypes`/`fields` vs `values`). Everything
 * else is the same request on a different version prefix.
 */

export interface JiraTarget {
  projectKey: string
  issueTypeId: string
}

const targetSchema = z.object({
  projectKey: z
    .string()
    .trim()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'a Jira project key')
    .transform((k) => k.toUpperCase()),
  issueTypeId: z.string().regex(/^\d{1,20}$/, 'a Jira issue type id'),
})

/** fields the engine fills itself, so a create dialog never asks for them */
const ENGINE_FIELDS = new Set(['summary', 'project', 'issuetype', 'description', 'labels', 'priority', 'reporter'])

const ISSUE_FIELDS = ['summary', 'status', 'priority', 'assignee', 'project', 'updated']

/** labels are the Cloud- and DC-portable idempotency handle (§7.5) */
export const caseLabel = (caseId: string) => `ibrahim-case-${caseId}`

// ─── shapes Jira answers with ────────────────────────────────────────────────

interface JiraIssue {
  id: string
  key: string
  fields: {
    summary?: string
    status?: { id: string; name: string; statusCategory?: { key?: string } } | null
    priority?: { id: string; name: string } | null
    assignee?: { displayName?: string } | null
    project?: { id: string; key: string; name: string } | null
    updated?: string | null
  }
}

interface CreateMetaField {
  fieldId?: string
  key?: string
  name: string
  required: boolean
  hasDefaultValue?: boolean
  schema?: { type?: string; items?: string; custom?: string }
  allowedValues?: Array<{ id: string; name?: string; value?: string }>
}

/** What a create dialog renders for one required field the engine does not fill. */
export interface JiraFieldSpec {
  id: string
  name: string
  kind: 'string' | 'textarea' | 'number' | 'date' | 'option' | 'options' | 'unsupported'
  allowedValues?: Array<{ id: string; name: string }>
}

const CATEGORY: Record<string, StatusCategory> = { new: 'todo', indeterminate: 'in_progress', done: 'done' }

function toRecord(c: TrackerConn, issue: JiraIssue): RemoteRecord {
  const { siteUrl } = dialectOf(c)
  const f = issue.fields ?? {}
  return {
    remoteId: String(issue.id),
    key: issue.key ?? null,
    title: f.summary ?? '',
    url: `${siteUrl}/browse/${issue.key}`,
    status: f.status
      ? { id: String(f.status.id), name: f.status.name, category: CATEGORY[f.status.statusCategory?.key ?? ''] ?? 'todo' }
      : null,
    priority: f.priority ? { id: String(f.priority.id), name: f.priority.name } : null,
    assignee: f.assignee?.displayName ?? null,
    container: f.project
      ? { id: f.project.key, name: f.project.name }
      : { id: issue.key.split('-')[0] ?? '', name: issue.key.split('-')[0] ?? '' },
    updatedAt: f.updated ?? null,
  }
}

function fieldKind(f: CreateMetaField): JiraFieldSpec['kind'] {
  const type = f.schema?.type
  if (type === 'string') return f.schema?.custom?.endsWith(':textarea') ? 'textarea' : 'string'
  if (type === 'number') return 'number'
  if (type === 'date') return 'date'
  if (type === 'option' && f.allowedValues?.length) return 'option'
  if (type === 'array' && ['option', 'component', 'version'].includes(f.schema?.items ?? '') && f.allowedValues?.length) {
    return 'options'
  }
  return 'unsupported'
}

const fieldIdOf = (f: CreateMetaField) => f.fieldId ?? f.key ?? ''

async function createMetaFields(c: TrackerConn, t: JiraTarget): Promise<CreateMetaField[]> {
  const body = await jiraRequest<{ fields?: CreateMetaField[]; values?: CreateMetaField[] }>(c, {
    path: `/issue/createmeta/${encodeURIComponent(t.projectKey)}/issuetypes/${encodeURIComponent(t.issueTypeId)}`,
    query: { maxResults: 200 },
  })
  return body.fields ?? body.values ?? []
}

/** Required fields Jira will refuse a create without, minus the ones the engine fills. */
export function requiredFieldSpecs(fields: CreateMetaField[]): JiraFieldSpec[] {
  return fields
    .filter((f) => f.required && !f.hasDefaultValue && !ENGINE_FIELDS.has(fieldIdOf(f)))
    .map((f) => ({
      id: fieldIdOf(f),
      name: f.name,
      kind: fieldKind(f),
      allowedValues: f.allowedValues?.map((v) => ({ id: String(v.id), name: v.name ?? v.value ?? String(v.id) })),
    }))
}

/**
 * Turn a dialog's answer into the value Jira's field type wants. Refuses rather
 * than guesses: an option that is not one of the allowed values is a typo, and
 * Jira would only refuse it later with a less useful message.
 */
export function coerceFieldValue(spec: JiraFieldSpec, raw: unknown, cloud: boolean): unknown {
  const bad = (why: string) => new TrackerError('jira_field_invalid', `"${spec.name}": ${why}`)
  switch (spec.kind) {
    case 'string':
      if (typeof raw !== 'string' || !raw.trim()) throw bad('a value is required')
      return raw
    case 'textarea':
      if (typeof raw !== 'string' || !raw.trim()) throw bad('a value is required')
      // a v3 rich-text field takes ADF, not a string
      return cloud ? toAdf({ blocks: [{ type: 'paragraph', content: [{ type: 'text', text: raw }] }] }) : raw
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n)) throw bad('must be a number')
      return n
    }
    case 'date':
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw bad('must be a date (YYYY-MM-DD)')
      return raw
    case 'option': {
      const id = String(raw ?? '')
      if (!spec.allowedValues?.some((v) => v.id === id)) throw bad('pick one of the allowed values')
      return { id }
    }
    case 'options': {
      const ids = (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean)
      if (!ids.length) throw bad('pick at least one value')
      for (const id of ids) if (!spec.allowedValues?.some((v) => v.id === id)) throw bad('pick from the allowed values')
      return ids.map((id) => ({ id }))
    }
    case 'unsupported':
      throw new TrackerError(
        'jira_field_unsupported',
        `Jira requires "${spec.name}" for this issue type, and Ibrahim cannot fill that kind of field. ` +
          'Give it a default value in Jira, or pick another issue type.',
      )
  }
}

/** JQL string literal — backslash and double quote are the only characters that need escaping. */
export const jqlString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/

/** A key, numeric id or browse URL → what to GET. Refuses a URL for a different site. */
export function parseIssueRef(siteUrl: string, ref: string): string {
  const s = ref.trim()
  if (ISSUE_KEY.test(s)) return s.toUpperCase()
  if (/^\d{1,20}$/.test(s)) return s
  let url: URL
  try {
    url = new URL(s)
  } catch {
    throw new TrackerError('jira_bad_ref', `"${s}" is not a Jira issue key (OPS-12), id or link`)
  }
  if (url.host !== new URL(siteUrl).host) {
    throw new TrackerError('jira_other_site', `That link is for ${url.host}, but this connector is ${new URL(siteUrl).host}`)
  }
  const fromPath = url.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/)?.[1]
  const fromQuery = url.searchParams.get('selectedIssue')
  const key = fromPath ?? fromQuery
  if (!key || !ISSUE_KEY.test(key)) throw new TrackerError('jira_bad_ref', 'That link does not name a Jira issue')
  return key.toUpperCase()
}

async function searchJql(c: TrackerConn, jql: string, max: number): Promise<JiraIssue[]> {
  const { cloud } = dialectOf(c)
  // Cloud retired POST /search in favour of /search/jql; Data Center only has /search
  const body = await jiraRequest<{ issues?: JiraIssue[] }>(c, {
    method: 'POST',
    path: cloud ? '/search/jql' : '/search',
    body: { jql, fields: ISSUE_FIELDS, maxResults: max },
  })
  return body.issues ?? []
}

async function getIssue(c: TrackerConn, idOrKey: string): Promise<RemoteRecord> {
  const issue = await jiraRequest<JiraIssue | null>(c, {
    path: `/issue/${encodeURIComponent(idOrKey)}`,
    query: { fields: ISSUE_FIELDS.join(',') },
    allow404: true,
  })
  if (!issue) throw new TrackerError('jira_issue_not_found', `Jira has no issue ${idOrKey} that this account can see`, 404)
  return toRecord(c, issue)
}

interface JiraComment {
  id: string
  author?: { accountId?: string; key?: string; name?: string; displayName?: string }
  body?: unknown
  created?: string
  updated?: string
}

const actorOf = (u: { accountId?: string; key?: string; name?: string } | null | undefined): string | null =>
  u?.accountId ?? u?.key ?? u?.name ?? null

function toComment(c: TrackerConn, x: JiraComment): RemoteComment {
  return {
    id: String(x.id),
    authorId: actorOf(x.author) ?? '',
    authorName: x.author?.displayName ?? x.author?.name ?? '',
    // v3 answers ADF, v2 the wiki source — both land as text, never as markup
    body: dialectOf(c).cloud ? adfToText(x.body) : String(x.body ?? ''),
    createdAt: x.created ?? '',
    updatedAt: x.updated ?? x.created ?? '',
  }
}

const sameStatus = (s: { id: string; name: string }, ref: string) => s.id === ref || s.name.trim().toLowerCase() === ref.trim().toLowerCase()

export const jiraProvider: TrackerProvider<JiraTarget> = {
  kind: 'jira',
  label: 'Jira',
  targetSchema,

  async test(c) {
    const d = dialectOf(c)
    const info = await jiraRequest<{ deploymentType?: string; version?: string; serverTitle?: string }>(c, { path: '/serverInfo' })
    const answeredCloud = info.deploymentType === 'Cloud'
    if (answeredCloud !== d.cloud) {
      throw new TrackerError(
        'jira_wrong_deployment',
        `This site answered as Jira ${answeredCloud ? 'Cloud' : `${info.deploymentType ?? 'Data Center'} ${info.version ?? ''}`.trim()}` +
          ` — switch the connector to ${answeredCloud ? 'Cloud' : 'Data Center'}`,
      )
    }
    const me = await jiraRequest<{ accountId?: string; key?: string; name?: string; displayName?: string }>(c, { path: '/myself' })
    const botActorId = (d.cloud ? me.accountId : (me.key ?? me.name)) ?? ''
    let projects: number
    if (d.cloud) {
      const page = await jiraRequest<{ total?: number; values?: unknown[] }>(c, { path: '/project/search', query: { maxResults: 1 } })
      projects = page.total ?? page.values?.length ?? 0
    } else {
      projects = (await jiraRequest<unknown[]>(c, { path: '/project' })).length
    }
    const flavour = d.cloud ? 'Jira Cloud' : `Jira ${info.deploymentType ?? 'Data Center'} ${info.version ?? ''}`.trim()
    const who = me.displayName ?? me.name ?? 'this account'
    return {
      botActorId,
      summary:
        projects > 0
          ? `${flavour} as ${who} · ${projects} project${projects === 1 ? '' : 's'} visible`
          : `${flavour} as ${who}, but this account cannot see any project yet`,
    }
  },

  async listTargets(c, q) {
    const d = dialectOf(c)
    if (d.cloud) {
      const page = await jiraRequest<{ values?: Array<{ key: string; name: string }> }>(c, {
        path: '/project/search',
        query: { maxResults: 50, orderBy: 'name', query: q?.trim() || undefined },
      })
      return (page.values ?? []).map((p) => ({ id: p.key, name: p.name, hint: p.key }))
    }
    const all = await jiraRequest<Array<{ key: string; name: string }>>(c, { path: '/project' })
    const needle = q?.trim().toLowerCase()
    return all
      .filter((p) => !needle || p.key.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 50)
      .map((p) => ({ id: p.key, name: p.name, hint: p.key }))
  },

  /**
   * `{ projectKey }` → the project's issue types and the site's priorities;
   * `{ projectKey, issueTypeId }` → also the required fields the dialog must ask.
   */
  async describeTarget(c, partial) {
    const projectKey = partial.projectKey?.trim().toUpperCase()
    if (!projectKey) throw new TrackerError('jira_target_incomplete', 'Pick a project first')
    const types = await jiraRequest<{
      issueTypes?: Array<{ id: string; name: string; subtask?: boolean }>
      values?: Array<{ id: string; name: string; subtask?: boolean }>
    }>(c, { path: `/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`, query: { maxResults: 100 } })
    const issueTypes = (types.issueTypes ?? types.values ?? [])
      // a sub-task needs a parent issue; the engine creates top-level records
      .filter((t) => !t.subtask)
      .map((t) => ({ id: String(t.id), name: t.name }))

    let requiredFields: JiraFieldSpec[] | null = null
    if (partial.issueTypeId) {
      const parsed = targetSchema.parse({ projectKey, issueTypeId: partial.issueTypeId })
      requiredFields = requiredFieldSpecs(await createMetaFields(c, parsed))
    }
    return { projectKey, issueTypes, requiredFields }
  },

  defaultTarget(c) {
    const parsed = targetSchema.safeParse({ projectKey: c.config.defaultProjectKey, issueTypeId: c.config.defaultIssueTypeId })
    return parsed.success ? parsed.data : null
  },

  async create(c, target, draft) {
    const d = dialectOf(c)
    // What the create SCREEN offers decides what we may send: Jira refuses a field
    // that is not on it ("cannot be set"), so priority/labels/description are only
    // sent when present, and required fields are checked here, before Jira refuses.
    const meta = await createMetaFields(c, target)
    const onScreen = new Set(meta.map(fieldIdOf))
    const fields: Record<string, unknown> = {
      project: { key: target.projectKey },
      issuetype: { id: target.issueTypeId },
      // Jira caps a summary at 255 characters
      summary: draft.title.replace(/\s+/g, ' ').trim().slice(0, 255) || `Case SUP-${draft.caseRef.caseNumber}`,
    }
    if (onScreen.has('description')) fields.description = d.cloud ? toAdf(draft.body) : toWiki(draft.body)
    if (onScreen.has('labels')) fields.labels = ['ibrahim', caseLabel(draft.caseRef.caseId)]
    const priorityId = c.config[`priority${draft.priority}`]
    if (priorityId && onScreen.has('priority')) fields.priority = { id: priorityId }

    for (const spec of requiredFieldSpecs(meta)) {
      fields[spec.id] = coerceFieldValue(spec, draft.fields[spec.id], d.cloud)
    }

    const created = await jiraRequest<{ id: string; key: string }>(c, { method: 'POST', path: '/issue', body: { fields } })
    // Best effort: the property makes the issue findable from Jira's side ("which
    // case is this?") but a site that disallows properties must not cost the create.
    await jiraRequest(c, {
      method: 'PUT',
      path: `/issue/${created.id}/properties/ibrahim`,
      body: { caseId: draft.caseRef.caseId, caseNumber: draft.caseRef.caseNumber, caseUrl: draft.caseRef.caseUrl },
    }).catch(() => undefined)
    return getIssue(c, created.id)
  },

  async findCreatedFor(c, target, ref: CaseRef) {
    const issues = await searchJql(
      c,
      `project = ${jqlString(target.projectKey)} AND labels = ${jqlString(caseLabel(ref.caseId))} ORDER BY created ASC`,
      1,
    )
    return issues[0] ? toRecord(c, issues[0]) : null
  },

  async resolve(c, ref) {
    return getIssue(c, parseIssueRef(dialectOf(c).siteUrl, ref))
  },

  async search(c, q, opts) {
    const query = q.trim()
    let jql: string
    if (opts.advanced) {
      if (!query) throw new TrackerError('jira_jql_required', 'Type a JQL query')
      jql = query
    } else if (ISSUE_KEY.test(query)) {
      jql = `key = ${jqlString(query.toUpperCase())}`
    } else if (query) {
      jql = `text ~ ${jqlString(query)} ORDER BY updated DESC`
    } else {
      // Cloud's /search/jql refuses an unbounded query, and "recent" is the useful default anyway
      jql = 'updated >= -30d ORDER BY updated DESC'
    }
    try {
      return (await searchJql(c, jql, 20)).map((i) => toRecord(c, i))
    } catch (err) {
      // `key = "OPS-999"` for an issue that does not exist is a 400, not an empty result
      if (err instanceof TrackerError && err.code === 'jira_rejected' && ISSUE_KEY.test(query) && !opts.advanced) return []
      throw err
    }
  },

  get: getIssue,

  // ── two-way ───────────────────────────────────────────────────────────────

  commentsTouchRecord: true,

  async whoami(c) {
    const me = await jiraRequest<{ accountId?: string; key?: string; name?: string }>(c, { path: '/myself' })
    return (dialectOf(c).cloud ? me.accountId : (me.key ?? me.name)) ?? ''
  },

  async changedSince(c, records, since) {
    const ids = records.map((r) => r.remoteId).filter((id) => /^\d{1,20}$/.test(id))
    if (ids.length === 0) return []
    // A relative window, not a timestamp: JQL reads an absolute date in the
    // ACCOUNT's timezone, which we do not know. Minutes ago is the same everywhere.
    const minutes = Math.max(1, Math.ceil((Date.now() - Date.parse(since)) / 60_000) + 1)
    const out: RemoteRecord[] = []
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100)
      const issues = await searchJql(c, `id in (${batch.join(',')}) AND updated >= -${minutes}m`, 100)
      out.push(...issues.map((x) => toRecord(c, x)))
    }
    return out
  },

  /**
   * A Jira status is reached through a TRANSITION, and only the ones the workflow
   * offers from here exist. One hop or nothing: guessing a multi-hop path would
   * walk an issue through states nobody asked for.
   */
  async setStatus(c, remoteId, ref) {
    const current = (await getIssue(c, remoteId)).status
    if (current && sameStatus(current, ref)) return { ok: true }
    const { transitions = [] } = await jiraRequest<{ transitions?: Array<{ id: string; name: string; to?: { id: string; name: string } }> }>(c, {
      path: `/issue/${encodeURIComponent(remoteId)}/transitions`,
    })
    const hop = transitions.find((t) => t.to && sameStatus({ id: String(t.to.id), name: t.to.name }, ref))
    if (!hop) {
      const offered = transitions.map((t) => t.to?.name).filter(Boolean).join(', ') || 'none'
      return { ok: false, reason: `the workflow has no transition to "${ref}" from "${current?.name ?? 'its status'}" (available: ${offered})` }
    }
    // a transition screen with a required field refuses here — the engine reports Jira's own words
    await jiraRequest(c, { method: 'POST', path: `/issue/${encodeURIComponent(remoteId)}/transitions`, body: { transition: { id: hop.id } } })
    return { ok: true }
  },

  async setPriority(c, remoteId, priority) {
    const id = c.config[`priority${priority}`]?.trim()
    if (!id) return { ok: true, skipped: true }
    await jiraRequest(c, { method: 'PUT', path: `/issue/${encodeURIComponent(remoteId)}`, body: { fields: { priority: { id } } } })
    return { ok: true }
  },

  async addComment(c, remoteId, doc) {
    const created = await jiraRequest<{ id: string }>(c, {
      method: 'POST',
      path: `/issue/${encodeURIComponent(remoteId)}/comment`,
      body: { body: dialectOf(c).cloud ? toAdf(doc) : toWiki(doc) },
    })
    return { commentId: String(created.id) }
  },

  async commentsSince(c, remoteId, since) {
    const { comments = [] } = await jiraRequest<{ comments?: JiraComment[] }>(c, {
      path: `/issue/${encodeURIComponent(remoteId)}/comment`,
      query: { orderBy: '-created', maxResults: 50 },
    })
    const from = Date.parse(since)
    return comments.map((x) => toComment(c, x)).filter((x) => Date.parse(x.updatedAt) >= from)
  },

  async comment(c, remoteId, commentId) {
    const x = await jiraRequest<JiraComment | null>(c, {
      path: `/issue/${encodeURIComponent(remoteId)}/comment/${encodeURIComponent(commentId)}`,
      allow404: true,
    })
    return x ? toComment(c, x) : null
  },

  async statuses(c, target) {
    const types = await jiraRequest<Array<{ id: string; statuses?: Array<{ id: string; name: string; statusCategory?: { key?: string } }> }>>(c, {
      path: `/project/${encodeURIComponent(target.projectKey)}/statuses`,
    })
    const forType = types.filter((t) => String(t.id) === target.issueTypeId)
    const seen = new Map<string, { id: string; name: string; category: StatusCategory }>()
    for (const t of forType.length ? forType : types) {
      for (const s of t.statuses ?? []) {
        seen.set(String(s.id), { id: String(s.id), name: s.name, category: CATEGORY[s.statusCategory?.key ?? ''] ?? 'todo' })
      }
    }
    return [...seen.values()]
  },

  webhook: {
    /** `X-Hub-Signature: sha256=<hex>` — sent when the webhook was created with a secret */
    verify(c, headers, raw) {
      return verifyHmacSha256(raw, c.secrets.webhookSecret, headerOf(headers, 'x-hub-signature'), { header: 'X-Hub-Signature', prefix: 'sha256=' })
    },
    parse(_c, headers, raw) {
      const body = parseJson(raw)
      const kind = String(body.webhookEvent ?? '')
      const remoteId = body.issue?.id != null ? String(body.issue.id) : ''
      if (!remoteId) return []
      const eventId = headerOf(headers, 'x-atlassian-webhook-identifier') ?? bodyDigest(raw)
      const actorId = actorOf(body.user) ?? actorOf(body.comment?.updateAuthor) ?? actorOf(body.comment?.author)
      const base = { remoteId, actorId, eventId }
      const events: TrackerEvent[] = []
      if (kind === 'jira:issue_updated') events.push({ kind: 'record.changed', ...base })
      else if (kind === 'jira:issue_deleted') events.push({ kind: 'record.deleted', ...base })
      else if (/^comment_(created|updated|deleted)$/.test(kind) && body.comment?.id != null) {
        events.push({ kind: 'comment.changed', commentId: String(body.comment.id), ...base })
      }
      return events
    },
  },
}
