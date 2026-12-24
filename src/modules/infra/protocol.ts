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
  /**
   * docs/BARE_HOST.md H1 — read the host's security state: distro, listening ports, UFW,
   * fail2ban, automatic upgrades, the effective sshd settings, and which login users
   * have an SSH key. Read-only, so always allowed.
   */
  'host-inspect',
  /**
   * docs/BARE_HOST.md H1 — apply items from a closed list (firewall, fail2ban, automatic
   * upgrades, SSH lockdown). Typed, so not dual control; but it is issued ONLY through
   * POST /infra/nodes/:id/host/harden (admin), never the generic command route, so a
   * workflow or remediation picker can never name it. The agent also needs --allow-harden.
   */
  'host-harden',
  /**
   * docs/BARE_HOST.md W1 — install or remove one item of the agent's closed catalog (nginx,
   * php@8.1–8.4, composer). The plane can only NAME an id; the repository, its pinned
   * signing key and the secure defaults live in the agent. Needs --allow-web.
   */
  'host-package',
  /**
   * docs/BARE_HOST.md W1 + W2 — one nginx site from structured params (static · proxy ·
   * redirect · php). The agent renders the server block and, for PHP, an FPM pool running
   * as the site's own user; nothing here is config text, so it is not dual control.
   */
  'web-site',
  /** docs/BARE_HOST.md W1 — reload / restart the web server after `nginx -t` passes. */
  'web-server',
  /** docs/BARE_HOST.md W1 — read-only: server, config test, managed + unmanaged sites, PHP, catalog. */
  'web-status',
  /**
   * docs/BARE_HOST.md W4 — free-text directives inside one managed site (nginx/Apache).
   * DUAL CONTROL, and issued only by the approve route, pinned to a hash of the text.
   */
  'web-snippet',
  /**
   * docs/BARE_HOST.md W4 — a long-running command as a systemd unit, as a non-root user.
   * The command is arbitrary code: DUAL CONTROL, issued only by the approve route.
   */
  'host-process',
  /** docs/BARE_HOST.md W4 — start/stop/restart a process Ibrahim wrote. Runs nothing new. */
  'host-process-control',
  /**
   * docs/BARE_HOST.md BK — dump one database or some site paths, gzip (and age-encrypt to the
   * operator's PUBLIC key), and stream it into presigned part URLs on the customer's storage.
   * Issued only by the backup scheduler / Run now route; the agent also needs --allow-backup.
   */
  'host-backup',
  /**
   * docs/BARE_HOST.md BK — restore a run: a database in place (dual control on the plane), files
   * beside the live ones (`<path>.restore-<id>`), and a separate `swap` op that puts them in.
   * Issued only by the restore routes.
   */
  'host-restore',
  /**
   * One-click databases — create one database from the agent's closed catalog as a Docker
   * container with its own volume. The plane NAMES an engine, a version, a name, a port, who
   * may reach it and a memory cap; the image, its environment and its health check live in
   * the agent (agent-go/database.go), and the password is fetched by the agent, never sent
   * here. Typed, so not dual control. Issued only by the node's Databases routes; the agent
   * also needs --allow-database.
   */
  'host-database',
  /** start · stop · restart · remove (container and data) · logs, for a database Ibrahim made. */
  'host-database-control',
] as const
export type CommandAction = (typeof COMMAND_ACTIONS)[number]

/**
 * Read-only actions allowed on every enrolled node without a policy row (§3.4).
 * `file-list` is deliberately excluded: any file action leaks host layout, so it
 * requires an explicit `allowedPaths` entry like the mutating file actions do.
 */
export const ALWAYS_ALLOWED_ACTIONS: readonly CommandAction[] = [
  'logs',
  'service-status',
  'collect',
  'caddy-certs',
  'host-inspect',
  'web-status',
]

/** RCE-grade actions — off by default, per-node opt-in plus a second approver (§2.4). */
export const DUAL_CONTROL_ACTIONS: readonly CommandAction[] = ['run-script', 'run-powershell', 'reboot', 'web-snippet', 'host-process']

/**
 * Free text that becomes code or config on a host. These need a second approver no
 * matter what a node's stored policy says (a policy row saved before they existed lists
 * no `requiresApproval` for them), and only their own approve routes may issue them.
 */
export const ALWAYS_DUAL_ACTIONS: readonly CommandAction[] = ['web-snippet', 'host-process']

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

/** docs/BARE_HOST.md H1 — host hardening; the admin host route is its only issuer. */
export const HOST_HARDEN_ACTION: CommandAction = 'host-harden'

/** docs/BARE_HOST.md BK — issued only by the backup module, never the generic command route. */
export const BACKUP_ACTIONS: readonly CommandAction[] = ['host-backup', 'host-restore']
/** One-click databases — issued only by the node's Databases routes. */
export const DATABASE_ACTIONS: readonly CommandAction[] = ['host-database', 'host-database-control']
/**
 * The engines and versions `host-database` accepts, newest first (agent-go/database.go holds
 * the image behind each). A version here the agent does not know is refused by the agent.
 */
export const DATABASE_ENGINES = {
  postgres: ['17', '16', '15'],
  mysql: ['8.4', '8.0'],
  mariadb: ['11.4', '10.11'],
  mongodb: ['8.0', '7.0'],
  redis: ['8.0', '7.4'],
  elasticsearch: ['9', '8'],
  clickhouse: ['25.8', '25.3', '24.8'],
} as const
export type DatabaseEngine = keyof typeof DATABASE_ENGINES
export const DATABASE_ENGINE_IDS = Object.keys(DATABASE_ENGINES) as [DatabaseEngine, ...DatabaseEngine[]]
export const DATABASE_NAME_RE = /^[a-z][a-z0-9-]{0,27}$/

export const BACKUP_KINDS = ['mysql', 'postgres', 'files'] as const
export type BackupKind = (typeof BACKUP_KINDS)[number]
/** an age X25519 recipient (public key) */
export const AGE_RECIPIENT_RE = /^age1[02-9ac-hj-np-z]{58}$/
export const BACKUP_DB_RE = /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,63}$/

/** The closed list `host-harden` accepts, in the order the agent applies them. */
export const HARDEN_ITEMS = ['unattended', 'fail2ban', 'ssh-no-root-password', 'ssh-keys-only', 'ufw'] as const
export type HardenItem = (typeof HARDEN_ITEMS)[number]

/** docs/BARE_HOST.md W1 + W2 — the ids `host-package` accepts (agent-go/catalog.go). */
export const CATALOG_IDS = [
  'nginx',
  'apache',
  'caddy',
  'traefik',
  'php@8.1',
  'php@8.2',
  'php@8.3',
  'php@8.4',
  'node@20',
  'node@22',
  'node@24',
  'java@17',
  'java@21',
  'composer',
] as const
export const WEB_SERVERS = ['nginx', 'apache', 'caddy', 'traefik'] as const
export type WebServer = (typeof WEB_SERVERS)[number]
export type CatalogId = (typeof CATALOG_IDS)[number]

export const SITE_KINDS = ['static', 'proxy', 'redirect', 'php'] as const
export const PHP_VERSIONS = ['8.1', '8.2', '8.3', '8.4'] as const
export const PHP_PRESETS = ['plain', 'laravel', 'wordpress'] as const
/** a document root stays under one of these (the agent re-checks) */
export const WEB_ROOTS = ['/srv/www', '/var/www'] as const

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

/** a clean absolute path under a web root, no `.`/`..` segments (agent-go/web_nginx.go validRoot) */
export const webRoot = z
  .string()
  .max(255)
  .regex(/^\/[A-Za-z0-9._/-]+$/, 'root must be an absolute path of letters, digits, . _ - /')
  .refine((p) => !p.split('/').some((seg) => seg === '.' || seg === '..'), 'root must not contain . or ..')
  .refine((p) => !p.endsWith('/') && !p.includes('//'), 'root must be a clean path')
  .refine((p) => WEB_ROOTS.some((base) => p.startsWith(`${base}/`)), `root must be under ${WEB_ROOTS.join(' or ')}`)

/**
 * What the agent accepts for one site — mirrors `decodeSite`. Every value here can reach
 * an nginx file, so each is a pattern, never free text.
 */
const webSiteParams = z
  .object({
    /** optional: the agent uses whichever one server the host runs, and refuses a mismatch */
    server: z.enum(WEB_SERVERS).optional(),
    name: siteName,
    hosts: z.array(hostname).max(100),
    kind: z.enum(SITE_KINDS).optional(),
    spec: z
      .object({
        root: webRoot.optional(),
        port: z.number().int().min(1).max(65535).optional(),
        /** W4: proxy to whatever port `ibrahim-agent upstream <app>` last set */
        app: siteName.optional(),
        to: z
          .string()
          .max(500)
          .regex(/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~%/+=&?#-]*)?$/, 'redirect target must be a plain http(s) URL')
          .optional(),
        code: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).optional(),
        keepPath: z.boolean().optional(),
        phpVersion: z.enum(PHP_VERSIONS).optional(),
        preset: z.enum(PHP_PRESETS).optional(),
      })
      .strict()
      .optional(),
    options: z
      .object({
        maxUploadMb: z.number().int().min(1).max(2048).optional(),
        securityHeaders: z.boolean().optional(),
        basicAuth: z
          .object({
            user: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
            /** a crypt hash ($6$ SHA-512 or bcrypt), never a password */
            hash: z.string().regex(/^(\$6\$(rounds=[0-9]{4,9}\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{86}|\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53})$/),
          })
          .optional(),
      })
      .strict()
      .optional(),
    /** T1: agent ACME for nginx/Apache; Caddy and Traefik use their own */
    tls: z
      .object({
        enabled: z.boolean(),
        forceHttps: z.boolean().optional(),
        email: z.string().email().max(254).optional(),
        ca: z.enum(['letsencrypt', 'letsencrypt-staging']).optional(),
      })
      .strict()
      .optional(),
    remove: z.boolean().optional(),
  })
  .superRefine((p, ctx) => {
    if (p.remove) return
    if (p.hosts.length === 0) ctx.addIssue({ code: 'custom', path: ['hosts'], message: 'a site needs at least one hostname' })
    if (!p.kind) ctx.addIssue({ code: 'custom', path: ['kind'], message: 'kind is required' })
  })

/** docs/BARE_HOST.md BK — what a backup reads; the agent re-checks both shapes */
const backupPath = z
  .string()
  .max(255)
  .regex(/^\/[A-Za-z0-9._/-]+$/)
  .refine((p) => !p.split('/').some((s) => s === '.' || s === '..') && !p.endsWith('/') && !p.includes('//'), 'a clean path')
  .refine((p) => WEB_ROOTS.some((b) => p.startsWith(`${b}/`)), `under ${WEB_ROOTS.join(' or ')}`)
export const backupTarget = z
  .object({ database: z.string().regex(BACKUP_DB_RE).optional(), paths: z.array(backupPath).min(1).max(20).optional() })
  .strict()
  .refine((t) => Boolean(t.database) !== Boolean(t.paths), 'name a database or some paths, not both')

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
  'host-inspect': z.object({}),
  'host-package': z.object({ id: z.enum(CATALOG_IDS), remove: z.boolean().optional() }),
  'web-site': webSiteParams,
  'web-server': z.object({ server: z.enum(WEB_SERVERS).optional(), op: z.enum(['reload', 'restart', 'defaults', 'renew']) }),
  'web-status': z.object({}),
  'web-snippet': z.object({ name: siteName, text: z.string().max(16_384) }),
  'host-process': z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,27}$/),
    remove: z.boolean().optional(),
    user: z
      .string()
      .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
      .refine((u) => u !== 'root', 'never root')
      .optional(),
    cwd: z.string().max(255).optional(),
    command: z.string().max(4096).optional(),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), z.string().max(4096).regex(/^[^\n\r\0]*$/)).optional(),
  }),
  'host-process-control': z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,27}$/),
    op: z.enum(['start', 'stop', 'restart', 'remove']),
  }),
  'host-backup': z.object({
    runId: z.string().uuid(),
    kind: z.enum(BACKUP_KINDS),
    target: backupTarget,
    encryptTo: z.string().regex(AGE_RECIPIENT_RE).optional(),
    /** the first part URLs; the agent asks POST /infra/agent/backups/:runId/parts for more */
    parts: z.array(z.object({ n: z.number().int().min(1).max(10_000), url: z.string().url().max(8192) })).max(64),
  }),
  'host-restore': z.object({
    runId: z.string().uuid(),
    kind: z.enum(BACKUP_KINDS),
    target: backupTarget,
    op: z.enum(['restore', 'swap']),
    url: z.string().url().max(8192).optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    encrypted: z.boolean().optional(),
  }),
  'host-database': z
    .object({
      id: z.string().uuid(),
      name: z.string().regex(DATABASE_NAME_RE),
      engine: z.enum(DATABASE_ENGINE_IDS),
      version: z.string().max(16),
      port: z.number().int().min(1024).max(65535),
      /** ClickHouse's native protocol, beside its HTTP port */
      secondaryPort: z.number().int().min(1024).max(65535).optional(),
      access: z.enum(['local', 'public']),
      memoryMb: z.number().int().min(128).max(1_048_576).optional(),
    })
    .refine((p) => (DATABASE_ENGINES[p.engine] as readonly string[]).includes(p.version), 'not a version of that engine'),
  'host-database-control': z.object({
    id: z.string().uuid(),
    name: z.string().regex(DATABASE_NAME_RE),
    op: z.enum(['start', 'stop', 'restart', 'remove', 'logs']),
    tail: z.number().int().min(1).max(1000).optional(),
  }),
  'host-harden': z.object({
    items: z.array(z.enum(HARDEN_ITEMS)).min(1).max(HARDEN_ITEMS.length),
    /** extra inbound TCP ports UFW should allow beside SSH (and 80/443 when a web server is there) */
    extraPorts: z.array(z.number().int().min(1).max(65535)).max(20).optional(),
  }),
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
