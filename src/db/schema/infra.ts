import { sql } from 'drizzle-orm'
import { index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §14.1 infrastructure nodes (plan 16). `Node` shape: roleTags / cloud / ssh /
// containers are jsonb — shapes validated by zod at the route layer. Live metric
// points land in the `ibrahim-metrics` ES datastream keyed on the node id, never
// in Postgres. status is written by the agent-ingest endpoint each heartbeat and
// swept to `offline` when lastSeenAt goes stale. The node SSH private key lives
// in the vault (ownerType `node`), never in this table.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

// `upgrading` (DATADOG_IMPLT_2 O5): between an `agent-upgrade` command and the node's first
// heartbeat on the new version. Kept by the heartbeat while the reported version is unchanged.
export const infraNodeStatusEnum = dbSchema.enum('infra_node_status', ['online', 'offline', 'degraded', 'upgrading'])

export const infraNodes = dbSchema.table(
  'infra_nodes',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** free-form deploy/role labels — ["db", "web", ...] */
    roleTags: jsonb('role_tags').notNull().default([]),
    /** protocol version the enrolled agent reports (§14.1); null until first register */
    agentVersion: text('agent_version'),
    status: infraNodeStatusEnum('status').notNull().default('offline'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    /** { provider, region, instanceType, hourlyCostUsd } — cost estimate source (§14.1 task 4) */
    cloud: jsonb('cloud'),
    /** non-secret ssh reachability for the terminal bridge: { host, port, user }; key is in the vault */
    ssh: jsonb('ssh'),
    /** latest per-container report from the agent (§14.1) — {id,name,image,status,cpuPct,memMb,restarts}[] */
    containers: jsonb('containers').notNull().default([]),
    /**
     * Static capacity the agent reports about the machine itself — cores, total
     * memory, total disk, load average. The metric series says how busy the host is;
     * this says how much host there is, which is the other half of "can it take
     * another service". Null until an agent new enough to report it heartbeats.
     */
    host: jsonb('host'),
    /**
     * Top processes by CPU, as of the last heartbeat. A host that deploys with pm2,
     * systemd or a bare process has no containers, and answering "what is running
     * here" with an empty container table would be answering the wrong question.
     * A snapshot, never a series — the timeseries lives in the metric store.
     */
    processes: jsonb('processes'),
    /** sha256 of the one-time enrollment join token; cleared once the agent registers */
    joinTokenHash: text('join_token_hash'),
    /** sha256 of the long-lived agent token minted at registration (metric ingest auth) */
    agentTokenHash: text('agent_token_hash'),
    /**
     * The fleet token this node enrolled through, null for the one-time join-token path.
     * A fleet token mints a node row per registration, so this is also the dedupe key:
     * the same host coming back after a wiped state file must reclaim its own row rather
     * than sprawl a new one on every restart.
     */
    fleetTokenId: uuid('fleet_token_id'),
    /**
     * docs/BARE_HOST.md B0 (ported from the public edition's PLAN §5.2): when the one-time
     * join token stops working. Null = no expiry (every token minted by `POST /infra/nodes`);
     * a token minted for a server Ibrahim creates is short-lived.
     */
    joinTokenExpiresAt: timestamp('join_token_expires_at', { withTimezone: true, mode: 'string' }),
    /**
     * Onboarding intent, acted on when the agent enrolls:
     * `{ startedBy, startedAt, makeDefaultTarget, completedAt?, targetId?, madeDefault?, error? }`.
     * Null for a node enrolled the old way, which therefore gets no policy or target.
     */
    onboarding: jsonb('onboarding'),
    /** the address the agent enrolled from */
    publicAddress: text('public_address'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('infra_nodes_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('infra_nodes_agent_token_idx').on(t.agentTokenHash),
    uniqueIndex('infra_nodes_join_token_idx').on(t.joinTokenHash),
    // Fleet re-enrollment is an upsert on this triple. Postgres treats NULLs as
    // distinct, so every node created the old way (fleetTokenId null) is exempt and
    // duplicate node names stay legal exactly as they are today.
    uniqueIndex('infra_nodes_fleet_host_idx').on(t.workspaceId, t.fleetTokenId, t.name),
  ],
)

/**
 * Fleet enrollment token — a reusable credential that mints a node row per registration.
 *
 * The shipped join token is deliberately single-use and bound to a node row that already
 * exists (`infra_nodes.join_token_hash`, cleared on first register). That is the right
 * shape for "I am adding this one server" and the wrong shape for a baked AMI, a Helm
 * DaemonSet across N nodes, or an autoscaling group, where the host does not exist in the
 * registry until it boots and the credential has to be identical on every copy.
 *
 * Bounded on purpose: `maxUses`, `expiresAt` and `revokedAt` are what stop a token baked
 * into an image from being a permanent workspace-wide enrollment key.
 */
export const infraFleetTokens = dbSchema.table(
  'infra_fleet_tokens',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** sha256 of the token; the plaintext is returned exactly once, at creation */
    tokenHash: text('token_hash').notNull(),
    /** stamped on every node this token enrolls — ["web", "asg"] */
    roleTags: jsonb('role_tags').notNull().default([]),
    /** seeds the enrolled node's environment when the agent does not report one */
    environment: text('environment'),
    /** null = unlimited. Counted per node CREATED, not per registration: a crash-looping
     *  agent re-enrolling its own host must not burn the fleet's budget. */
    maxUses: integer('max_uses'),
    uses: integer('uses').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('infra_fleet_tokens_hash_idx').on(t.tokenHash),
    index('infra_fleet_tokens_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

// ---- PLAN_2 P0: command model (agent protocol v2) ------------------------------------
//
// Every row here is a remote-code-execution record: the agent runs as root, so the
// command is signed on issue, allowlisted server-side against `infra_node_policy`,
// expiry-bounded, and audited on both issue and result. `params` is jsonb validated
// by the per-action zod union in `modules/infra/protocol.ts`. Result stdout/stderr are
// truncated inline; oversized transcripts go to object storage and only the ref lands
// here — bulk bytes must never bloat Postgres.

export const infraCommandStatusEnum = dbSchema.enum('infra_command_status', [
  /** queued for the node, not yet drained by the agent */
  'pending',
  /** drained by the agent, awaiting a result */
  'dispatched',
  'ok',
  'failed',
  /** agent refused: signature, expiry, or its own allowlist echo */
  'rejected',
  /** expiresAt passed with no result — written by the sweep, never left `dispatched` forever */
  'timeout',
  'cancelled',
])

export const infraCommandActorTypeEnum = dbSchema.enum('infra_command_actor_type', ['user', 'rule', 'schedule'])

export const infraCommands = dbSchema.table(
  'infra_commands',
  {
    /** uuid v7 — doubles as the agent-side idempotency key */
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    action: text('action').notNull(),
    /** per-action shape, validated at the route layer (protocol.ts) */
    params: jsonb('params').notNull().default({}),
    actorType: infraCommandActorTypeEnum('actor_type').notNull().default('user'),
    /** user id, alert-rule id, or scheduler id depending on actorType */
    actorId: uuid('actor_id'),
    /** second approver for dual-control actions (run-script / run-powershell / reboot) */
    approvedBy: uuid('approved_by'),
    status: infraCommandStatusEnum('status').notNull().default('pending'),
    timeoutMs: integer('timeout_ms').notNull(),
    /** ed25519 signature over the canonical envelope — the agent verifies before executing */
    signature: text('signature').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true, mode: 'string' }),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('infra_commands_node_issued_idx').on(t.nodeId, t.issuedAt),
    index('infra_commands_ws_issued_idx').on(t.workspaceId, t.issuedAt),
    index('infra_commands_status_expires_idx').on(t.status, t.expiresAt),
  ],
)

export const infraCommandResults = dbSchema.table(
  'infra_command_results',
  {
    id: id(),
    commandId: uuid('command_id').notNull(),
    status: infraCommandStatusEnum('status').notNull(),
    exitCode: integer('exit_code'),
    /** truncated to INFRA_COMMAND_OUTPUT_MAX_BYTES; full transcript via *Ref */
    stdout: text('stdout'),
    stderr: text('stderr'),
    stdoutRef: text('stdout_ref'),
    stderrRef: text('stderr_ref'),
    durationMs: integer('duration_ms'),
    agentVersion: text('agent_version'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  // one result per command: a replayed result POST is a no-op, not a second row
  (t) => [
    uniqueIndex('infra_command_results_command_idx').on(t.commandId),
    index('infra_command_results_received_idx').on(t.receivedAt),
  ],
)

/**
 * PLAN_2 P1 — per-node client credential for the WSS agent channel.
 *
 * The agent generates an Ed25519 keypair on the host, keeps the private half in its
 * `0600` state file, and registers only the public half here. At WS handshake it
 * signs a server nonce, so possession of the bearer agent token alone is not enough
 * to open the channel (PLAN_2 §2.3) and nothing replayable crosses the wire.
 * Credentials are short-lived and rotated in place; revocation is immediate.
 */
export const infraNodeCredentials = dbSchema.table(
  'infra_node_credentials',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    /** SPKI PEM, Ed25519 — public half only, the private key never leaves the host */
    publicKey: text('public_key').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
  },
  (t) => [index('infra_node_credentials_node_idx').on(t.nodeId, t.issuedAt)],
)

/**
 * PLAN_2 P6 — chunked, resumable file transfer between the browser and a node.
 *
 * Bulk bytes never traverse the control plane: the browser talks to object
 * storage directly (S3 multipart, so a dropped connection resumes at the last
 * completed part), and the node is then handed a presigned URL through a signed
 * `file-fetch` / `file-push` command. This row is the coordination record for
 * that three-party handoff, and the only durable place the two legs meet.
 */
export const infraFileTransferDirectionEnum = dbSchema.enum('infra_file_transfer_direction', [
  /** browser → object storage → node */
  'upload',
  /** node → object storage → browser */
  'download',
])

export const infraFileTransferStatusEnum = dbSchema.enum('infra_file_transfer_status', [
  /** parts are being written to object storage (upload) or awaited from the node (download) */
  'pending',
  /** object is complete; the node command is in flight */
  'transferring',
  'completed',
  'failed',
  'aborted',
])

export const infraFileTransfers = dbSchema.table(
  'infra_file_transfers',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    direction: infraFileTransferDirectionEnum('direction').notNull(),
    /** absolute path on the host — allowlisted server-side AND agent-side */
    path: text('path').notNull(),
    /** object storage key holding the bytes mid-flight */
    objectKey: text('object_key').notNull(),
    /** S3 multipart upload id; null for a download (single PUT from the node) */
    uploadId: text('upload_id'),
    sizeBytes: integer('size_bytes'),
    partSizeBytes: integer('part_size_bytes').notNull(),
    /** [{ partNumber, etag }] — the resume ledger; a re-signed part overwrites its entry */
    parts: jsonb('parts').notNull().default([]),
    status: infraFileTransferStatusEnum('status').notNull().default('pending'),
    /** the file-fetch / file-push command that moved the last leg */
    commandId: uuid('command_id'),
    error: text('error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('infra_file_transfers_node_created_idx').on(t.nodeId, t.createdAt)],
)

export const infraNodePolicy = dbSchema.table(
  'infra_node_policy',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    /** action names this node may be sent — absent row means read-only defaults */
    allowedActions: jsonb('allowed_actions').notNull().default([]),
    /** absolute path prefixes for file-* actions */
    allowedPaths: jsonb('allowed_paths').notNull().default([]),
    /** systemd unit / Windows service names for *-service actions ("*" = any) */
    allowedServices: jsonb('allowed_services').notNull().default([]),
    /** actions needing a second approver — run-script / run-powershell / reboot by default */
    requiresApproval: jsonb('requires_approval').notNull().default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('infra_node_policy_node_idx').on(t.nodeId)],
)

// ---- DATADOG_IMPLT_2 O5: agent upgrades with staged rollout ---------------------------------
//
// A rollout upgrades a workspace's Fleet Agents to one release in stages (default 5 → 25 →
// 50 → 100 % of the eligible nodes), advancing only when every node of a stage is on the
// new version and has heartbeated healthily for `soakMinutes`. More than `maxFailures`
// failures pauses it. The release manifest and its signature are snapshotted at creation,
// so what ships at stage four is byte-for-byte what the admin approved at stage one.

export const agentRolloutStatusEnum = dbSchema.enum('agent_rollout_status', [
  'running',
  'paused',
  'completed',
  /** the snapshotted release could no longer be served (signature or object gone) */
  'failed',
  'cancelled',
])

export const agentRolloutNodeStatusEnum = dbSchema.enum('agent_rollout_node_status', [
  'pending',
  /** command issued; waiting for a heartbeat on the target version */
  'upgrading',
  'applied',
  'failed',
  /** the new binary could not complete its check and the agent restored the previous one */
  'rolled_back',
  /** not touched — offline when its stage came, or `agent-upgrade` not in its policy; see `error` */
  'skipped',
])

export const agentRollouts = dbSchema.table(
  'agent_rollouts',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** exactly the version string the agent reports, e.g. `2.5.0-go` */
    targetVersion: text('target_version').notNull(),
    /** the signed release manifest as read at creation — { version, createdAt, artifacts[] } */
    manifest: jsonb('manifest').notNull(),
    /** `ed25519:<base64url>` over canonicalJson(manifest), by the platform release key */
    manifestSignature: text('manifest_signature').notNull(),
    /** cumulative percentages of the eligible nodes, ascending, ending at 100 */
    stages: jsonb('stages').notNull().default([5, 25, 50, 100]),
    soakMinutes: integer('soak_minutes').notNull().default(10),
    maxFailures: integer('max_failures').notNull().default(0),
    /** per node: no heartbeat on the target version within this window is a failure */
    upgradeTimeoutSeconds: integer('upgrade_timeout_seconds').notNull().default(300),
    status: agentRolloutStatusEnum('status').notNull().default('running'),
    /** index into `stages` of the stage currently being upgraded or soaked */
    currentStage: integer('current_stage').notNull().default(0),
    /** why it paused / failed / was cancelled — shown on the Updates tab */
    statusReason: text('status_reason'),
    createdBy: uuid('created_by'),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('agent_rollouts_ws_created_idx').on(t.workspaceId, t.createdAt),
    // one live rollout per workspace: two would race each other for the same nodes
    uniqueIndex('agent_rollouts_ws_active_idx')
      .on(t.workspaceId)
      .where(sql`${t.status} in ('running', 'paused')`),
  ],
)

export const agentRolloutNodes = dbSchema.table(
  'agent_rollout_nodes',
  {
    id: id(),
    rolloutId: uuid('rollout_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    fromVersion: text('from_version'),
    stage: integer('stage').notNull(),
    status: agentRolloutNodeStatusEnum('status').notNull().default('pending'),
    /** the `agent-upgrade` command that moved this node */
    commandId: uuid('command_id'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('agent_rollout_nodes_rollout_node_idx').on(t.rolloutId, t.nodeId),
    index('agent_rollout_nodes_node_idx').on(t.nodeId, t.updatedAt),
  ],
)

// ---- docs/BARE_HOST.md W1 + W2: web hosting on a Fleet Agent host ----------------------------

/** One row per node Ibrahim runs a web server on; `server` owns ports 80/443. */
export const hostWeb = dbSchema.table('host_web', {
  nodeId: uuid('node_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  server: text('server').notNull(),
  settings: jsonb('settings').notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * A site the operator asked for. Typed (`kind` + `spec` + `options`), never config text:
 * the agent renders the nginx file and PHP pool from these. The basic-auth password is
 * stored only as the crypt hash the agent writes.
 */
export const hostSites = dbSchema.table(
  'host_sites',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    name: text('name').notNull(),
    hosts: text('hosts').array().notNull().default(sql`'{}'::text[]`),
    kind: text('kind').notNull(),
    spec: jsonb('spec').notNull().default({}),
    options: jsonb('options').notNull().default({}),
    tls: jsonb('tls'),
    appId: uuid('app_id'),
    appliedHash: text('applied_hash'),
    /** applied · failed · unknown (sent, no answer yet) · pending */
    status: text('status').notNull().default('pending'),
    lastError: text('last_error'),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    /** W4: approved custom directives (nginx/Apache), dual control */
    snippet: text('snippet'),
    snippetBy: uuid('snippet_by'),
    snippetApproval: jsonb('snippet_approval'),
    snippetAppliedHash: text('snippet_applied_hash'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('host_sites_node_name_idx').on(t.nodeId, t.name), index('host_sites_workspace_idx').on(t.workspaceId)],
)

/**
 * docs/BARE_HOST.md W4 — a command run as a systemd unit on a host. Dual control: the
 * approval pins the hash of {command, cwd, user, env}; an edit that changes it leaves the
 * approval no longer matching. Env values are stored in the clear — not for secrets.
 */
export const hostProcesses = dbSchema.table(
  'host_processes',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    name: text('name').notNull(),
    user: text('user'),
    cwd: text('cwd').notNull(),
    command: text('command').notNull(),
    env: jsonb('env').notNull().default({}),
    approval: jsonb('approval'),
    appliedHash: text('applied_hash'),
    /** draft · applied · failed · unknown */
    status: text('status').notNull().default('draft'),
    lastError: text('last_error'),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('host_processes_node_name_idx').on(t.nodeId, t.name)],
)

/**
 * One-click databases on a Fleet Agent host: one row per database Ibrahim created as a
 * Docker container (`ibr-db-<name>`) with its own volume. The row is the INTENT plus what
 * the agent last answered; whether it is running right now is read from the node's
 * heartbeat. The password lives in the vault (owner `host_database`), never here and never
 * in a command row. `commandId` is the create command while it is still in flight, so a
 * slow image pull is settled on the next read instead of holding a request open.
 */
export const hostDatabases = dbSchema.table(
  'host_databases',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** a Fleet Agent host (Docker) — or null when it runs in a cluster */
    nodeId: uuid('node_id'),
    /** a Kubernetes cluster + namespace (k8s/databases.ts) — or null when it runs on a host */
    clusterId: uuid('cluster_id'),
    namespace: text('namespace'),
    /** the disk asked for, Kubernetes only (a Docker volume has no size) */
    storageGb: integer('storage_gb'),
    name: text('name').notNull(),
    engine: text('engine').notNull(),
    version: text('version').notNull(),
    port: integer('port').notNull(),
    /** ClickHouse's native protocol port; null for every other engine */
    secondaryPort: integer('secondary_port'),
    /** local (127.0.0.1 on the host) · public (every interface) */
    access: text('access').notNull().default('local'),
    memoryMb: integer('memory_mb'),
    username: text('username').notNull(),
    database: text('database').notNull(),
    /** creating · running · stopped · failed */
    status: text('status').notNull().default('creating'),
    lastError: text('last_error'),
    commandId: uuid('command_id'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('host_databases_node_name_idx').on(t.nodeId, t.name),
    uniqueIndex('host_databases_cluster_name_idx')
      .on(t.clusterId, t.namespace, t.name)
      .where(sql`${t.clusterId} IS NOT NULL`),
    index('host_databases_ws_idx').on(t.workspaceId),
  ],
)
