import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto'
import { z } from 'zod'

/**
 * PLAN_2 §3 — agent protocol v2. This file is the single source of truth for the
 * command envelope, the per-action parameter shapes, and the result payload; the
 * Go agent (`backend-service/agent-go`) mirrors it — `canonical.go` must stay byte-identical
 * to `canonicalJson` here. Keep it dependency-free apart from zod and node:crypto — no db,
 * no vault, no fastify.
 *
 * Invariant (PLAN_2 §2.2): a stolen agent token must not be enough to actuate. The
 * plane signs every envelope with a per-workspace Ed25519 key and the agent verifies
 * it against the public key served by GET /infra/agent/pubkey.
 */

// ---- action set (§3.4) ---------------------------------------------------------------

export const COMMAND_ACTIONS = [
  'logs',
  'service-status',
  'restart-service',
  'stop-service',
  'start-service',
  'docker-restart',
  'docker-stop',
  'docker-start',
  /** reclaim disk: unused images (+ build cache) older than N hours — typed, so no run-script */
  'docker-prune',
  /** merge json-file log rotation into /etc/docker/daemon.json, optionally restart dockerd */
  'docker-log-config',
  'pm2-restart',
  'pm2-stop',
  'run-script',
  'run-powershell',
  'file-list',
  'file-read',
  'file-write',
  'file-delete',
  'file-fetch',
  'file-push',
  'terminal-open',
  'reboot',
  'collect',
  /**
   * PLAN_7 T1 — re-read the telemetry config now instead of on the next heartbeat.
   * Carries no shell body and touches nothing outside the collector config dir, so it
   * is NOT dual-control; it is still allowlisted per node like every other action.
   */
  'telemetry-apply',
  /**
   * DATADOG_IMPLT_2 O5 — replace the agent binary with a signed release. Issued only by a
   * rollout (never through POST /infra/nodes/:id/commands), admin-started and audited: it
   * replaces the program that executes every other command, so it is not a routine action.
   */
  'agent-upgrade',
  /**
   * docs/PLAN.md §5.4 — point hostnames at one application's upstream through Caddy.
   * Structured params only (an app name and a hostname list); the agent renders the
   * site file itself, so this can route a name to an app and do nothing else. Not
   * dual control: the code behind the upstream is the approved deploy script's.
   */
  'caddy-site',
  /** docs/PLAN.md §5.4 — read what Caddy holds and last said for some hostnames. Read-only. */
  'caddy-certs',
] as const
export type CommandAction = (typeof COMMAND_ACTIONS)[number]

/**
 * Read-only actions allowed on every enrolled node without a policy row (§3.4).
 * `file-list` is deliberately excluded: any file action leaks host layout, so it
 * requires an explicit `allowedPaths` entry like the mutating file actions do.
 */
export const ALWAYS_ALLOWED_ACTIONS: readonly CommandAction[] = ['logs', 'service-status', 'collect', 'caddy-certs']

/** RCE-grade actions — off by default, per-node opt-in plus a second approver (§2.4). */
export const DUAL_CONTROL_ACTIONS: readonly CommandAction[] = ['run-script', 'run-powershell', 'reboot']

/** Actions whose params name a service/unit, checked against policy.allowedServices. */
export const SERVICE_ACTIONS: readonly CommandAction[] = [
  'service-status',
  'restart-service',
  'stop-service',
  'start-service',
]

/** Actions whose params carry a filesystem path, checked against policy.allowedPaths. */
export const PATH_ACTIONS: readonly CommandAction[] = [
  'file-list',
  'file-read',
  'file-write',
  'file-delete',
  'file-fetch',
  'file-push',
]

/**
 * P6 bulk transfer (§P6). The bytes travel between the host and object storage
 * directly; the plane only ever hands over a presigned URL, so a 1 GB artefact
 * never sits in a Fastify request buffer.
 */
export const TRANSFER_ACTIONS: readonly CommandAction[] = ['file-fetch', 'file-push']

/**
 * P6 interactive shell over the agent channel. NOT in DUAL_CONTROL_ACTIONS: it is
 * the agent-side twin of the SSH bridge, which has always been admin-gated without
 * a second approver, and requiring one only here would push operators back to SSH —
 * the very path P6 exists to retire. The gates it does carry: Admin+ on the route,
 * an explicit per-node allowlist entry (it is not read-only, so it is never
 * implicitly allowed), and a host-local `IBRAHIM_ALLOW_TERMINAL=1` on the agent.
 */
export const TERMINAL_ACTION: CommandAction = 'terminal-open'

/** PLAN_7 T1 — nudge the collector supervisor to reconcile against the plane now. */
export const TELEMETRY_APPLY_ACTION: CommandAction = 'telemetry-apply'

/** DATADOG_IMPLT_2 O5 — in-place binary upgrade; rollouts are its only issuer. */
export const AGENT_UPGRADE_ACTION: CommandAction = 'agent-upgrade'

// ---- per-action params ---------------------------------------------------------------

const unitName = z.string().min(1).max(255).regex(/^[A-Za-z0-9._@\-\\ ]+$/, 'invalid service name')
const containerRef = z.string().min(1).max(255).regex(/^[A-Za-z0-9._\-/]+$/, 'invalid container ref')
// absolute POSIX or Windows path, no traversal segments — the agent re-checks its own allowlist
const absPath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^(\/|[A-Za-z]:[\\/])/, 'path must be absolute')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'path must not contain ".."')

const serviceParams = z.object({ service: unitName })
const dockerParams = z.object({ container: containerRef })
const pm2Params = z.object({ process: z.string().min(1).max(255) })

/** the agent re-checks both with the same patterns (agent-go/caddy.go) */
const siteName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'invalid site name')
const hostname = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'invalid hostname')

export const commandParamsByAction = {
  // v1 compatibility: log streaming keeps the requestId relay contract (§14.1)
  logs: z
    .object({
      requestId: z.string().uuid(),
      container: containerRef.optional(),
      unit: unitName.optional(),
    })
    .refine((p) => Boolean(p.container) !== Boolean(p.unit), 'provide exactly one of container or unit'),
  'service-status': serviceParams,
  'restart-service': serviceParams,
  'stop-service': serviceParams,
  'start-service': serviceParams,
  'docker-restart': dockerParams,
  'docker-stop': dockerParams,
  'docker-start': dockerParams,
  'docker-prune': z.object({
    /** image creation age, the same clock `docker image prune --filter until=` uses */
    olderThanHours: z.number().int().min(0).max(8760).default(168),
    buildCache: z.boolean().default(true),
  }),
  'docker-log-config': z.object({
    maxSize: z.string().regex(/^[1-9][0-9]{0,5}[kmg]$/, 'size like 50m').default('50m'),
    maxFile: z.number().int().min(1).max(100).default(3),
    /** restarting dockerd bounces every container on the host — opt-in */
    restart: z.boolean().default(false),
  }),
  'pm2-restart': pm2Params,
  'pm2-stop': pm2Params,
  'run-script': z.object({
    script: z.string().min(1).max(64_000),
    shell: z.enum(['bash', 'sh']).default('bash'),
    cwd: absPath.optional(),
    /**
     * docs/PLAN.md §5.3 — also send the output as it is written
     * (POST /infra/agent/commands/:id/output). An agent below 2.8.0 ignores it and
     * answers once at the end, exactly as before.
     */
    stream: z.boolean().optional(),
  }),
  'run-powershell': z.object({ script: z.string().min(1).max(64_000), cwd: absPath.optional() }),
  'file-list': z.object({ path: absPath }),
  'file-read': z.object({ path: absPath, maxBytes: z.number().int().min(1).max(10_000_000).default(1_000_000) }),
  'file-write': z.object({
    path: absPath,
    /** base64 — binary-safe and keeps the canonical JSON stable for signing */
    contentBase64: z.string().max(20_000_000),
    mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
  }),
  'file-delete': z.object({ path: absPath }),
  /**
   * Pull an object into `path` from a presigned URL (browser → storage → node).
   * `sha256` is verified on the host after the last byte lands: a resumed download
   * that silently interleaved two objects must fail loudly, not deploy quietly.
   */
  'file-fetch': z.object({
    path: absPath,
    url: z.string().url().max(4096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
    maxBytes: z.number().int().min(1).max(50_000_000_000).optional(),
  }),
  /** Push `path` to a presigned PUT URL (node → storage → browser). */
  'file-push': z.object({
    path: absPath,
    url: z.string().url().max(4096),
    maxBytes: z.number().int().min(1).max(50_000_000_000).optional(),
  }),
  /** Open a pty for an already-authorised terminal session (§P6). */
  'terminal-open': z.object({
    sessionId: z.string().uuid(),
    cols: z.number().int().min(20).max(500).default(80),
    rows: z.number().int().min(5).max(200).default(24),
    shell: z.enum(['bash', 'sh']).default('bash'),
  }),
  reboot: z.object({ delaySeconds: z.number().int().min(0).max(3600).default(0) }),
  collect: z.object({
    collectors: z.array(z.enum(['services', 'processes', 'ssl', 'temps', 'updates', 'pm2'])).min(1).max(6),
  }),
  /**
   * The desired version + hash are advisory: the agent re-fetches the config itself
   * over its own authenticated channel rather than trusting a config carried in a
   * command. That keeps the plane's signing key out of the config-delivery path.
   */
  'telemetry-apply': z.object({
    version: z.number().int().min(0),
    hash: z.string().max(80).optional(),
  }),
  /**
   * The agent trusts nothing here on its own. `manifest` is the release manifest exactly as
   * the platform release key signed it (canonical JSON), and the agent verifies
   * `manifestSignature` against the release public key it fetches over its own channel, finds
   * its own os/arch in it, and requires that entry's sha256 to equal `sha256` — then checks the
   * downloaded bytes against it. So neither a leaked workspace command key nor a replaced object
   * in storage is enough on its own to put a binary on a host.
   */
  'agent-upgrade': z.object({
    version: z.string().min(1).max(60).regex(/^[0-9A-Za-z.+-]+$/, 'invalid version'),
    os: z.enum(['linux', 'darwin', 'windows']),
    arch: z.enum(['amd64', 'arm64']),
    url: z.string().url().max(4096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().min(1).max(512 * 1024 * 1024),
    manifest: z.string().min(2).max(64_000),
    manifestSignature: z.string().regex(/^ed25519:[A-Za-z0-9_-]+$/),
    /** the new binary must pass its own enrollment check within this window, or it is rolled back */
    timeoutSeconds: z.number().int().min(60).max(3600).default(300),
  }),
  'caddy-site': z.object({
    name: siteName,
    hosts: z.array(hostname).max(100),
    remove: z.boolean().optional(),
  }),
  'caddy-certs': z.object({ hosts: z.array(hostname).min(1).max(100) }),
} as const satisfies Record<CommandAction, z.ZodTypeAny>

/** Validate params for an action known only at runtime (rule-triggered issues). */
export function parseParams(action: CommandAction, params: unknown): Record<string, unknown> {
  return commandParamsByAction[action].parse(params ?? {}) as Record<string, unknown>
}

/**
 * Body of POST /infra/nodes/:id/commands. `params` is validated against the
 * action's own schema in a refinement rather than a discriminated union: the
 * union form needs 18 hand-written literal branches and drifts the moment an
 * action is added, whereas this stays keyed off `commandParamsByAction`.
 */
export const commandRequestSchema = z
  .object({
    action: z.enum(COMMAND_ACTIONS),
    params: z.unknown().optional(),
    timeoutMs: z.number().int().min(1000).max(600_000).optional(),
    /** required for DUAL_CONTROL_ACTIONS — a second admin, never the requester */
    approvedBy: z.string().uuid().optional(),
  })
  .superRefine((value, ctx) => {
    const parsed = commandParamsByAction[value.action].safeParse(value.params ?? {})
    if (parsed.success) return
    for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: ['params', ...issue.path] })
  })
  .transform((value) => ({ ...value, params: parseParams(value.action, value.params) }))
export type CommandRequest = z.infer<typeof commandRequestSchema>

// ---- envelope (§3.2) -----------------------------------------------------------------

export const commandActorSchema = z.object({
  type: z.enum(['user', 'rule', 'schedule']),
  id: z.string().nullable(),
})
export type CommandActor = z.infer<typeof commandActorSchema>

/** The signed payload. `signature` is added after signing and excluded from the digest. */
export interface CommandPayload {
  id: string
  nodeId: string
  issuedAt: string
  expiresAt: string
  actor: CommandActor
  action: CommandAction
  params: Record<string, unknown>
  timeoutMs: number
}

export interface CommandEnvelope extends CommandPayload {
  signature: string
}

// ---- result (§3.3) -------------------------------------------------------------------

export const COMMAND_RESULT_STATUSES = ['ok', 'failed', 'rejected', 'timeout'] as const
export type CommandResultStatus = (typeof COMMAND_RESULT_STATUSES)[number]

export const commandResultSchema = z.object({
  status: z.enum(COMMAND_RESULT_STATUSES),
  exitCode: z.number().int().min(-256).max(256).nullable().optional(),
  stdout: z.string().max(1_000_000).optional(),
  stderr: z.string().max(1_000_000).optional(),
  durationMs: z.number().int().min(0).max(24 * 3600_000).optional(),
  agentVersion: z.string().min(1).max(60).optional(),
})
export type CommandResult = z.infer<typeof commandResultSchema>

// ---- canonical JSON + signing --------------------------------------------------------

/**
 * Deterministic serialization: object keys sorted depth-first, no whitespace. Both
 * sides must produce byte-identical input or every signature fails — so this is
 * defined once here and mirrored verbatim in the agent.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/** Signature is `ed25519:<base64url>` over the canonical payload (envelope minus signature). */
export function signCommand(payload: CommandPayload, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem)
  const sig = edSign(null, Buffer.from(canonicalJson(payload), 'utf8'), key)
  return `ed25519:${sig.toString('base64url')}`
}

export function verifyCommand(payload: CommandPayload, signature: string, publicKeyPem: string): boolean {
  if (!signature.startsWith('ed25519:')) return false
  try {
    return edVerify(
      null,
      Buffer.from(canonicalJson(payload), 'utf8'),
      createPublicKey(publicKeyPem),
      Buffer.from(signature.slice('ed25519:'.length), 'base64url'),
    )
  } catch {
    return false
  }
}

/** Strip the signature so a received envelope can be re-digested for verification. */
export function payloadOf(envelope: CommandEnvelope): CommandPayload {
  const { signature: _signature, ...payload } = envelope
  return payload
}
