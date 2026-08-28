import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appDomainsExt } from '../../db/schema/applications.js'
import { domains } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { cfFetch, cfGet, invalidateAccountCache } from './client.js'
import type { CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C1 — DNS records.
 *
 * The one thing this file does beyond CRUD is refuse to let the DNS screen
 * silently break an app. The shipped app-domain path (`applications/domains.ts`)
 * publishes a record into the same zone and remembers its id, and two edits here
 * would quietly undo it:
 *
 *   - deleting that record orphans `app_domains_ext.recordId`, so the app still
 *     believes its domain is published;
 *   - turning the orange cloud on makes Cloudflare terminate TLS, and the
 *     ACME HTTP-01 challenge cert-manager is waiting on never reaches the origin.
 *
 * Both are refused with a 409 that names the app. The proxy one can be overridden
 * deliberately; the delete cannot — removing the domain belongs to the app screen.
 */

// ---- record shape ------------------------------------------------------------------------------

/**
 * Types editable here. Deliberately not the full Cloudflare list: SRV, CAA, TLSA
 * and friends carry a structured `data` object rather than a string `content`, and
 * a half-built editor for them would corrupt records. They still LIST (read-only,
 * flagged `editable: false`) so the table never hides what a zone contains.
 */
export const EDITABLE_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS'] as const
export type EditableRecordType = (typeof EDITABLE_RECORD_TYPES)[number]

export interface CfDnsRecord {
  id: string
  type: string
  name: string
  content: string
  /** 1 = automatic. Cloudflare forces 1 on proxied records. */
  ttl: number
  proxied: boolean
  /** whether Cloudflare CAN proxy this type at all (A / AAAA / CNAME) */
  proxiable: boolean
  priority: number | null
  comment: string | null
  tags: string[]
  createdOn: string | null
  modifiedOn: string | null
  /** false for types this API will not write — the row renders read-only */
  editable: boolean
  /** set when the platform published this record for an application domain */
  managedBy: { appId: string; domainId: string; domain: string; acmeState: string } | null
}

interface RawDnsRecord {
  id: string
  type: string
  name: string
  content?: string
  ttl?: number
  proxied?: boolean
  proxiable?: boolean
  priority?: number
  comment?: string | null
  tags?: string[]
  created_on?: string
  modified_on?: string
}

function normalizeRecord(raw: RawDnsRecord, managed: ManagedMap): CfDnsRecord {
  return {
    id: raw.id,
    type: raw.type,
    name: raw.name,
    content: raw.content ?? '',
    ttl: raw.ttl ?? 1,
    proxied: raw.proxied ?? false,
    proxiable: raw.proxiable ?? false,
    priority: raw.priority ?? null,
    comment: raw.comment ?? null,
    tags: raw.tags ?? [],
    createdOn: raw.created_on ?? null,
    modifiedOn: raw.modified_on ?? null,
    editable: (EDITABLE_RECORD_TYPES as readonly string[]).includes(raw.type),
    managedBy: managed.get(raw.id) ?? null,
  }
}

// ---- platform ownership ------------------------------------------------------------------------

type ManagedMap = Map<string, NonNullable<CfDnsRecord['managedBy']>>

/**
 * Records in this zone that the platform published for an app domain, by record id.
 * One query per listing — the join is against our own tables, not Cloudflare.
 */
async function managedRecords(workspaceId: string, zoneId: string): Promise<ManagedMap> {
  const rows = await db
    .select({
      recordId: appDomainsExt.recordId,
      appId: appDomainsExt.appId,
      domainId: appDomainsExt.domainId,
      acmeState: appDomainsExt.acmeState,
      domain: domains.domain,
    })
    .from(appDomainsExt)
    .innerJoin(domains, eq(domains.id, appDomainsExt.domainId))
    .where(
      and(
        eq(appDomainsExt.workspaceId, workspaceId),
        eq(appDomainsExt.zoneId, zoneId),
        isNotNull(appDomainsExt.recordId),
      ),
    )

  const map: ManagedMap = new Map()
  for (const row of rows) {
    if (!row.recordId) continue
    map.set(row.recordId, {
      appId: row.appId,
      domainId: row.domainId,
      domain: row.domain,
      acmeState: row.acmeState,
    })
  }
  return map
}

/** The managed entry for one record, or null. Used by the write guards. */
async function managedRecord(
  workspaceId: string,
  zoneId: string,
  recordId: string,
): Promise<NonNullable<CfDnsRecord['managedBy']> | null> {
  return (await managedRecords(workspaceId, zoneId)).get(recordId) ?? null
}

// ---- list --------------------------------------------------------------------------------------

export interface ListDnsArgs {
  page?: number
  perPage?: number
  type?: string
  name?: string
  search?: string
  refresh?: boolean
}

export interface DnsPage {
  items: CfDnsRecord[]
  page: number
  perPage: number
  total: number
  totalPages: number
}

export async function listDnsRecords(
  ref: CloudflareAccountRef,
  zoneId: string,
  args: ListDnsArgs = {},
): Promise<DnsPage> {
  const page = args.page ?? 1
  const perPage = args.perPage ?? 50
  const query = new URLSearchParams({ page: String(page), per_page: String(perPage) })
  if (args.type) query.set('type', args.type)
  if (args.name) query.set('name', args.name)
  // Cloudflare's `search` matches name OR content, which is what a filter box means
  if (args.search) query.set('search', args.search)

  const [res, managed] = await Promise.all([
    cfGet<RawDnsRecord[]>(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/dns_records?${query}`, {
      refresh: args.refresh,
    }),
    managedRecords(ref.row.workspaceId, zoneId),
  ])

  return {
    items: (res.result ?? []).map((r) => normalizeRecord(r, managed)),
    page: res.info?.page ?? page,
    perPage: res.info?.perPage ?? perPage,
    total: res.info?.total ?? res.result?.length ?? 0,
    totalPages: res.info?.totalPages ?? 1,
  }
}

// ---- write -------------------------------------------------------------------------------------

export interface DnsWriteInput {
  type: EditableRecordType
  name: string
  content: string
  ttl?: number
  proxied?: boolean
  priority?: number
  comment?: string
}

/** Cloudflare rejects a proxied record with an explicit TTL; make that our problem, not the user's. */
function ttlFor(input: { ttl?: number; proxied?: boolean }): number {
  if (input.proxied) return 1
  return input.ttl ?? 1
}

function payload(input: DnsWriteInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: input.type,
    name: input.name,
    content: input.content,
    ttl: ttlFor(input),
    proxied: input.proxied ?? false,
  }
  if (input.type === 'MX') body.priority = input.priority ?? 10
  if (input.comment !== undefined) body.comment = input.comment
  return body
}

export async function createDnsRecord(
  ref: CloudflareAccountRef,
  zoneId: string,
  input: DnsWriteInput,
): Promise<CfDnsRecord> {
  const res = await cfFetch<RawDnsRecord>(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
    method: 'POST',
    body: payload(input),
  })
  await invalidateAccountCache(ref.ctx.accountId)
  return normalizeRecord(res.result, new Map())
}

export interface DnsPatchInput extends Partial<DnsWriteInput> {
  /** proceed even though proxying this record will break its app's certificate renewal */
  acknowledgeProxyBreaksAcme?: boolean
}

export async function updateDnsRecord(
  ref: CloudflareAccountRef,
  zoneId: string,
  recordId: string,
  input: DnsPatchInput,
): Promise<CfDnsRecord> {
  const managed = await managedRecord(ref.row.workspaceId, zoneId, recordId)

  // The one edit that breaks something invisible: an orange-cloud record makes
  // Cloudflare answer the ACME HTTP-01 challenge instead of the origin, so
  // cert-manager's renewal silently stops working weeks later.
  if (
    managed &&
    input.proxied === true &&
    !input.acknowledgeProxyBreaksAcme &&
    managed.acmeState !== 'unsupported' &&
    managed.acmeState !== 'none'
  ) {
    throw errors.conflict(
      'record_managed_by_app',
      'Proxying this record stops the HTTP-01 challenge reaching the origin, so the certificate will fail to renew. Re-send with acknowledgeProxyBreaksAcme to proceed anyway.',
      { appId: managed.appId, domainId: managed.domainId, acmeState: managed.acmeState },
    )
  }

  const body: Record<string, unknown> = {}
  if (input.type !== undefined) body.type = input.type
  if (input.name !== undefined) body.name = input.name
  if (input.content !== undefined) body.content = input.content
  if (input.proxied !== undefined) body.proxied = input.proxied
  if (input.ttl !== undefined || input.proxied !== undefined) body.ttl = ttlFor(input)
  if (input.priority !== undefined) body.priority = input.priority
  if (input.comment !== undefined) body.comment = input.comment

  const res = await cfFetch<RawDnsRecord>(
    ref.ctx,
    `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
    { method: 'PATCH', body },
  )
  await invalidateAccountCache(ref.ctx.accountId)
  return normalizeRecord(res.result, managed ? new Map([[recordId, managed]]) : new Map())
}

export async function deleteDnsRecord(
  ref: CloudflareAccountRef,
  zoneId: string,
  recordId: string,
): Promise<void> {
  const managed = await managedRecord(ref.row.workspaceId, zoneId, recordId)
  if (managed) {
    // Not overridable: deleting it here leaves the app pointing at a record that
    // no longer exists, and the app screen is where a domain is removed.
    throw errors.conflict(
      'record_managed_by_app',
      'This record was published for an application domain. Remove the domain from the app instead — deleting it here would leave the app pointing at nothing.',
      { appId: managed.appId, domainId: managed.domainId },
    )
  }

  await cfFetch(ref.ctx, `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`, {
    method: 'DELETE',
  })
  await invalidateAccountCache(ref.ctx.accountId)
}
