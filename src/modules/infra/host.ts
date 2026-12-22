import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import {
  awaitCommandResult,
  getNodePolicy,
  issueCommand,
  loadCommand,
} from './command-service.js'
import { HARDEN_ITEMS, HOST_HARDEN_ACTION, type HardenItem } from './protocol.js'
import { versionAtLeast } from './releases.js'
import type { HostReport } from './schemas.js'
import { effectiveStatus, loadNode, type InfraNodeRow } from './service.js'

/**
 * docs/BARE_HOST.md H1 — inspect a host's security state and apply hardening.
 *
 * The agent does the work (agent-go/host_harden.go); this file decides whether the plane
 * may ASK, and turns what comes back into findings a person can act on. Two rules:
 *
 *  - **The UI never offers what the host would refuse.** Whether a node can be inspected
 *    or hardened is read from what its agent REPORTS (`host.capabilities`, version, distro),
 *    plus the node policy, and every reason it cannot is named.
 *  - **Unknown is not ok.** A finding the agent could not read is `unknown`, never `ok`,
 *    and a hardening run is reported item by item — there is no "hardened" verdict.
 */

export const HOST_MIN_VERSION = '2.11.0'
const INSPECT_CACHE_SECONDS = 30
const INSPECT_WAIT_SECONDS = 45
const HARDEN_TIMEOUT_MS = 600_000

// ---- what the agent sends back ---------------------------------------------------------
//
// Parsed leniently (every field defaulted) so a newer agent adding a field can never turn
// a working page into an error, and an older one omitting one reads as "not reported".

const inspectSchema = z.object({
  distro: z.string().default(''),
  distroVersion: z.string().default(''),
  packageManager: z.string().default(''),
  supported: z.boolean().default(false),
  unsupportedReason: z.string().optional(),
  root: z.boolean().default(false),
  listening: z.array(z.number().int()).default([]),
  webServer: z.boolean().default(false),
  docker: z.boolean().default(false),
  ufw: z
    .object({
      installed: z.boolean().default(false),
      active: z.boolean().default(false),
      defaultIncoming: z.string().optional(),
      rules: z.array(z.string()).default([]),
      error: z.string().optional(),
    })
    .default({}),
  fail2ban: z
    .object({
      installed: z.boolean().default(false),
      active: z.boolean().default(false),
      jails: z.array(z.string()).default([]),
      error: z.string().optional(),
    })
    .default({}),
  unattended: z.object({ installed: z.boolean().default(false), enabled: z.boolean().default(false) }).default({}),
  sshd: z
    .object({
      installed: z.boolean().default(false),
      ports: z.array(z.number().int()).default([]),
      passwordAuthentication: z.string().optional(),
      kbdInteractiveAuthentication: z.string().optional(),
      permitRootLogin: z.string().optional(),
      pubkeyAuthentication: z.string().optional(),
      includesDropIns: z.boolean().default(false),
      error: z.string().optional(),
    })
    .default({}),
  loginUsers: z.array(z.string()).default([]),
  keyUsers: z.array(z.string()).default([]),
  managed: z.array(z.string()).default([]),
  allowHarden: z.boolean().default(false),
})
export type HostInspection = z.infer<typeof inspectSchema>

const hardenReportSchema = z.object({
  items: z
    .array(
      z.object({
        item: z.string(),
        status: z.enum(['applied', 'already', 'skipped', 'failed']),
        detail: z.string().default(''),
      }),
    )
    .default([]),
  notes: z.array(z.string()).default([]),
})
export type HardenReport = z.infer<typeof hardenReportSchema>

// ---- support -----------------------------------------------------------------------------

export interface HostSupport {
  /** host-inspect can be sent */
  inspect: boolean
  /** host-harden can be sent (agent opted in, policy allows, OS supported) */
  harden: boolean
  /** why `inspect` is false */
  inspectReason: string | null
  /**
   * why `harden` is false, as a code the UI turns into the one thing to do about it:
   * agent_too_old · not_linux · harden_not_enabled · unsupported_os · os_not_reported ·
   * policy · offline
   */
  hardenBlock: { code: string; message: string } | null
}

const SUPPORTED: Record<string, (v: string) => boolean> = {
  ubuntu: (v) => v === '22.04' || v === '24.04',
  debian: (v) => v === '12' || v.startsWith('12.'),
}

export function osSupported(host: HostReport | null): { ok: boolean; reason: string | null } {
  if (!host?.distro || !host.packageManager) return { ok: false, reason: null }
  const check = SUPPORTED[host.distro.toLowerCase()]
  if (host.packageManager === 'apt' && check?.(host.distroVersion ?? '')) return { ok: true, reason: null }
  return {
    ok: false,
    reason: `${host.distro} ${host.distroVersion ?? ''} is not supported yet — Ubuntu 22.04 / 24.04 and Debian 12 are`.replace(
      /\s+/g,
      ' ',
    ),
  }
}

export function hostSupport(node: InfraNodeRow, policyAllowsHarden: boolean): HostSupport {
  const host = (node.host ?? null) as HostReport | null
  const caps = host?.capabilities ?? []
  const offline = effectiveStatus(node) === 'offline'
  const enrolled = Boolean(node.agentTokenHash)

  let inspectReason: string | null = null
  if (!enrolled) inspectReason = 'No agent is enrolled on this node.'
  else if (offline) inspectReason = 'The agent is offline.'
  else if (!caps.includes('host.inspect'))
    inspectReason = versionAtLeast(node.agentVersion, HOST_MIN_VERSION)
      ? 'This agent does not report host inspection — it runs on Linux only.'
      : `The agent is ${node.agentVersion ?? 'unknown'}; host security needs ${HOST_MIN_VERSION} or later. Update it from Fleet Agents → Updates.`

  let hardenBlock: HostSupport['hardenBlock'] = null
  const os = osSupported(host)
  if (inspectReason) hardenBlock = { code: offline ? 'offline' : 'agent_too_old', message: inspectReason }
  else if (!caps.includes('host.harden'))
    hardenBlock = {
      code: 'harden_not_enabled',
      message:
        'The host owner has not allowed hardening. Re-run the install command on the host with --allow-harden (keep any other --allow-* flags it already had).',
    }
  else if (!os.ok)
    hardenBlock = os.reason
      ? { code: 'unsupported_os', message: os.reason }
      : { code: 'os_not_reported', message: 'The agent has not reported this host’s distribution yet.' }
  else if (!policyAllowsHarden)
    hardenBlock = { code: 'policy', message: 'This node’s command policy does not allow host-harden.' }

  return { inspect: !inspectReason, harden: !hardenBlock, inspectReason, hardenBlock }
}

// ---- findings ----------------------------------------------------------------------------

export type FindingState = 'ok' | 'attention' | 'blocked' | 'unknown' | 'not_applicable'

export interface Finding {
  item: HardenItem
  title: string
  state: FindingState
  /** what is true now, in a sentence */
  detail: string
  /** what applying it will do, for the confirmation */
  effect: string
  /** part of "Apply recommended" */
  recommended: boolean
}

/**
 * One finding per hardening item, derived from the inspection only. `blocked` means the
 * agent would refuse or skip it as things stand (no key for keys-only SSH, sshd config that
 * ignores drop-ins); the detail says what to do first.
 */
export function findingsFrom(r: HostInspection): Finding[] {
  const sshd = r.sshd
  const sshUnknown = sshd.installed && Boolean(sshd.error)
  const dropInBlock = sshd.installed && !sshd.error && !sshd.includesDropIns
  const ports = sshd.ports.length ? sshd.ports.map((p) => `${p}/tcp`).join(', ') : 'none'
  const out: Finding[] = []

  out.push({
    item: 'unattended',
    title: 'Automatic security updates',
    state: r.unattended.enabled ? 'ok' : 'attention',
    detail: r.unattended.enabled
      ? 'unattended-upgrades installs security updates every day.'
      : r.unattended.installed
        ? 'unattended-upgrades is installed but turned off.'
        : 'Security updates are installed only when somebody runs apt.',
    effect: 'Installs unattended-upgrades and turns on the daily run, using the distribution’s own security origins.',
    recommended: true,
  })

  const sshJail = r.fail2ban.jails.includes('sshd')
  out.push({
    item: 'fail2ban',
    title: 'Ban repeated SSH login failures',
    state: !sshd.installed ? 'not_applicable' : sshUnknown ? 'unknown' : sshJail && r.fail2ban.active ? 'ok' : 'attention',
    detail: !sshd.installed
      ? 'No SSH server is installed.'
      : sshJail && r.fail2ban.active
        ? 'fail2ban is running with an sshd jail.'
        : r.fail2ban.installed
          ? 'fail2ban is installed but has no sshd jail running.'
          : 'Password guessing against SSH is not slowed down.',
    effect: 'Installs fail2ban and bans an address for 1 hour after 5 failed SSH logins in 10 minutes.',
    recommended: true,
  })

  const rootSafe = ['no', 'prohibit-password', 'without-password', 'forced-commands-only'].includes(
    sshd.permitRootLogin ?? '',
  )
  out.push({
    item: 'ssh-no-root-password',
    title: 'No root login with a password',
    state: !sshd.installed
      ? 'not_applicable'
      : sshUnknown || !sshd.permitRootLogin
        ? 'unknown'
        : rootSafe
          ? 'ok'
          : dropInBlock
            ? 'blocked'
            : 'attention',
    detail: !sshd.installed
      ? 'No SSH server is installed.'
      : sshUnknown
        ? `Could not read sshd’s settings: ${sshd.error}`
        : rootSafe
          ? `Root cannot log in with a password (PermitRootLogin ${sshd.permitRootLogin}).`
          : dropInBlock
            ? 'Root can log in with a password, and sshd_config does not read /etc/ssh/sshd_config.d — add the Include line first.'
            : 'Root can log in with a password.',
    effect: 'Sets PermitRootLogin prohibit-password in a drop-in of Ibrahim’s own. Root keeps key access.',
    recommended: true,
  })

  const keysOnly = sshd.passwordAuthentication === 'no' && sshd.kbdInteractiveAuthentication !== 'yes'
  const noKey = r.keyUsers.length === 0
  const firstUser = r.loginUsers.find((u) => u !== 'root') ?? r.loginUsers[0] ?? 'a login user'
  out.push({
    item: 'ssh-keys-only',
    title: 'SSH with keys only',
    state: !sshd.installed
      ? 'not_applicable'
      : sshUnknown || !sshd.passwordAuthentication
        ? 'unknown'
        : keysOnly
          ? 'ok'
          : noKey || dropInBlock
            ? 'blocked'
            : 'attention',
    detail: !sshd.installed
      ? 'No SSH server is installed.'
      : sshUnknown
        ? `Could not read sshd’s settings: ${sshd.error}`
        : keysOnly
          ? 'Passwords are refused; SSH accepts keys only.'
          : noKey
            ? `SSH accepts passwords, and no login user has a key in authorized_keys — add a key for ${firstUser} first, or this would lock everybody out.`
            : dropInBlock
              ? 'SSH accepts passwords, and sshd_config does not read /etc/ssh/sshd_config.d — add the Include line first.'
              : `SSH accepts passwords. Users with a key: ${r.keyUsers.join(', ')}.`,
    effect:
      'Turns password and keyboard-interactive login off. Sessions already open stay open; the agent refuses if nobody has a key.',
    // never part of "Apply recommended": it changes how people log in, so it is chosen on purpose
    recommended: false,
  })

  const ufwOn = r.ufw.active && r.ufw.defaultIncoming === 'deny'
  const willAllow = [...sshd.ports.map((p) => `${p}/tcp (ssh)`), ...(r.webServer ? ['80/tcp', '443/tcp'] : [])]
  out.push({
    item: 'ufw',
    title: 'Firewall (UFW)',
    state: r.ufw.error ? 'unknown' : ufwOn ? 'ok' : sshd.installed && sshd.ports.length === 0 ? 'blocked' : 'attention',
    detail: r.ufw.error
      ? `Could not read UFW: ${r.ufw.error}`
      : ufwOn
        ? `On, denying inbound by default. ${r.ufw.rules.length} rule${r.ufw.rules.length === 1 ? '' : 's'}.`
        : sshd.installed && sshd.ports.length === 0
          ? 'Off. sshd’s port could not be read, so a firewall will not be enabled (it could block SSH).'
          : r.ufw.installed
            ? 'UFW is installed but off — every listening port is reachable.'
            : 'No firewall — every listening port is reachable.',
    effect: `Allows ${willAllow.length ? willAllow.join(', ') : 'nothing'} first, then denies all other inbound traffic. SSH port(s) read live: ${ports}.`,
    recommended: true,
  })
  return out
}

// ---- issue + read ------------------------------------------------------------------------

const inspectKey = (nodeId: string) => `host-inspect:${nodeId}`

export interface InspectAnswer {
  observedAt: string
  report: HostInspection
  findings: Finding[]
}

export async function inspectHost(
  app: FastifyInstance,
  workspaceId: string,
  node: InfraNodeRow,
  userId: string,
  refresh: boolean,
): Promise<InspectAnswer> {
  if (!refresh) {
    const cached = await app.redis.get(inspectKey(node.id))
    if (cached) return JSON.parse(cached) as InspectAnswer
  }
  const { row } = await issueCommand({
    redis: app.redis,
    workspaceId,
    nodeId: node.id,
    action: 'host-inspect',
    params: {},
    actor: { type: 'user', id: userId },
    timeoutMs: 60_000,
  })
  const res = await awaitCommandResult(row.id, INSPECT_WAIT_SECONDS)
  if (res.status !== 'ok') {
    throw errors.conflict(
      'inspect_failed',
      res.status === 'timeout'
        ? 'The agent did not answer in time — it may be busy or reconnecting. Try again.'
        : `The agent could not inspect this host: ${res.stderr || res.status}`,
    )
  }
  let report: HostInspection
  try {
    report = inspectSchema.parse(JSON.parse(res.stdout))
  } catch {
    throw errors.conflict('inspect_unreadable', 'The agent answered with something that is not an inspection report')
  }
  const answer: InspectAnswer = { observedAt: new Date().toISOString(), report, findings: findingsFrom(report) }
  await app.redis.set(inspectKey(node.id), JSON.stringify(answer), 'EX', INSPECT_CACHE_SECONDS)
  return answer
}

export function readHardenReport(stdout: string): HardenReport | null {
  try {
    return hardenReportSchema.parse(JSON.parse(stdout))
  } catch {
    return null
  }
}

// ---- routes ------------------------------------------------------------------------------

const hardenBodySchema = z.object({
  items: z.array(z.enum(HARDEN_ITEMS)).min(1).max(HARDEN_ITEMS.length),
  extraPorts: z.array(z.number().int().min(1).max(65535)).max(20).optional(),
})

export function registerHostRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  /** What the UI may offer on this node, and why not. Free: reads the stored heartbeat. */
  app.get('/infra/nodes/:id/host/support', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    const policy = await getNodePolicy(req.workspaceId!, id)
    return {
      ...hostSupport(node, policy.allowedActions.includes(HOST_HARDEN_ACTION)),
      items: HARDEN_ITEMS,
      minVersion: HOST_MIN_VERSION,
    }
  })

  /**
   * Inspect the host. A GET that issues a read-only command: cached for 30s so opening
   * the page twice does not queue two commands; `?refresh=1` bypasses it.
   */
  app.get('/infra/nodes/:id/host/inspect', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const refresh = ['1', 'true'].includes(String((req.query as { refresh?: unknown }).refresh ?? ''))
    const node = await loadNode(req.workspaceId!, id)
    const support = hostSupport(node, false)
    if (!support.inspect) throw errors.conflict('host_inspect_unavailable', support.inspectReason ?? 'unavailable')
    return inspectHost(app, req.workspaceId!, node, req.auth!.userId, refresh)
  })

  /**
   * Apply hardening items. Admin only, and the only issuer of `host-harden`. Answers 202
   * with the command id at once — installing packages takes minutes — and the result is
   * read from GET …/host/harden/:commandId.
   */
  app.post(
    '/infra/nodes/:id/host/harden',
    { preHandler: guards.admin, config: { requireIdempotency: true } },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const body = hardenBodySchema.parse(req.body ?? {})
      const node = await loadNode(req.workspaceId!, id)
      const policy = await getNodePolicy(req.workspaceId!, id)
      const support = hostSupport(node, policy.allowedActions.includes(HOST_HARDEN_ACTION))
      if (support.hardenBlock) throw errors.conflict(support.hardenBlock.code, support.hardenBlock.message)
      const { row } = await issueCommand({
        redis: app.redis,
        workspaceId: req.workspaceId!,
        nodeId: id,
        action: HOST_HARDEN_ACTION,
        params: { items: body.items, ...(body.extraPorts?.length ? { extraPorts: body.extraPorts } : {}) },
        actor: { type: 'user', id: req.auth!.userId },
        timeoutMs: HARDEN_TIMEOUT_MS,
        ip: req.ip,
        fromHostRoute: true,
      })
      await app.redis.del(inspectKey(id))
      return reply.status(202).send({ commandId: row.id })
    },
  )

  /** A hardening run: the command's state, and its per-item report once it finished. */
  app.get('/infra/nodes/:id/host/harden/:commandId', { preHandler: guards.read }, async (req) => {
    const { id, commandId } = req.params as { id: string; commandId: string }
    if (!z.string().uuid().safeParse(commandId).success) throw errors.badRequest('invalid_command', 'commandId must be a uuid')
    await loadNode(req.workspaceId!, id)
    const cmd = await loadCommand(req.workspaceId!, commandId)
    if (cmd.nodeId !== id || cmd.action !== HOST_HARDEN_ACTION) throw errors.notFound('command', commandId)
    const done = !['pending', 'dispatched'].includes(cmd.status)
    const report = done && cmd.result?.stdout ? readHardenReport(cmd.result.stdout) : null
    if (done) await app.redis.del(inspectKey(id))
    return {
      commandId,
      status: cmd.status,
      done,
      issuedAt: cmd.issuedAt,
      report,
      // a rejection or a crash has no report; its own words are the explanation
      error: done && !report ? cmd.result?.stderr || cmd.result?.stdout || cmd.status : null,
    }
  })
}
