import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { config, telemetryIngestUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { emitEvent } from '../../events/index.js'
import { telemetryCollectors } from '../../db/schema/telemetry.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { canonicalJson } from '../infra/protocol.js'
import type { HostReport } from '../infra/schemas.js'
import { versionAtLeast } from '../infra/releases.js'
import type { InfraNodeRow } from '../infra/service.js'
import { renderFluentBit, type RenderTarget } from './render/fluentbit.js'
import { renderOtelCol } from './render/otelcol.js'
import { PIPELINE_FILE, PIPELINE_LOGS_CAPABILITY, renderPipeline } from './render/pipeline.js'
import {
  collectorConfigSchema,
  type CollectorConfig,
  type CollectorReport,
  type LogSource,
  type OtlpConfig,
  type TelemetryPlatform,
} from './schemas.js'

/**
 * PLAN_7 T1 — desired-state collector config: render, version, diff, serve.
 *
 * The division of labour this file encodes (PLAN_7_IMPLT §6 T1):
 *   plane  — owns the config, renders it, versions it, records what was applied
 *   agent  — compares a hash, writes two files, validates, restarts, reports back
 *   Fluent Bit / OTel Collector — tail, buffer, retry, receive
 *
 * The agent's control plane is untouched by all of it: an agent that cannot start a
 * collector still heartbeats, still takes commands, still serves a terminal.
 */

export type CollectorRow = typeof telemetryCollectors.$inferSelect

const DEFAULT_OTLP: OtlpConfig = { enabled: false, grpcPort: 4317, httpPort: 4318 }

export const DEFAULT_CONFIG: CollectorConfig = { platform: 'linux', sources: [], otlp: DEFAULT_OTLP, resource: {} }

// ---- render ---------------------------------------------------------------------------

export interface RenderedBundle {
  /** filename → contents, written verbatim into TELEMETRY_COLLECTOR_CONFIG_DIR */
  files: Record<string, string>
  /** sha256 over the rendered bytes — the agent's only "do I need to act?" test */
  hash: string
}

/**
 * Hashing the RENDERED bytes rather than the stored config is deliberate: it means a
 * cosmetic edit that renders identically costs the fleet nothing, while a change to
 * the renderer itself (a new buffering default, say) rolls out on the next heartbeat
 * without anyone having to touch every node's row.
 */
/** T5: Windows has no `/etc` or `/var/lib` — the same two directories, in its own tree. */
export const configDirFor = (platform: TelemetryPlatform): string =>
  platform === 'windows' ? config.TELEMETRY_COLLECTOR_CONFIG_DIR_WINDOWS : config.TELEMETRY_COLLECTOR_CONFIG_DIR
export const stateDirFor = (platform: TelemetryPlatform): string =>
  platform === 'windows' ? config.TELEMETRY_COLLECTOR_STATE_DIR_WINDOWS : config.TELEMETRY_COLLECTOR_STATE_DIR

export interface RenderOptions {
  /**
   * DATADOG_IMPLT_2 A2 — the agent runs log sources in its embedded collector: render one
   * `pipeline.yaml` instead of `fluent-bit.conf` + `otelcol.yaml`. An agent ignores files its
   * build does not name, so serving the other shape to the wrong agent runs NOTHING rather
   * than the wrong thing — which is why this is chosen per node, never per fleet.
   */
  pipelineLogs?: boolean
}

/** What the node's last heartbeat said this agent build can run. Absent = nothing. */
export function nodeCapabilities(node: Pick<InfraNodeRow, 'host'>): string[] {
  const caps = (node.host as HostReport | null)?.capabilities
  return Array.isArray(caps) ? caps : []
}

export const supportsPipelineLogs = (capabilities: readonly string[]): boolean =>
  capabilities.includes(PIPELINE_LOGS_CAPABILITY)

export function renderCollectors(cfg: CollectorConfig, version: number, opts: RenderOptions = {}): RenderedBundle {
  const target: RenderTarget = {
    ingestUrl: telemetryIngestUrl(),
    stateDir: stateDirFor(cfg.platform),
    configVersion: version,
    platform: cfg.platform,
  }
  const files: Record<string, string> = {}
  if (opts.pipelineLogs) {
    const pipeline = renderPipeline(cfg, target)
    if (pipeline) files[PIPELINE_FILE] = pipeline
  } else {
    const fluentbit = renderFluentBit(cfg, target)
    if (fluentbit) files['fluent-bit.conf'] = fluentbit
    const otelcol = renderOtelCol(cfg, target)
    if (otelcol) files['otelcol.yaml'] = otelcol
  }

  // the version line is stripped before hashing: a version bump alone must not look
  // like a config change, or every no-op write would restart both collectors
  const canonical = canonicalJson(
    Object.fromEntries(Object.entries(files).map(([name, body]) => [name, body.replace(/^# .*$/gm, '')])),
  )
  return { files, hash: createHash('sha256').update(canonical).digest('hex') }
}

// ---- read / write -----------------------------------------------------------------------

export async function loadCollectorRow(workspaceId: string, nodeId: string): Promise<CollectorRow | null> {
  const [row] = await db
    .select()
    .from(telemetryCollectors)
    .where(and(eq(telemetryCollectors.nodeId, nodeId), eq(telemetryCollectors.workspaceId, workspaceId)))
    .limit(1)
  return row ?? null
}

export function configOf(row: CollectorRow | null): CollectorConfig {
  if (!row) return DEFAULT_CONFIG
  return collectorConfigSchema.parse({
    platform: row.platform,
    sources: row.sources as LogSource[],
    otlp: Object.keys((row.otlp as object) ?? {}).length ? row.otlp : DEFAULT_OTLP,
    resource: row.resource as Record<string, string>,
  })
}

/**
 * Write desired state. An unchanged render keeps the current version and status:
 * re-saving the same form must not tell every collector on the host to restart.
 */
export async function putCollectorConfig(args: {
  workspaceId: string
  nodeId: string
  cfg: CollectorConfig
  actorId?: string | null
  /** A2: the shape this node is served, so `desiredHash` names the bytes it will actually get */
  pipelineLogs?: boolean
}): Promise<{ row: CollectorRow; changed: boolean }> {
  const existing = await loadCollectorRow(args.workspaceId, args.nodeId)
  // T5: what a host IS comes from the host at enrollment, never from a request body —
  // a PUT claiming `platform: kubernetes` would render pod enrichment for a bare VM
  const cfg: CollectorConfig = { ...args.cfg, platform: (existing?.platform as TelemetryPlatform) ?? 'linux' }
  args = { ...args, cfg }
  const nextVersion = (existing?.version ?? 0) + 1
  const { hash } = renderCollectors(cfg, nextVersion, { pipelineLogs: args.pipelineLogs })

  if (existing && existing.desiredHash === hash) {
    // still persist the config: `sources` may differ in a field the renderer ignores
    const [row] = await db
      .update(telemetryCollectors)
      .set({ sources: args.cfg.sources, otlp: args.cfg.otlp, resource: args.cfg.resource })
      .where(eq(telemetryCollectors.id, existing.id))
      .returning()
    return { row: row ?? existing, changed: false }
  }

  if (existing) {
    const [row] = await db
      .update(telemetryCollectors)
      .set({
        sources: args.cfg.sources,
        otlp: args.cfg.otlp,
        resource: args.cfg.resource,
        version: nextVersion,
        desiredHash: hash,
        status: 'pending',
        lastError: null,
      })
      .where(eq(telemetryCollectors.id, existing.id))
      .returning()
    return { row: row!, changed: true }
  }

  const [row] = await db
    .insert(telemetryCollectors)
    .values({
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      sources: args.cfg.sources,
      otlp: args.cfg.otlp,
      resource: args.cfg.resource,
      version: nextVersion,
      desiredHash: hash,
      status: 'pending',
      createdBy: args.actorId ?? null,
    })
    .returning()
  return { row: row!, changed: true }
}

// ---- agent-facing document ------------------------------------------------------------------

export interface AgentTelemetryConfig {
  version: number
  hash: string
  platform: TelemetryPlatform
  sources: LogSource[]
  otlp: OtlpConfig
  resource: Record<string, string>
  /** filename → contents. Rendered here so the agent holds no config language (§T1) */
  files: Record<string, string>
  configDir: string
  stateDir: string
}

/**
 * What `GET /infra/agent/telemetry-config` answers. A node with no row gets a valid
 * empty document rather than a 404: "you have nothing to collect" is a legitimate
 * desired state, and an agent should not have to special-case a missing config.
 */
export async function agentTelemetryConfig(
  node: InfraNodeRow,
  /**
   * A2: capabilities the agent sent on THIS request. They win over the stored heartbeat,
   * because the config fetch runs before the heartbeat on every tick — without them a
   * freshly upgraded agent would apply the legacy shape once and then switch. An agent too
   * old to send them gets the stored value, which its own heartbeats keep capability-free.
   */
  liveCapabilities?: string[],
): Promise<AgentTelemetryConfig> {
  const row = await loadCollectorRow(node.workspaceId, node.id)
  const cfg = configOf(row)
  const version = row?.version ?? 0
  const pipelineLogs = supportsPipelineLogs(liveCapabilities ?? nodeCapabilities(node))
  const { files, hash } = renderCollectors(cfg, version, { pipelineLogs })
  return {
    version,
    hash,
    platform: cfg.platform,
    sources: cfg.sources,
    otlp: cfg.otlp,
    resource: cfg.resource,
    files,
    configDir: configDirFor(cfg.platform),
    stateDir: stateDirFor(cfg.platform),
  }
}

// ---- report ------------------------------------------------------------------------------------

/** Rewrite the report at most this often when nothing about it changed. */
const REPORT_REFRESH_MS = 60_000

/**
 * Fold the heartbeat's `collectors` array into the row. Called from BOTH ingest paths
 * (HTTP and the WSS channel) and best-effort at both: collector health is telemetry
 * about telemetry, and failing to store it must never cost a node its heartbeat.
 */
export async function recordCollectorReport(node: InfraNodeRow, reports: CollectorReport[]): Promise<void> {
  const row = await loadCollectorRow(node.workspaceId, node.id)
  // nothing was ever configured for this host — a report is then noise, not state
  if (!row) return

  const unchanged = canonicalJson(row.reported) === canonicalJson(reports)
  const fresh = row.reportedAt && Date.now() - Date.parse(row.reportedAt) < REPORT_REFRESH_MS
  if (unchanged && fresh) return

  const failure = reports.find((r) => r.lastError)
  // every collector the host is meant to be running has to be at the desired version
  const applied = reports.length > 0 && reports.every((r) => r.running && r.configVersion === row.version)

  // O7 — transitions only: a collector that keeps failing with the same error, or keeps running
  // the version it already applied, is one event, not one per heartbeat
  if (failure && (row.status !== 'failed' || row.lastError !== failure.lastError)) {
    emitEvent({
      workspaceId: node.workspaceId,
      kind: 'node.collector_config_failed',
      resourceType: 'node',
      resourceId: node.id,
      payload: { version: row.version, collector: failure.name, error: failure.lastError },
    })
  } else if (!failure && applied && row.appliedVersion !== row.version) {
    emitEvent({
      workspaceId: node.workspaceId,
      kind: 'node.collector_config_applied',
      resourceType: 'node',
      resourceId: node.id,
      payload: { version: row.version },
    })
  }

  await db
    .update(telemetryCollectors)
    .set({
      reported: reports,
      reportedAt: new Date().toISOString(),
      status: failure ? 'failed' : applied ? 'applied' : row.status,
      lastError: failure?.lastError ?? (applied ? null : row.lastError),
      ...(applied ? { appliedVersion: row.version, appliedAt: new Date().toISOString() } : {}),
    })
    .where(eq(telemetryCollectors.id, row.id))
}

// ---- serialization ------------------------------------------------------------------------------

export function serializeCollector(nodeId: string, row: CollectorRow | null): Record<string, unknown> {
  const cfg = configOf(row)
  return {
    nodeId,
    platform: cfg.platform,
    clusterId: row?.clusterId ?? null,
    sources: cfg.sources,
    otlp: cfg.otlp,
    resource: cfg.resource,
    version: row?.version ?? 0,
    desiredHash: row?.desiredHash ?? '',
    appliedVersion: row?.appliedVersion ?? null,
    appliedAt: row?.appliedAt ?? null,
    // a node that has never been configured is `pending` with nothing pending — the
    // UI reads `version === 0` for "no data plane here yet"
    status: row?.status ?? 'pending',
    lastError: row?.lastError ?? null,
    collectors: (row?.reported as CollectorReport[]) ?? [],
    reportedAt: row?.reportedAt ?? null,
    updatedAt: row?.updatedAt ?? null,
  }
}

// ---- T5: enrollment binding -----------------------------------------------------------------

/**
 * PLAN_7 T5 — bind what a host IS at enrollment, and give it something to collect.
 *
 * `helm install` has to end with pod logs on `/logs`, not with an operator opening a
 * form: a DaemonSet already knows it wants every container on its node, and a Docker
 * host already knows it wants the json-file driver. Those two platforms are therefore
 * seeded with one source; a bare VM is not, because there is no honest default for
 * "which file did you mean" (that is T6's wizard).
 *
 * Seeding only ever happens for a node with NO collector row. A re-enrolled host
 * keeps whatever it was configured with — re-registering must not silently restore a
 * source somebody deliberately deleted.
 */
export interface PlatformBinding {
  platform: TelemetryPlatform
  /** cluster name from the chart install; matched against `k8s_clusters` (PLAN_5 K0) */
  clusterName?: string | null
  environment?: string | null
  /** static resource attributes the host reports about itself (k8s node name, etc.) */
  resource?: Record<string, string>
  /** what the enrolling binary reports — decides whether OTLP receive can default on */
  agentVersion?: string | null
}

/**
 * DATADOG_IMPLT_2 A3 — the first agent version that carries the OTLP pipeline in its own
 * binary AND says so. A1/A2 builds still reported `2.5.0-go`, the same string as a build
 * that needs an `otelcol` on disk, so the version is bumped with A3 and gated on here.
 */
export const EMBEDDED_PIPELINE_MIN_VERSION = '2.6.0'

/**
 * OTLP receive defaults ON for a NEW enrollment once it costs nothing to install: a Linux,
 * Windows or Docker host on an agent that has the pipeline compiled in. Loopback on a host;
 * inside a Docker container the host's `-p 127.0.0.1:…` decides (render/otelcol.ts).
 *
 * Kubernetes stays off: there the receiver is a hostPort on the node, a real widening the
 * chart asks for separately. An older agent stays off: it would render an `otelcol.yaml` it
 * can only answer with "binary not found". Existing rows are never touched by this.
 */
export function enrollmentOtlpDefault(binding: Pick<PlatformBinding, 'platform' | 'agentVersion'>): OtlpConfig {
  const onByDefault =
    binding.platform !== 'kubernetes' && versionAtLeast(binding.agentVersion, EMBEDDED_PIPELINE_MIN_VERSION)
  return onByDefault ? { ...DEFAULT_OTLP, enabled: true } : DEFAULT_OTLP
}

export interface BindResult {
  platform: TelemetryPlatform
  clusterId: string | null
  /** true when a cluster name was given but matched no registered cluster */
  clusterUnbound: boolean
  seededSources: number
}

function seedSources(binding: PlatformBinding): LogSource[] {
  const environment = binding.environment?.trim() || 'production'
  switch (binding.platform) {
    case 'kubernetes':
      return [
        {
          id: 'kube-containers',
          kind: 'kubernetes',
          // no serviceName: the pod's labels name the workload, per record
          format: 'cri',
          environment,
          multiline: 'cri',
        },
      ]
    case 'docker':
      return [{ id: 'docker-containers', kind: 'docker', format: 'docker', environment }]
    // a VM could mean any file on it, and a Windows host any channel — guessing there
    // ships the wrong thing rather than nothing
    default:
      return []
  }
}

/** Match the installed cluster name against the registry so `/logs` and the cluster page agree. */
async function resolveCluster(workspaceId: string, name: string | null | undefined): Promise<string | null> {
  const wanted = name?.trim()
  if (!wanted) return null
  const rows = await db
    .select({ id: k8sClusters.id, name: k8sClusters.name })
    .from(k8sClusters)
    .where(eq(k8sClusters.workspaceId, workspaceId))
  return rows.find((row) => row.name.toLowerCase() === wanted.toLowerCase())?.id ?? null
}

export async function bindAgentPlatform(node: InfraNodeRow, binding: PlatformBinding): Promise<BindResult> {
  const clusterId = await resolveCluster(node.workspaceId, binding.clusterName)
  const clusterUnbound = !!binding.clusterName?.trim() && clusterId === null

  const resource: Record<string, string> = { ...(binding.resource ?? {}) }
  // stamped on every signal this host ships, so a log line and a cluster page can be
  // joined on the same string even when the name matched no registered cluster
  if (binding.clusterName?.trim()) resource['k8s.cluster.name'] = binding.clusterName.trim()

  const existing = await loadCollectorRow(node.workspaceId, node.id)
  if (existing) {
    const merged: Record<string, string> = { ...((existing.resource as Record<string, string>) ?? {}), ...resource }
    const platformChanged = existing.platform !== binding.platform
    const cfg: CollectorConfig = collectorConfigSchema.parse({
      platform: binding.platform,
      sources: existing.sources as LogSource[],
      otlp: Object.keys((existing.otlp as object) ?? {}).length ? existing.otlp : DEFAULT_OTLP,
      resource: merged,
    })
    const nextVersion = existing.version + 1
    const { hash } = renderCollectors(cfg, nextVersion, { pipelineLogs: supportsPipelineLogs(nodeCapabilities(node)) })
    const unchanged = hash === existing.desiredHash && !platformChanged && clusterId === existing.clusterId
    await db
      .update(telemetryCollectors)
      .set({
        platform: binding.platform,
        clusterId,
        resource: merged,
        ...(unchanged ? {} : { version: nextVersion, desiredHash: hash, status: 'pending', lastError: null }),
      })
      .where(eq(telemetryCollectors.id, existing.id))
    return { platform: binding.platform, clusterId, clusterUnbound, seededSources: 0 }
  }

  const sources = seedSources(binding)
  const otlp = enrollmentOtlpDefault(binding)
  // nothing to collect and nothing to remember: leave the node without a row so
  // `version === 0` keeps meaning "no data plane configured here yet"
  if (sources.length === 0 && Object.keys(resource).length === 0 && !otlp.enabled && binding.platform === 'linux') {
    return { platform: binding.platform, clusterId, clusterUnbound, seededSources: 0 }
  }

  const cfg: CollectorConfig = collectorConfigSchema.parse({
    platform: binding.platform,
    sources,
    otlp,
    resource,
  })
  const { hash } = renderCollectors(cfg, 1, { pipelineLogs: supportsPipelineLogs(nodeCapabilities(node)) })
  await db.insert(telemetryCollectors).values({
    workspaceId: node.workspaceId,
    nodeId: node.id,
    platform: binding.platform,
    clusterId,
    sources: cfg.sources,
    otlp: cfg.otlp,
    resource: cfg.resource,
    version: 1,
    desiredHash: hash,
    status: 'pending',
  })
  return { platform: binding.platform, clusterId, clusterUnbound, seededSources: sources.length }
}
