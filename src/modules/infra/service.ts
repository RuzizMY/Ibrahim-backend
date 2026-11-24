import { createHash, randomBytes } from 'node:crypto'
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraFleetTokens, infraNodes } from '../../db/schema/infra.js'
import { publishTokenRevocation } from '../telemetry/token-cache.js'
import { telemetryReader, telemetryWriter, type Row } from '../../telemetry-store/index.js'
import { errors } from '../../lib/errors.js'
import { registerCountProvider } from '../overview/registry.js'
import { RANGES, type RangeKey } from '../observe/schemas.js'
import type { CloudInfo, ContainerStat, HostReport, NodeMetricKey, ProcessStat } from './schemas.js'
import { markAgentLink, noteHeartbeat } from './agent-events.js'

export type InfraNodeRow = typeof infraNodes.$inferSelect
export type InfraFleetTokenRow = typeof infraFleetTokens.$inferSelect

/** downsampling ceiling for node timeseries (mirrors observe §11.2) */
const MAX_BUCKETS = 200
const DEFAULT_STEP_S = 60

export const JOIN_TOKEN_PREFIX = 'ibrjoin_'
export const AGENT_TOKEN_PREFIX = 'ibragent_'
/** Distinct prefix so `registerAgent` can route on the credential rather than probing
 *  two tables for every enrollment, and so a leaked token is identifiable on sight. */
export const FLEET_TOKEN_PREFIX = 'ibrfleet_'

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')
const newToken = (prefix: string): string => prefix + randomBytes(32).toString('base64url')

const round = (n: number, dp = 4): number => {
  const f = 10 ** dp
  return Math.round(n * f) / f
}

export async function loadNode(workspaceId: string, id: string): Promise<InfraNodeRow> {
  const [row] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.id, id), eq(infraNodes.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('node', id)
  return row
}

/** Resolve an enrolled node by its long-lived agent token (metric ingest / command auth). */
export async function nodeByAgentToken(token: string): Promise<InfraNodeRow | null> {
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return null
  const [row] = await db
    .select()
    .from(infraNodes)
    .where(eq(infraNodes.agentTokenHash, hashToken(token)))
    .limit(1)
  return row ?? null
}

export function mintJoinToken(): { token: string; hash: string } {
  const token = newToken(JOIN_TOKEN_PREFIX)
  return { token, hash: hashToken(token) }
}

export function mintFleetToken(): { token: string; hash: string } {
  const token = newToken(FLEET_TOKEN_PREFIX)
  return { token, hash: hashToken(token) }
}

export interface EnrollmentHints {
  /** `resource['host.name']` off the register payload — the fleet dedupe key. */
  hostName?: string | null
  /** docs/BARE_HOST.md B0 — the address the agent called from (`req.ip`), stored on the node */
  publicAddress?: string | null
}

export interface EnrollmentResult {
  node: InfraNodeRow
  agentToken: string
  /** true when a fleet token minted this row rather than reclaiming an existing one */
  created: boolean
}

/**
 * §14.1 enrollment. Two credentials reach this, and the prefix decides which:
 *
 *   ibrjoin_   one-time, bound to a node row somebody already created (shipped path)
 *   ibrfleet_  reusable, mints the node row itself (fleet path)
 *
 * The join-token branch is untouched: re-registering with a still-valid join token
 * rotates the agent token, and once consumed the node needs a fresh one.
 */
export async function registerAgent(
  joinToken: string,
  agentVersion: string,
  hints: EnrollmentHints = {},
): Promise<EnrollmentResult | null> {
  if (joinToken.startsWith(FLEET_TOKEN_PREFIX)) return registerViaFleetToken(joinToken, agentVersion, hints)
  const agentToken = newToken(AGENT_TOKEN_PREFIX)
  // docs/BARE_HOST.md B0 (ported from the public edition) — consume in ONE conditional
  // UPDATE. Looking the row up and then writing it let two agents racing on one pasted
  // token both pass the lookup and both walk away with an agent token; the WHERE is now
  // the single-use check, and the expiry is read by the database clock so an expired
  // token is the same "no row" as a wrong one.
  const [updated] = await db
    .update(infraNodes)
    .set({
      agentTokenHash: hashToken(agentToken),
      joinTokenHash: null,
      joinTokenExpiresAt: null,
      agentVersion,
      ...(hints.publicAddress ? { publicAddress: hints.publicAddress } : {}),
    })
    .where(
      and(
        eq(infraNodes.joinTokenHash, hashToken(joinToken)),
        or(isNull(infraNodes.joinTokenExpiresAt), gt(infraNodes.joinTokenExpiresAt, sql`now()`)),
      ),
    )
    .returning()
  // P1: a re-enrollment replaces the agent token; the old one must stop resolving now
  if (updated) await publishTokenRevocation({ nodeId: updated.id })
  return updated ? { node: updated, agentToken, created: false } : null
}

/** Resolve a live fleet token: unrevoked, unexpired, budget remaining. */
export async function loadUsableFleetToken(token: string): Promise<InfraFleetTokenRow | null> {
  if (!token.startsWith(FLEET_TOKEN_PREFIX)) return null
  const [row] = await db.select().from(infraFleetTokens).where(eq(infraFleetTokens.tokenHash, hashToken(token))).limit(1)
  if (!row || row.revokedAt) return null
  if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) return null
  return row
}

/**
 * Fleet enrollment. The host names itself (`host.name` from the agent's own
 * `selfResource()`), so a shipped agent needs no change to use this.
 *
 * A returning host RECLAIMS its row instead of creating a second one — a wiped state
 * file, a re-imaged instance or a restarted container would otherwise leave a graveyard
 * of offline duplicates and quietly drain `maxUses`. Reclaim therefore costs no use;
 * only a genuinely new host does.
 */
async function registerViaFleetToken(
  token: string,
  agentVersion: string,
  hints: EnrollmentHints,
): Promise<EnrollmentResult | null> {
  const fleet = await loadUsableFleetToken(token)
  if (!fleet) return null

  const name = (hints.hostName ?? '').trim().slice(0, 200) || `node-${randomBytes(4).toString('hex')}`
  const agentToken = newToken(AGENT_TOKEN_PREFIX)

  // Reclaim first, so a flapping agent never touches the budget.
  const [existing] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.workspaceId, fleet.workspaceId), eq(infraNodes.fleetTokenId, fleet.id), eq(infraNodes.name, name)))
    .limit(1)
  if (existing) {
    const [updated] = await db
      .update(infraNodes)
      .set({ agentTokenHash: hashToken(agentToken), joinTokenHash: null, agentVersion })
      .where(eq(infraNodes.id, existing.id))
      .returning()
    if (!updated) return null
    await publishTokenRevocation({ nodeId: updated.id })
    await db.update(infraFleetTokens).set({ lastUsedAt: new Date().toISOString() }).where(eq(infraFleetTokens.id, fleet.id))
    return { node: updated, agentToken, created: false }
  }

  // Claim a use before inserting. The conditional UPDATE is what makes `maxUses` hold
  // when a whole autoscaling group boots at once — checking then inserting would let
  // every concurrent registration read the same under-budget count and pass.
  const now = new Date().toISOString()
  const [claimed] = await db
    .update(infraFleetTokens)
    .set({ uses: sql`${infraFleetTokens.uses} + 1`, lastUsedAt: now })
    .where(
      and(
        eq(infraFleetTokens.id, fleet.id),
        isNull(infraFleetTokens.revokedAt),
        or(isNull(infraFleetTokens.expiresAt), gt(infraFleetTokens.expiresAt, now)),
        or(isNull(infraFleetTokens.maxUses), lt(infraFleetTokens.uses, infraFleetTokens.maxUses)),
      ),
    )
    .returning({ id: infraFleetTokens.id })
  if (!claimed) return null

  const [row] = await db
    .insert(infraNodes)
    .values({
      workspaceId: fleet.workspaceId,
      name,
      roleTags: fleet.roleTags,
      fleetTokenId: fleet.id,
      agentTokenHash: hashToken(agentToken),
      agentVersion,
      createdBy: fleet.createdBy,
    })
    // Two agents racing on one hostname lose the reclaim lookup above and both land
    // here; the unique index collapses them onto one row rather than 500-ing the
    // second. It over-counts one use, which is the cheap side of that trade.
    .onConflictDoUpdate({
      target: [infraNodes.workspaceId, infraNodes.fleetTokenId, infraNodes.name],
      set: { agentTokenHash: hashToken(agentToken), agentVersion },
    })
    .returning()
  if (!row) return null
  // the conflict branch may have replaced a racing agent's token on this row
  await publishTokenRevocation({ nodeId: row.id })
  return { node: row, agentToken, created: true }
}

// ---- status ------------------------------------------------------------------------

/** Effective status for reads: a fresh heartbeat honours the agent-reported value;
 *  a stale one is `offline` regardless of the last persisted status (§14.1). */
export function effectiveStatus(row: InfraNodeRow): InfraNodeRow['status'] {
  if (!row.lastSeenAt) return 'offline'
  if (Date.now() - Date.parse(row.lastSeenAt) > config.INFRA_HEARTBEAT_TIMEOUT_MS) return 'offline'
  return row.status === 'offline' ? 'online' : row.status
}

/** Sweep persists `offline` for nodes past the heartbeat timeout (overview count + list). */
export async function sweepStaleNodes(): Promise<number> {
  const cutoff = new Date(Date.now() - config.INFRA_HEARTBEAT_TIMEOUT_MS).toISOString()
  const res = await db
    .update(infraNodes)
    .set({ status: 'offline' })
    .where(and(sql`${infraNodes.status} <> 'offline'`, lt(infraNodes.lastSeenAt, cutoff)))
    .returning({ id: infraNodes.id, workspaceId: infraNodes.workspaceId, lastSeenAt: infraNodes.lastSeenAt })
  // O7: the heartbeat timeout is the disconnect every agent has, socket or not. A socket
  // close that already marked the link down makes this a no-op — one event per outage.
  for (const row of res) {
    await markAgentLink(row, 'down', 'heartbeat_timeout', { lastSeenAt: row.lastSeenAt })
  }
  return res.length
}

// ---- agent ingest ------------------------------------------------------------------

/** Persist a heartbeat: latest containers + status + lastSeenAt on the node row. */
export async function applyHeartbeat(
  node: InfraNodeRow,
  status: InfraNodeRow['status'],
  containers: ContainerStat[],
  agentVersion?: string,
  host?: HostReport,
  processes?: ProcessStat[],
): Promise<void> {
  // O7: the row as it was — the node object a socket holds was loaded at its handshake, so
  // diffing against it would compare this heartbeat with one from hours ago
  const [prev] = await db
    .select({ lastSeenAt: infraNodes.lastSeenAt, host: infraNodes.host, containers: infraNodes.containers })
    .from(infraNodes)
    .where(eq(infraNodes.id, node.id))
    .limit(1)
  await db
    .update(infraNodes)
    .set({
      // DATADOG_IMPLT_2 O5: a node mid-upgrade stays `upgrading` while it still reports the
      // version it had — the old process keeps heartbeating until it hands over — and flips
      // back to what the agent says the moment a different version reports in. A rollout
      // that sees the upgrade fail puts it back itself (rollouts.ts releaseNodeStatus).
      status: sql`case when ${infraNodes.status} = 'upgrading' and ${infraNodes.agentVersion} is not distinct from coalesce(${agentVersion ?? null}::text, ${infraNodes.agentVersion}) then ${infraNodes.status} else ${status} end`,
      lastSeenAt: new Date().toISOString(),
      containers,
      ...(agentVersion ? { agentVersion } : {}),
      // absent means "this agent does not report capacity", not "the host has none":
      // writing undefined through would blank a report an older agent version left
      // behind on a downgrade
      ...(host ? { host } : {}),
      ...(processes ? { processes } : {}),
    })
    .where(eq(infraNodes.id, node.id))
  noteHeartbeat(
    node,
    prev
      ? { lastSeenAt: prev.lastSeenAt, host: (prev.host as HostReport | null) ?? null, containers: (prev.containers as ContainerStat[] | null) ?? null }
      : null,
    { host, containers },
  )
}

/** Bulk-write node metric points to the shared metric datastream (serviceId = node id). */
export async function writeNodeMetrics(node: InfraNodeRow, metrics: Partial<Record<NodeMetricKey, number>>): Promise<void> {
  const ts = new Date().toISOString()
  const docs = Object.entries(metrics)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([metric, value]) => ({ '@timestamp': ts, workspaceId: node.workspaceId, serviceId: node.id, metric, value, labels: { kind: 'node' } }))
  if (docs.length === 0) return
  const res = await telemetryWriter.write('metrics', docs, { visible: true })
  if (res.failed > 0) {
    throw new Error(`node metric bulk write failed: ${res.firstError ?? 'unknown'}`)
  }
}

// ---- timeseries --------------------------------------------------------------------

export interface SeriesPoint {
  time: string
  value: number
}

export async function getNodeMetricSeries(
  workspaceId: string,
  nodeId: string,
  metric: NodeMetricKey,
  range: RangeKey,
  step?: number,
): Promise<{ points: SeriesPoint[]; step: number }> {
  const windowMs = RANGES[range]
  const now = Date.now()
  const from = now - windowMs
  const minStep = Math.ceil(windowMs / MAX_BUCKETS / 1000)
  const effStep = Math.max(step ?? DEFAULT_STEP_S, minStep)

  let rows: Row[] = []
  try {
    ;({ rows } = await telemetryReader.aggregate(
      {
        signal: 'metrics',
        workspaceId,
        filters: [
          { field: 'serviceId', op: 'eq', value: nodeId },
          { field: 'metric', op: 'eq', value: metric },
        ],
        from: new Date(from).toISOString(),
        to: new Date(now).toISOString(),
      },
      {
        by: [{ kind: 'time', every: `${effStep}s`, bounds: { min: from, max: now } }],
        measures: { v: { fn: 'avg', field: 'value' } },
      },
    ))
  } catch {
    rows = [] // ES unreachable degrades to empty (NFR 7.3)
  }

  const points = rows.map((b): SeriesPoint => ({
    time: b.bucketAsString ?? new Date(b.bucket!).toISOString(),
    value: round((b.values.v as number | null) ?? 0),
  }))
  return { points, step: effStep }
}

/**
 * Most recent point for one node metric (PLAN_2 P5 pressure input). Returns null
 * when nothing landed inside `withinMs` or ES is unreachable — the shedding
 * controller must treat "I cannot read the metric" as "do nothing", never as a
 * zero. Actuating on a monitoring outage is how one outage becomes two.
 */
export async function latestNodeMetric(
  workspaceId: string,
  nodeId: string,
  metric: NodeMetricKey,
  withinMs = 5 * 60_000,
): Promise<SeriesPoint | null> {
  try {
    const res = await telemetryReader.search(
      {
        signal: 'metrics',
        workspaceId,
        filters: [
          { field: 'serviceId', op: 'eq', value: nodeId },
          { field: 'metric', op: 'eq', value: metric },
        ],
        from: new Date(Date.now() - withinMs).toISOString(),
      },
      { limit: 1, sorts: [{ field: '@timestamp', direction: 'desc' }] },
    )
    const hit = res.items[0]?.source as { '@timestamp': string; value: number } | undefined
    if (!hit || typeof hit.value !== 'number') return null
    return { time: hit['@timestamp'], value: round(hit.value) }
  } catch {
    return null
  }
}

// ---- cost --------------------------------------------------------------------------

export interface NodeCost {
  nodeId: string
  name: string
  hourlyCostUsd: number
  uptimeHours: number
  estimatedCostUsd: number
}

export interface CostReport {
  range: RangeKey
  totalUsd: number
  nodes: NodeCost[]
  /** nodes excluded from the estimate for want of cloud.hourlyCostUsd (§14.1 task 4) */
  excluded: Array<{ nodeId: string; name: string; reason: string }>
}

const UPTIME_BUCKETS = 60

/** Fraction of the range the node reported metrics, × range hours. */
async function nodeUptimeHours(workspaceId: string, nodeId: string, range: RangeKey): Promise<number> {
  const windowMs = RANGES[range]
  const now = Date.now()
  const from = now - windowMs
  const interval = Math.max(1, Math.floor(windowMs / UPTIME_BUCKETS / 1000))
  try {
    const { rows: buckets } = await telemetryReader.aggregate(
      {
        signal: 'metrics',
        workspaceId,
        filters: [{ field: 'serviceId', op: 'eq', value: nodeId }],
        from: new Date(from).toISOString(),
        to: new Date(now).toISOString(),
      },
      { by: [{ kind: 'time', every: `${interval}s`, bounds: { min: from, max: now } }], measures: {} },
    )
    if (buckets.length === 0) return 0
    const present = buckets.filter((b) => b.count > 0).length
    return round((present / buckets.length) * (windowMs / 3_600_000), 4)
  } catch {
    return 0
  }
}

export async function estimateCost(workspaceId: string, range: RangeKey): Promise<CostReport> {
  const rows = await db.select().from(infraNodes).where(eq(infraNodes.workspaceId, workspaceId))
  const nodes: NodeCost[] = []
  const excluded: CostReport['excluded'] = []
  let totalUsd = 0
  for (const row of rows) {
    const cloud = row.cloud as CloudInfo | null
    if (!cloud || typeof cloud.hourlyCostUsd !== 'number') {
      excluded.push({ nodeId: row.id, name: row.name, reason: 'no cloud.hourlyCostUsd' })
      continue
    }
    const uptimeHours = await nodeUptimeHours(workspaceId, row.id, range)
    const estimatedCostUsd = round(cloud.hourlyCostUsd * uptimeHours, 4)
    totalUsd += estimatedCostUsd
    nodes.push({ nodeId: row.id, name: row.name, hourlyCostUsd: cloud.hourlyCostUsd, uptimeHours, estimatedCostUsd })
  }
  return { range, totalUsd: round(totalUsd, 4), nodes, excluded }
}

// ---- §19 overview count -------------------------------------------------------------

registerCountProvider('nodesOffline', async (workspaceId) => {
  const [res] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(infraNodes)
    .where(and(eq(infraNodes.workspaceId, workspaceId), eq(infraNodes.status, 'offline')))
  return res?.count ?? 0
})
