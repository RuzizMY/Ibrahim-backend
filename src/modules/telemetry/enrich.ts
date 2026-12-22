import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { infraNodes } from '../../db/schema/infra.js'
import type { LogDocument, TraceDocument } from './schemas.js'

/**
 * PLAN_7 T5 — Docker container names.
 *
 * A json-file log line knows the container's ID (it is in the path) and nothing else.
 * The name and image live in the agent's heartbeat, which is already stored on the
 * node row — so this joins the two rather than asking Fluent Bit to talk to the
 * docker socket, which is the agent's socket and not something to share.
 *
 * It runs in the QUEUE WORKER, never in the HTTP ingest path: a database read per
 * request is exactly what the queue exists to keep out of the door. Per batch it is at
 * most one read per node per `TTL_MS`, and a miss costs the line its name, not its
 * existence — an unnamed container is still searchable by id.
 */

const TTL_MS = 60_000
/** Nodes remembered at once. A fleet larger than this simply re-reads more often. */
const MAX_NODES = 500

interface ContainerInfo {
  name?: string
  image?: string
}

interface CacheEntry {
  at: number
  byId: Map<string, ContainerInfo>
}

const cache = new Map<string, CacheEntry>()

export function clearContainerCache(): void {
  cache.clear()
}

/** The agent stores 12-char ids; a log path carries the full 64. Index both. */
function indexContainers(raw: unknown): Map<string, ContainerInfo> {
  const byId = new Map<string, ContainerInfo>()
  if (!Array.isArray(raw)) return byId
  for (const entry of raw as Array<Record<string, unknown>>) {
    const id = typeof entry.id === 'string' ? entry.id : null
    if (!id) continue
    const info: ContainerInfo = {
      ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
      ...(typeof entry.image === 'string' && entry.image ? { image: entry.image } : {}),
    }
    if (!info.name && !info.image) continue
    byId.set(id, info)
    byId.set(id.slice(0, 12), info)
  }
  return byId
}

async function loadNodes(nodeIds: string[]): Promise<void> {
  const now = Date.now()
  const stale = nodeIds.filter((id) => {
    const entry = cache.get(id)
    return !entry || now - entry.at >= TTL_MS
  })
  if (stale.length === 0) return
  const rows = await db
    .select({ id: infraNodes.id, containers: infraNodes.containers })
    .from(infraNodes)
    .where(stale.length === 1 ? eq(infraNodes.id, stale[0]!) : inArray(infraNodes.id, stale))
  if (cache.size + rows.length > MAX_NODES) cache.clear()
  for (const id of stale) {
    const row = rows.find((r) => r.id === id)
    // a node with no heartbeat yet is cached as empty: re-reading it per batch would
    // cost more than the names are worth until its agent reports
    cache.set(id, { at: now, byId: indexContainers(row?.containers) })
  }
}

/**
 * Fill `container.name` / `container.image` from the node's last heartbeat. Mutates
 * in place and never throws: an unreachable database costs a facet, not a batch.
 */
export async function enrichContainerNames(docs: LogDocument[]): Promise<void> {
  const pending: Array<{ doc: LogDocument; nodeId: string; containerId: string }> = []
  for (const doc of docs) {
    if (doc['container.name'] && doc['container.image']) continue
    const containerId = doc.attributes?.['container.id']
    if (typeof containerId !== 'string' || !doc.nodeId) continue
    pending.push({ doc, nodeId: doc.nodeId, containerId })
  }
  if (pending.length === 0) return

  try {
    await loadNodes([...new Set(pending.map((p) => p.nodeId))])
  } catch {
    return
  }

  for (const { doc, nodeId, containerId } of pending) {
    const byId = cache.get(nodeId)?.byId
    const info = byId?.get(containerId) ?? byId?.get(containerId.slice(0, 12))
    if (!info) continue
    if (!doc['container.name'] && info.name) doc['container.name'] = info.name
    if (!doc['container.image'] && info.image) doc['container.image'] = info.image
  }
}

// ---- application identity (PLAN_6 × PLAN_7) --------------------------------------------------

/**
 * Bind a record to the Application it came out of.
 *
 * A workload the platform deployed is stamped at deploy time — OTLP resource
 * attributes everywhere, pod labels on kubernetes — so most records arrive with
 * `appId` already set and this does nothing. The case it exists for is the plain
 * stdout line off a docker host: json-file logs carry no labels and no resource
 * block, so the only thing that identifies them is the container name, which is
 * the app slug because our deploy script names it that.
 *
 * Slug match, workspace-scoped, never overwriting an id the record already carries.
 * A miss costs the line its application facet, not its existence.
 */
const APP_TTL_MS = 60_000
/** Workspaces cached at once, same reasoning as MAX_NODES above. */
const MAX_WORKSPACES = 200

const appCache = new Map<string, { at: number; bySlug: Map<string, string> }>()

export function clearApplicationCache(): void {
  appCache.clear()
}

async function loadApplications(workspaceId: string): Promise<Map<string, string> | null> {
  const cached = appCache.get(workspaceId)
  if (cached && Date.now() - cached.at < APP_TTL_MS) return cached.bySlug
  const rows = await db
    .select({ id: applications.id, slug: applications.slug })
    .from(applications)
    .where(and(eq(applications.workspaceId, workspaceId), isNull(applications.archivedAt)))
    .limit(1000)
  if (appCache.size >= MAX_WORKSPACES) appCache.clear()
  const bySlug = new Map(rows.map((row) => [row.slug, row.id]))
  appCache.set(workspaceId, { at: Date.now(), bySlug })
  return bySlug
}

/** The names a record can be recognised by, most specific first. */
function candidateNames(doc: LogDocument | TraceDocument): string[] {
  return [doc['service.name'], doc['k8s.container.name'], doc['container.name']].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
}

export async function enrichApplicationIdentity(
  workspaceId: string,
  docs: Array<LogDocument | TraceDocument>,
): Promise<void> {
  const pending = docs.filter((doc) => !doc.appId && candidateNames(doc).length > 0)
  if (pending.length === 0) return

  let bySlug: Map<string, string> | null
  try {
    bySlug = await loadApplications(workspaceId)
  } catch {
    return
  }
  if (!bySlug || bySlug.size === 0) return

  for (const doc of pending) {
    for (const name of candidateNames(doc)) {
      const appId = bySlug.get(name)
      if (!appId) continue
      doc.appId = appId
      // the slug is also what the app reports as `service.name`, so a docker line
      // that only had a container name now joins the same service as its spans
      doc['service.name'] ??= name
      break
    }
  }
}
