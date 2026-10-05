import { z } from 'zod'
import { parseJson, verifyHmacSha256 } from '../hmac.js'
import {
  headerOf,
  TrackerError,
  type CaseRef,
  type PushResult,
  type RemoteComment,
  type RemoteRecord,
  type TrackerConn,
  type TrackerEvent,
  type TrackerProvider,
} from '../provider.js'
import { notionRequest } from './client.js'
import { batches, commentRichText, plainText, richText, toBlocks, RICH_TEXT_MAX } from './render.js'
import {
  CASE_LINK_NAME,
  ROLES,
  ROLE_TYPES,
  dataSourceName,
  findOption,
  normalizeId,
  parseRolesConfig,
  propertiesOf,
  resolveRoles,
  storedRolesSchema,
  selectOptions,
  statusOptions,
  validateRoles,
  type NotionDataSource,
  type ResolvedRoles,
  type StoredRoles,
} from './roles.js'

/**
 * NOTION.md §6.2 — the tracker contract over Notion's data-source API.
 *
 * A record is a ROW (a page) in a data source. Two things are different from Jira
 * and shape everything here: there are no fixed fields, so every read and write
 * goes through the property roles (roles.ts); and the integration sees only what
 * somebody shared with it, so "not found" nearly always means "not shared".
 */

export interface NotionTarget {
  dataSourceId: string
}

const targetSchema = z.object({
  dataSourceId: z
    .string()
    .transform((s, ctx) => {
      const id = normalizeId(s)
      if (!id) ctx.addIssue({ code: 'custom', message: 'a Notion data source id' })
      return id ?? ''
    }),
}) as unknown as z.ZodType<NotionTarget>

const settingsSchema = z.object({
  dataSourceId: z.string(),
  roles: storedRolesSchema,
})

/** how many data sources a plain search fans out over when nothing is configured */
const SEARCH_FANOUT = 5
const SEARCH_LIMIT = 20

// ─── shapes Notion answers with ──────────────────────────────────────────────

interface NotionPage {
  object?: string
  id: string
  url?: string
  last_edited_time?: string
  archived?: boolean
  in_trash?: boolean
  parent?: { type?: string; data_source_id?: string; database_id?: string }
  properties?: Record<string, { id: string; type: string; [k: string]: any }>
}

interface NotionList<T> {
  results?: T[]
  has_more?: boolean
  next_cursor?: string | null
}

const storedFor = (c: TrackerConn, dataSourceId: string): StoredRoles | undefined => parseRolesConfig(c.config.roles)[dataSourceId]

async function getDataSource(c: TrackerConn, dataSourceId: string): Promise<NotionDataSource> {
  const id = normalizeId(dataSourceId)
  if (!id) throw new TrackerError('notion_target_invalid', 'That is not a Notion data source id')
  const ds = await notionRequest<NotionDataSource | null>(c, { path: `/data_sources/${id}`, allow404: true })
  if (!ds || ds.in_trash || ds.archived) {
    throw new TrackerError(
      'notion_data_source_not_found',
      'Notion has no such database that this integration can see — share it with the integration (••• → Connections)',
      404,
    )
  }
  return ds
}

async function schemaOf(c: TrackerConn, dataSourceId: string): Promise<{ ds: NotionDataSource; roles: ResolvedRoles }> {
  const ds = await getDataSource(c, dataSourceId)
  return { ds, roles: resolveRoles(ds, storedFor(c, ds.id)) }
}

const propById = (page: NotionPage, id: string | undefined) => (id ? Object.values(page.properties ?? {}).find((p) => p.id === id) : undefined)

function toRecord(page: NotionPage, ds: NotionDataSource, roles: ResolvedRoles): RemoteRecord {
  const titleProp = Object.values(page.properties ?? {}).find((p) => p.type === 'title')
  const statusProp = propById(page, roles.props.status?.id)
  const statusValue = statusProp ? (statusProp[statusProp.type] as { id: string; name: string } | null) : null
  const status = statusValue ? statusOptions(roles).find((o) => o.id === statusValue.id) : undefined
  const priority = propById(page, roles.props.priority?.id)?.select as { id: string; name: string } | null | undefined
  const uid = propById(page, roles.props.key?.id)?.unique_id as { prefix?: string | null; number?: number | null } | undefined
  const people = propById(page, roles.props.assignee?.id)?.people as Array<{ name?: string }> | undefined
  return {
    remoteId: page.id,
    key: uid?.number != null ? (uid.prefix ? `${uid.prefix}-${uid.number}` : String(uid.number)) : null,
    title: plainText(titleProp?.title) || 'Untitled',
    url: page.url ?? `https://www.notion.so/${page.id.replace(/-/g, '')}`,
    status: statusValue ? { id: statusValue.id, name: statusValue.name, category: status?.category ?? 'todo' } : null,
    priority: priority ? { id: priority.id, name: priority.name } : null,
    assignee: people?.[0]?.name ?? null,
    container: { id: ds.id, name: dataSourceName(ds) },
    updatedAt: page.last_edited_time ?? null,
  }
}

/** A page id, or a notion.so link to a page → the dashed id. */
export function parsePageRef(ref: string): string {
  const s = ref.trim()
  const direct = normalizeId(s)
  if (direct) return direct
  let url: URL
  try {
    url = new URL(s)
  } catch {
    throw new TrackerError('notion_bad_ref', `"${s.slice(0, 80)}" is not a Notion page link or id`)
  }
  if (!/(^|\.)notion\.(so|site|com)$/.test(url.hostname)) {
    throw new TrackerError('notion_bad_ref', `That link is for ${url.hostname}, not Notion`)
  }
  // a row opened as a side peek carries the row in ?p= and the database in the path
  const candidates = [url.searchParams.get('p'), url.pathname.split('/').pop()?.match(/[0-9a-f]{32}$/i)?.[0]]
  for (const cand of candidates) {
    const id = cand ? normalizeId(cand) : null
    if (id) return id
  }
  throw new TrackerError('notion_bad_ref', 'That link does not name a Notion page')
}

async function getPage(c: TrackerConn, pageId: string): Promise<NotionPage> {
  const page = await notionRequest<NotionPage | null>(c, { path: `/pages/${pageId}`, allow404: true })
  if (!page || page.archived || page.in_trash) {
    throw new TrackerError('notion_page_not_found', 'Notion has no such row that this integration can see (deleted, or no longer shared)', 404)
  }
  return page
}

async function getRecord(c: TrackerConn, pageId: string): Promise<RemoteRecord> {
  const page = await getPage(c, pageId)
  if (page.parent?.type !== 'data_source_id' || !page.parent.data_source_id) {
    throw new TrackerError('notion_not_a_row', 'This page is not in a tracker database — only a row of a database can be linked')
  }
  const { ds, roles } = await schemaOf(c, page.parent.data_source_id)
  return toRecord(page, ds, roles)
}

async function listDataSources(c: TrackerConn, q: string | undefined, pageSize: number): Promise<NotionList<NotionDataSource>> {
  return notionRequest<NotionList<NotionDataSource>>(c, {
    method: 'POST',
    path: '/search',
    body: { ...(q?.trim() ? { query: q.trim() } : {}), filter: { property: 'object', value: 'data_source' }, page_size: pageSize },
  })
}

function describe(ds: NotionDataSource, roles: ResolvedRoles, stored: boolean) {
  const missing: string[] = []
  if (!roles.props.caseLink) missing.push('caseLink')
  return {
    dataSourceId: ds.id,
    name: dataSourceName(ds),
    url: ds.url ?? null,
    properties: propertiesOf(ds).map((p) => ({ id: p.id, name: p.name, type: p.type })),
    roleTypes: ROLE_TYPES,
    roles: Object.fromEntries(ROLES.map((r) => [r, roles.props[r] ? { id: roles.props[r]!.id, name: roles.props[r]!.name, type: roles.props[r]!.type } : null])),
    title: { id: roles.title.id, name: roles.title.name },
    /** true when somebody saved a choice for this data source; false = detected by convention */
    stored,
    problems: roles.problems,
    missing,
    /** a create needs the case-link column: it is the idempotency key and the way back */
    ready: missing.length === 0,
    caseLinkName: CASE_LINK_NAME,
    statusOptions: statusOptions(roles),
    doneOptions: roles.doneOptions,
    priorityOptions: selectOptions(roles.props.priority),
  }
}

function requireCaseLink(ds: NotionDataSource, roles: ResolvedRoles) {
  const p = roles.props.caseLink
  if (!p) {
    throw new TrackerError(
      'notion_case_link_missing',
      `"${dataSourceName(ds)}" has no URL property for the case link. Add one named "${CASE_LINK_NAME}" (the Create dialog can do it), ` +
        'or map an existing URL property: without it a retried create cannot find the row it already made.',
    )
  }
  return p
}

async function queryRows(c: TrackerConn, ds: NotionDataSource, roles: ResolvedRoles, body: Record<string, unknown>): Promise<RemoteRecord[]> {
  const res = await notionRequest<NotionList<NotionPage>>(c, { method: 'POST', path: `/data_sources/${ds.id}/query`, body })
  return (res.results ?? []).filter((p) => !p.archived && !p.in_trash).map((p) => toRecord(p, ds, roles))
}

/** Which data sources a search covers: the configured ones, else a few of what is shared. */
async function searchScope(c: TrackerConn): Promise<string[]> {
  const ids = new Set<string>()
  const dflt = normalizeId(c.config.defaultDataSourceId ?? '')
  if (dflt) ids.add(dflt)
  for (const id of Object.keys(parseRolesConfig(c.config.roles))) {
    const n = normalizeId(id)
    if (n) ids.add(n)
  }
  if (ids.size > 0) return [...ids].slice(0, SEARCH_FANOUT)
  const shared = await listDataSources(c, undefined, SEARCH_FANOUT)
  return (shared.results ?? []).map((d) => d.id)
}

interface NotionComment {
  id: string
  created_time?: string
  last_edited_time?: string
  created_by?: { id?: string; name?: string | null }
  rich_text?: unknown
}

const toComment = (x: NotionComment): RemoteComment => ({
  id: x.id,
  authorId: x.created_by?.id ?? '',
  // a name needs the "user information" capability; without it the id is all Notion says
  authorName: x.created_by?.name ?? 'Notion user',
  body: plainText(x.rich_text),
  createdAt: x.created_time ?? '',
  updatedAt: x.last_edited_time ?? x.created_time ?? '',
})

async function listComments(c: TrackerConn, pageId: string): Promise<NotionComment[]> {
  try {
    const res = await notionRequest<NotionList<NotionComment>>(c, { path: '/comments', query: { block_id: pageId, page_size: 100 } })
    return res.results ?? []
  } catch (err) {
    // "Read comments" is off: Test already names it. Here it means no comments, not a failed sweep.
    if (err instanceof TrackerError && err.code === 'notion_forbidden') return []
    throw err
  }
}

/** The row, its data source and the resolved roles — what every property write needs. */
async function rowContext(c: TrackerConn, pageId: string) {
  const page = await getPage(c, pageId)
  if (page.parent?.type !== 'data_source_id' || !page.parent.data_source_id) {
    throw new TrackerError('notion_not_a_row', 'This page is no longer a row of a database')
  }
  return { page, ...(await schemaOf(c, page.parent.data_source_id)) }
}

async function setSelect(c: TrackerConn, pageId: string, prop: { name: string; type: string }, optionName: string): Promise<PushResult> {
  await notionRequest(c, { method: 'PATCH', path: `/pages/${pageId}`, body: { properties: { [prop.name]: { [prop.type]: { name: optionName } } } } })
  return { ok: true }
}

export const notionProvider: TrackerProvider<NotionTarget> = {
  kind: 'notion',
  label: 'Notion',
  targetSchema,

  async test(c) {
    const me = await notionRequest<{ id: string; name?: string | null; bot?: { workspace_name?: string | null } }>(c, { path: '/users/me' })
    const shared = await listDataSources(c, undefined, 100)
    const n = (shared.results ?? []).length
    const count = shared.has_more ? `${n}+` : String(n)

    // Comment sync silently doing nothing would be worse than naming the missing
    // capability now. The probe needs a page, so it only runs when one is shared.
    let comments = ''
    const pages = await notionRequest<NotionList<{ id: string }>>(c, {
      method: 'POST',
      path: '/search',
      body: { filter: { property: 'object', value: 'page' }, page_size: 1 },
    })
    const probe = pages.results?.[0]?.id
    if (probe) {
      try {
        await notionRequest(c, { path: '/comments', query: { block_id: probe, page_size: 1 } })
      } catch (err) {
        if (err instanceof TrackerError && err.code === 'notion_forbidden') {
          comments = ' · the "Read comments" capability is off, so comments will not sync'
        } else if (!(err instanceof TrackerError)) throw err
      }
    }

    const where = me.bot?.workspace_name ? `Notion workspace "${me.bot.workspace_name}"` : 'Notion'
    const who = me.name ? ` as ${me.name}` : ''
    return {
      botActorId: me.id,
      summary:
        n > 0
          ? `${where}${who} · can see ${count} database${n === 1 ? '' : 's'}${comments}`
          : `${where}${who}, but nothing has been shared with this integration yet${comments}`,
    }
  },

  async listTargets(c, q) {
    const res = await listDataSources(c, q, 50)
    return (res.results ?? [])
      .filter((d) => !d.in_trash && !d.archived)
      .map((d) => ({
        id: d.id,
        name: dataSourceName(d),
        hint: propertiesOf(d).some((p) => p.type === 'url') ? undefined : 'no URL property yet',
      }))
  },

  async describeTarget(c, partial) {
    if (!partial.dataSourceId) throw new TrackerError('notion_target_incomplete', 'Pick a database first')
    const { ds, roles } = await schemaOf(c, partial.dataSourceId)
    return describe(ds, roles, storedFor(c, ds.id) !== undefined)
  },

  defaultTarget(c) {
    const id = normalizeId(c.config.defaultDataSourceId ?? '')
    return id ? { dataSourceId: id } : null
  },

  async create(c, target, draft) {
    const { ds, roles } = await schemaOf(c, target.dataSourceId)
    const caseLink = requireCaseLink(ds, roles)
    const number = `SUP-${draft.caseRef.caseNumber}`
    const title = draft.title.replace(/\s+/g, ' ').trim().slice(0, RICH_TEXT_MAX) || `Case ${number}`

    // Keyed by NAME: we read the schema a moment ago, and a name is what every
    // version of the pages API accepts.
    const properties: Record<string, unknown> = {
      [roles.title.name]: { title: richText([{ type: 'text', text: title }]) },
      [caseLink.name]: { url: draft.caseRef.caseUrl },
    }
    // A select is only written when the option EXISTS: Notion would otherwise mint
    // a new option, and a tracker's vocabulary is not ours to extend.
    const priority = findOption(selectOptions(roles.props.priority), c.config[`priority${draft.priority}`])
    if (priority && roles.props.priority) properties[roles.props.priority.name] = { select: { name: priority.name } }
    const severity = findOption(selectOptions(roles.props.severity), draft.severity)
    if (severity && roles.props.severity) properties[roles.props.severity.name] = { select: { name: severity.name } }
    if (roles.props.opened) properties[roles.props.opened.name] = { date: { start: draft.openedAt } }
    if (roles.props.caseNumber) properties[roles.props.caseNumber.name] = { rich_text: richText([{ type: 'text', text: number }]) }

    const [first = [], ...rest] = batches(toBlocks(draft.body))
    const created = await notionRequest<NotionPage>(c, {
      method: 'POST',
      path: '/pages',
      body: { parent: { type: 'data_source_id', data_source_id: ds.id }, properties, children: first },
    })
    // The row exists from here on. A failed append costs body text, never the
    // record: throwing now would make the engine report a create that happened.
    for (const children of rest) {
      try {
        await notionRequest(c, { method: 'PATCH', path: `/blocks/${created.id}/children`, body: { children } })
      } catch {
        break
      }
    }
    return toRecord(await getPage(c, created.id), ds, roles)
  },

  async findCreatedFor(c, target, ref: CaseRef) {
    const { ds, roles } = await schemaOf(c, target.dataSourceId)
    const caseLink = requireCaseLink(ds, roles)
    const rows = await queryRows(c, ds, roles, {
      filter: { property: caseLink.name, url: { equals: ref.caseUrl } },
      sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
      page_size: 1,
    })
    return rows[0] ?? null
  },

  async resolve(c, ref) {
    return getRecord(c, parsePageRef(ref))
  },

  async search(c, q, opts) {
    const query = q.trim()
    if (opts.advanced) {
      if (!query) throw new TrackerError('notion_filter_required', 'Type a Notion filter (JSON)')
      const dflt = normalizeId(c.config.defaultDataSourceId ?? '')
      if (!dflt) throw new TrackerError('notion_filter_scope', 'A raw filter runs against the default database — set one on the connector')
      let filter: unknown
      try {
        filter = JSON.parse(query)
      } catch {
        throw new TrackerError('notion_filter_invalid', 'The filter is not valid JSON')
      }
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        throw new TrackerError('notion_filter_invalid', 'A Notion filter is a JSON object, e.g. {"property":"Status","status":{"equals":"Done"}}')
      }
      const { ds, roles } = await schemaOf(c, dflt)
      return queryRows(c, ds, roles, { filter, page_size: SEARCH_LIMIT })
    }

    // a pasted id or link is a lookup, not a search
    if (normalizeId(query) || /^https?:\/\//.test(query)) {
      try {
        return [await getRecord(c, parsePageRef(query))]
      } catch (err) {
        if (err instanceof TrackerError) return []
        throw err
      }
    }

    const out: RemoteRecord[] = []
    for (const id of await searchScope(c)) {
      let schema: Awaited<ReturnType<typeof schemaOf>>
      try {
        schema = await schemaOf(c, id)
      } catch (err) {
        // one database unshared since it was configured must not hide the others
        if (err instanceof TrackerError && err.statusCode === 404) continue
        throw err
      }
      out.push(
        ...(await queryRows(c, schema.ds, schema.roles, {
          ...(query ? { filter: { property: 'title', title: { contains: query } } } : {}),
          sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
          page_size: SEARCH_LIMIT,
        })),
      )
    }
    return out.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, SEARCH_LIMIT)
  },

  get: getRecord,

  // ── two-way ───────────────────────────────────────────────────────────────

  /** a comment does not move a page's `last_edited_time`, so reconcile sweeps comments on their own */
  commentsTouchRecord: false,

  async whoami(c) {
    return (await notionRequest<{ id: string }>(c, { path: '/users/me' })).id
  },

  async changedSince(c, records, since) {
    const wanted = new Set(records.map((r) => r.remoteId))
    const out: RemoteRecord[] = []
    for (const containerId of new Set(records.map((r) => r.containerId).filter(Boolean))) {
      let schema: Awaited<ReturnType<typeof schemaOf>>
      try {
        schema = await schemaOf(c, containerId)
      } catch (err) {
        if (err instanceof TrackerError && err.statusCode === 404) continue
        throw err
      }
      const rows = await queryRows(c, schema.ds, schema.roles, {
        filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } },
        sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
        page_size: 100,
      })
      out.push(...rows.filter((r) => wanted.has(r.remoteId)))
    }
    return out
  },

  async setStatus(c, remoteId, ref) {
    const { ds, roles } = await rowContext(c, remoteId)
    const prop = roles.props.status
    if (!prop) return { ok: false, reason: `no status property is mapped on ${dataSourceName(ds)}` }
    const option = findOption(statusOptions(roles), ref)
    // never minted: a status that vanished since the mapping was made is said, not recreated
    if (!option) return { ok: false, reason: `status "${ref}" no longer exists on ${dataSourceName(ds)}` }
    return setSelect(c, remoteId, prop, option.name)
  },

  async setPriority(c, remoteId, priority) {
    const ref = c.config[`priority${priority}`]?.trim()
    if (!ref) return { ok: true, skipped: true }
    const { ds, roles } = await rowContext(c, remoteId)
    const prop = roles.props.priority
    if (!prop) return { ok: true, skipped: true }
    const option = findOption(selectOptions(prop), ref)
    if (!option) return { ok: false, reason: `"${ref}" is not an option of ${prop.name} on ${dataSourceName(ds)}` }
    return setSelect(c, remoteId, prop, option.name)
  },

  async addComment(c, remoteId, doc) {
    const created = await notionRequest<{ id: string }>(c, {
      method: 'POST',
      path: '/comments',
      body: { parent: { page_id: remoteId }, rich_text: commentRichText(doc) },
    })
    return { commentId: created.id }
  },

  async commentsSince(c, remoteId, since) {
    const from = Date.parse(since)
    return (await listComments(c, remoteId)).map(toComment).filter((x) => Date.parse(x.updatedAt) >= from)
  },

  async comment(c, remoteId, commentId) {
    const hit = (await listComments(c, remoteId)).find((x) => x.id === commentId)
    return hit ? toComment(hit) : null
  },

  async statuses(c, target) {
    return statusOptions((await schemaOf(c, target.dataSourceId)).roles)
  },

  webhook: {
    /**
     * NOTION.md §6.4 — on subscription Notion posts `{ verification_token }`,
     * unsigned. It is accepted ONLY while the connector has no secret yet: after
     * that an unsigned body claiming to be a handshake is just an unsigned body.
     */
    handshake(c, raw) {
      if (c.secrets.webhookSecret) return null
      let body: Record<string, any>
      try {
        body = parseJson(raw)
      } catch {
        return null
      }
      const token = body.verification_token
      if (typeof token !== 'string' || !token || Object.keys(body).length !== 1) return null
      return { secrets: { webhookSecret: token }, show: token }
    },
    verify(c, headers, raw) {
      return verifyHmacSha256(raw, c.secrets.webhookSecret, headerOf(headers, 'x-notion-signature'), { header: 'X-Notion-Signature', prefix: 'sha256=' })
    },
    parse(_c, _headers, raw) {
      const body = parseJson(raw)
      const type = String(body.type ?? '')
      const eventId = String(body.id ?? '')
      const entityId = typeof body.entity?.id === 'string' ? body.entity.id : ''
      if (!eventId || !entityId) return []
      const actorId = typeof body.authors?.[0]?.id === 'string' ? body.authors[0].id : null
      const events: TrackerEvent[] = []
      if (type === 'page.properties_updated' || type === 'page.moved' || type === 'page.undeleted') {
        events.push({ kind: 'record.changed', remoteId: entityId, actorId, eventId })
      } else if (type === 'page.deleted') {
        events.push({ kind: 'record.deleted', remoteId: entityId, actorId, eventId })
      } else if (/^comment\.(created|updated|deleted)$/.test(type) && typeof body.data?.page_id === 'string') {
        events.push({ kind: 'comment.changed', remoteId: body.data.page_id, commentId: entityId, actorId, eventId })
      }
      return events
    },
  },

  /** NOTION.md §6.1 — add the "Ibrahim case" URL property. Visible, one click, reversible in Notion. */
  async prepareTarget(c, partial) {
    if (!partial.dataSourceId) throw new TrackerError('notion_target_incomplete', 'Pick a database first')
    const before = await schemaOf(c, partial.dataSourceId)
    if (!before.roles.props.caseLink) {
      const clash = propertiesOf(before.ds).find((p) => p.name.trim().toLowerCase() === CASE_LINK_NAME.toLowerCase())
      if (clash) {
        throw new TrackerError(
          'notion_case_link_clash',
          `"${dataSourceName(before.ds)}" already has a property named "${clash.name}", but it is a ${clash.type} property, not a URL`,
        )
      }
      await notionRequest(c, {
        method: 'PATCH',
        path: `/data_sources/${before.ds.id}`,
        body: { properties: { [CASE_LINK_NAME]: { url: {} } } },
      })
    }
    const { ds, roles } = await schemaOf(c, partial.dataSourceId)
    return describe(ds, roles, storedFor(c, ds.id) !== undefined)
  },

  /** Save which property plays which role on one data source → the `roles` config field. */
  async targetSettings(c, body) {
    const parsed = settingsSchema.safeParse(body)
    if (!parsed.success) throw new TrackerError('notion_roles_invalid', parsed.error.issues.map((i) => i.message).join('; '))
    const ds = await getDataSource(c, parsed.data.dataSourceId)
    const all = parseRolesConfig(c.config.roles)
    all[ds.id] = validateRoles(ds, parsed.data.roles)
    return { roles: JSON.stringify(all) }
  },
}
