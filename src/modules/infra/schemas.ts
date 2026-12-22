import { z } from 'zod'
import { TELEMETRY_PLATFORMS } from '../telemetry/schemas.js'
import { RANGES, type RangeKey } from '../observe/schemas.js'
import { COMMAND_ACTIONS, commandResultSchema } from './protocol.js'
import { collectorReportsSchema } from '../telemetry/schemas.js'

/** §14.1 infra-management shapes — validated at the route layer, stored as jsonb. */

/** node metric axes the agent pushes (§14.1) — distinct from the observe/service axes. */
export const NODE_METRIC_KEYS = ['cpu', 'memory', 'disk', 'network'] as const
export type NodeMetricKey = (typeof NODE_METRIC_KEYS)[number]
export const nodeMetricKeySchema = z.enum(NODE_METRIC_KEYS)

export const sshConfigSchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1).max(100),
})
export type SshConfig = z.infer<typeof sshConfigSchema>

export const cloudInfoSchema = z.object({
  provider: z.string().min(1).max(100),
  region: z.string().max(100).optional(),
  instanceType: z.string().max(100).optional(),
  /** per-hour rate used for the cost estimate (§14.1 task 4) */
  hourlyCostUsd: z.number().min(0).max(100_000).optional(),
})
export type CloudInfo = z.infer<typeof cloudInfoSchema>

const nodeBase = {
  name: z.string().min(1).max(200),
  roleTags: z.array(z.string().min(1).max(60)).max(30).default([]),
  cloud: cloudInfoSchema.nullable().optional(),
  /** ssh reachability for the terminal bridge; private key supplied separately (write-only) */
  ssh: sshConfigSchema.nullable().optional(),
}

export const createNodeSchema = z.object({
  ...nodeBase,
  /** PEM private key for the terminal bridge — stored in the vault, never returned */
  sshPrivateKey: z.string().min(1).max(64_000).optional(),
})

export const patchNodeSchema = z
  .object({
    name: z.string().min(1).max(200),
    roleTags: z.array(z.string().min(1).max(60)).max(30),
    cloud: cloudInfoSchema.nullable(),
    ssh: sshConfigSchema.nullable(),
    sshPrivateKey: z.string().min(1).max(64_000),
  })
  .partial()

// ---- fleet enrollment tokens ---------------------------------------------------------

/**
 * A reusable enrollment credential. Every field except `name` exists to bound it: a
 * token that can be baked into an AMI is a standing key to the workspace's node
 * registry unless something expires it, caps it or lets you revoke it.
 */
export const createFleetTokenSchema = z.object({
  name: z.string().min(1).max(200),
  /** stamped on every node the token enrolls */
  roleTags: z.array(z.string().min(1).max(60)).max(30).default([]),
  /** seeds the enrolled node's environment when the agent reports none */
  environment: z.string().min(1).max(80).nullable().optional(),
  /** null = unlimited. Counted per node created, not per registration. */
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  /** null = never expires — allowed, but the UI should push back on it */
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
})

// ---- agent protocol (§14.1) ---------------------------------------------------------

export const containerStatSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(255).default(''),
  image: z.string().max(500).default(''),
  status: z.string().max(100).default(''),
  cpuPct: z.number().min(0).default(0),
  memMb: z.number().min(0).default(0),
  restarts: z.number().int().min(0).default(0),
  /**
   * Everything below is optional so an agent that predates it keeps validating and
   * reports exactly what it always did. `memLimitMb` is 0 or absent for an
   * unconstrained container — the distinction matters, because a container with no
   * limit is bounded by the HOST and is the one that can take the machine down.
   */
  memLimitMb: z.number().min(0).optional(),
  /** container start time (ISO) — uptime, and how a restart loop reads as one */
  startedAt: z.string().max(40).optional(),
  /** docker HEALTHCHECK verdict: healthy | unhealthy | starting */
  health: z.string().max(40).optional(),
})
export type ContainerStat = z.infer<typeof containerStatSchema>

/**
 * What the machine IS. Reported by the agent every heartbeat, stored on the node row
 * rather than the metric stream: none of it is a timeseries, and a chart of a core
 * count is not a thing anybody reads. Every field is optional and degrades on its own
 * — a Windows agent has no load average, a container-hosted one may not see the host
 * disk — so a partial report is stored partially instead of being refused.
 */
export const hostReportSchema = z.object({
  cpuCores: z.number().int().min(0).max(8192).optional(),
  memTotalMb: z.number().min(0).optional(),
  diskTotalGb: z.number().min(0).optional(),
  /** 1/5/15-minute load average; compare against cpuCores, never against 100 */
  loadAvg: z.array(z.number().min(0)).max(3).optional(),
  uptimeSeconds: z.number().min(0).optional(),
  os: z.string().max(120).optional(),
  kernel: z.string().max(120).optional(),
  arch: z.string().max(40).optional(),
  /**
   * DATADOG_IMPLT_2 O5 — the agent binary's own build target (Go GOOS/GOARCH). `os`/`arch`
   * above describe the machine ("ubuntu 22.04", "x86_64"); a release is chosen by these.
   */
  agentOs: z.string().max(20).optional(),
  agentArch: z.string().max(20).optional(),
  /**
   * DATADOG_IMPLT_2 A2 — what this agent build can run, e.g. `pipeline.logs` (log sources in
   * the embedded collector). Stored with the rest of `host` (no migration); a heartbeat from
   * an older agent carries a `host` without it, which reads as "no capabilities" on purpose.
   */
  capabilities: z.array(z.string().max(64)).max(32).optional(),
  /**
   * docs/BARE_HOST.md B0 (ported from the public edition; agent ≥ 2.7.0) — free disk where
   * builds and images land (`diskTotalGb` says how big the disk is, not how full), and
   * whether Docker and Caddy are there and running. Older agents omit all three, which
   * reads as "not reported yet".
   */
  diskFreeGb: z.number().min(0).optional(),
  docker: z
    .object({
      ok: z.boolean(),
      version: z.string().max(80).nullable(),
      error: z.string().max(500).nullable().optional(),
    })
    .optional(),
  caddy: z
    .object({
      installed: z.boolean(),
      version: z.string().max(80).nullable(),
      active: z.boolean(),
    })
    .optional(),
  /**
   * docs/BARE_HOST.md B0 (agent ≥ 2.10.0) — what a host install needs to know first:
   * "ubuntu" · "24.04" · "debian" · "apt". Absent = not reported, and host installs are
   * refused until it is (never read as "no package manager").
   */
  distro: z.string().max(40).optional(),
  distroVersion: z.string().max(40).optional(),
  distroFamily: z.string().max(40).optional(),
  // a string, not an enum: one unexpected value from a newer agent must not fail the heartbeat
  packageManager: z.string().max(20).optional(),
})
export type HostReport = z.infer<typeof hostReportSchema>

/**
 * One process, from the agent's `ps` snapshot. Truncated to the busiest few by the
 * agent: the whole table is hundreds of rows of kernel threads and says nothing, and
 * the question this answers is "what is eating this machine".
 */
export const processStatSchema = z.object({
  pid: z.number().int().min(0),
  name: z.string().max(200).default(''),
  user: z.string().max(80).optional(),
  cpuPct: z.number().min(0).default(0),
  memPct: z.number().min(0).default(0),
  memMb: z.number().min(0).default(0),
})
export type ProcessStat = z.infer<typeof processStatSchema>

export const agentRegisterSchema = z.object({
  joinToken: z.string().min(10).max(400),
  agentVersion: z.string().min(1).max(60).default('unknown'),
  /** P1: SPKI PEM Ed25519 public key for the WSS channel; omitted by v1 agents */
  publicKey: z.string().min(1).max(4000).optional(),
  /**
   * PLAN_7 T5 — what this host is. Reported by the agent (Helm chart, `docker run`,
   * Windows service) and NOT accepted from any other caller: the collector config
   * rendered for a host depends on it, and a bare VM claiming to be a DaemonSet would
   * be rendered pod enrichment it cannot use. Absent = `linux`, so every shipped agent
   * keeps enrolling exactly as before.
   */
  platform: z.enum(TELEMETRY_PLATFORMS).optional(),
  /** k8s only: the cluster name the chart was installed with, matched against `k8s_clusters` */
  clusterName: z.string().max(200).optional(),
  /** seeds the environment of the auto-created source; free text, normalized at ingest */
  environment: z.string().max(80).optional(),
  /** static resource attributes the host knows about itself (k8s node name, hostname) */
  resource: z.record(z.string().max(200), z.string().max(500)).optional(),
})

/** P1: agent-initiated credential rotation */
export const agentCredentialSchema = z.object({ publicKey: z.string().min(1).max(4000) })

/** push payload, agent → ingest endpoint every INFRA_AGENT_INTERVAL_SECONDS */
export const agentIngestSchema = z.object({
  agentVersion: z.string().min(1).max(60).optional(),
  status: z.enum(['online', 'degraded']).default('online'),
  metrics: z
    .object({
      cpu: z.number().optional(),
      memory: z.number().optional(),
      disk: z.number().optional(),
      network: z.number().optional(),
    })
    .default({}),
  containers: z.array(containerStatSchema).max(1000).default([]),
  /** capacity of the machine (cores, RAM, load). Optional — omitted by older agents. */
  host: hostReportSchema.optional(),
  /** busiest processes on the host. Optional for the same reason. */
  processes: z.array(processStatSchema).max(50).optional(),
  /**
   * PLAN_7 T1 — health of the supervised data-plane collectors. Additive and
   * optional: an agent that predates the supervisor omits it, and an agent whose
   * collectors are dead still heartbeats (the data plane failing must never cost the
   * control plane). Stored on `telemetry_collectors`, never on `infra_nodes`.
   */
  collectors: collectorReportsSchema.optional(),
})
export type AgentIngest = z.infer<typeof agentIngestSchema>

/** agent → log-relay endpoint: lines for an in-flight log-stream request */
export const agentLogsSchema = z.object({
  requestId: z.string().uuid(),
  lines: z.array(z.string().max(8000)).max(500).default([]),
  eof: z.boolean().default(false),
})

// ---- read queries -------------------------------------------------------------------

export const metricsQuerySchema = z.object({
  range: z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]).default('1h'),
  metric: nodeMetricKeySchema.default('cpu'),
  step: z.coerce.number().int().min(5).max(86_400).optional(),
})

export const costQuerySchema = z.object({
  range: z.enum(Object.keys(RANGES) as [RangeKey, ...RangeKey[]]).default('24h'),
})

export const logsQuerySchema = z
  .object({
    container: z.string().min(1).max(255).optional(),
    unit: z.string().min(1).max(255).optional(),
    lastEventId: z.string().optional(),
  })
  .refine((q) => Boolean(q.container) !== Boolean(q.unit), {
    message: 'provide exactly one of container= or unit=',
  })

export const terminalBodySchema = z.object({
  /** full input+output transcript recording → object storage (§14.1) */
  record: z.boolean().default(false),
  /**
   * PLAN_2 P6. `auto` prefers the agent pty when the node has a live socket and
   * falls back to the SSH bridge — the caller should not have to know which
   * transport a host happens to support today.
   */
  mode: z.enum(['auto', 'agent', 'ssh']).default('auto'),
  cols: z.number().int().min(20).max(500).default(80),
  rows: z.number().int().min(5).max(200).default(24),
})

// ---- PLAN_2 P6: file browser + chunked transfer ---------------------------------------

/** Same absolute-path shape the protocol enforces — rejected here before a command exists. */
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^(\/|[A-Za-z]:[\\/])/, 'path must be absolute')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'path must not contain ".."')

export const filePathQuerySchema = z.object({ path: absolutePath })

export const fileReadQuerySchema = z.object({
  path: absolutePath,
  maxBytes: z.coerce.number().int().min(1).max(10_000_000).optional(),
})

export const fileWriteSchema = z.object({
  path: absolutePath,
  /** base64 — binary-safe, and it keeps the signed canonical JSON stable */
  contentBase64: z.string().max(20_000_000),
  mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
})

export const startTransferSchema = z.discriminatedUnion('direction', [
  z.object({
    direction: z.literal('upload'),
    path: absolutePath,
    /** required up front: the part count, and therefore the presigned URL set, depends on it */
    sizeBytes: z.number().int().min(1),
  }),
  z.object({ direction: z.literal('download'), path: absolutePath }),
])

export const resignPartsSchema = z.object({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(1000),
})

export const recordPartSchema = z.object({
  partNumber: z.number().int().min(1).max(10_000),
  /** the ETag object storage returned for the part — the resume ledger's proof */
  etag: z.string().min(1).max(200),
})

export const completeTransferSchema = z.object({
  /** verified on the host after the last byte lands — a silently corrupt artefact must not deploy */
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
})

export const transferListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export const k8sNamespaceQuerySchema = z.object({ namespace: z.string().min(1).max(253).optional() })

// ---- PLAN_2 P0: commands + node policy -----------------------------------------------

/** Per-node allowlist (PLAN_2 §2.4). Empty lists deny — read-only actions stay available. */
export const nodePolicySchema = z
  .object({
    allowedActions: z.array(z.enum(COMMAND_ACTIONS)).max(COMMAND_ACTIONS.length),
    /** absolute path prefixes the file-* actions may touch */
    allowedPaths: z.array(z.string().min(1).max(4096)).max(100),
    /** systemd unit / Windows service names; "*" opts the node into any service */
    allowedServices: z.array(z.string().min(1).max(255)).max(200),
    requiresApproval: z.array(z.enum(COMMAND_ACTIONS)).max(COMMAND_ACTIONS.length),
  })
  .partial()

export const commandListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

/** agent → plane: outcome of one command (§3.3) */
export const agentCommandResultSchema = commandResultSchema

// ---- DATADOG_IMPLT_2 O5: agent upgrades ---------------------------------------------------------

/** agent → plane: prove the state file's credential still works (the new binary's check) */
export const agentSelftestSchema = z.object({
  ts: z.string().datetime(),
  /** base64url Ed25519 over `ibrahim-selftest:<nodeId>:<ts>` with the node credential */
  signature: z.string().min(1).max(200),
})

export const DEFAULT_ROLLOUT_STAGES = [5, 25, 50, 100]

export const createAgentRolloutSchema = z.object({
  targetVersion: z.string().min(1).max(60),
  /** cumulative percentages of the eligible nodes — ascending, ending at 100 */
  stages: z
    .array(z.number().int().min(1).max(100))
    .min(1)
    .max(10)
    .default(DEFAULT_ROLLOUT_STAGES)
    .refine((s) => s.every((v, i) => i === 0 || v > s[i - 1]!), 'stages must be strictly ascending')
    .refine((s) => s[s.length - 1] === 100, 'the last stage must be 100'),
  soakMinutes: z.number().int().min(0).max(24 * 60).default(10),
  maxFailures: z.number().int().min(0).max(1000).default(0),
  upgradeTimeoutSeconds: z.number().int().min(60).max(3600).default(300),
  /** upgrade only these nodes; omitted = every eligible node in the workspace */
  nodeIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
})
export type CreateAgentRollout = z.infer<typeof createAgentRolloutSchema>

export const resumeAgentRolloutSchema = z.object({
  /** raise the tolerance that paused it */
  maxFailures: z.number().int().min(0).max(1000).optional(),
  /** put failed and rolled-back nodes back to pending, to be tried again in their stage */
  retryFailed: z.boolean().default(false),
})
