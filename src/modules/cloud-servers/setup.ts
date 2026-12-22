import type { Redis } from 'ioredis'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { infraCommandResults, infraNodes } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { getNodePolicy, issueCommand } from '../infra/command-service.js'
import { hostSupport, readHardenReport } from '../infra/host.js'
import { webSupport } from '../infra/host-web.js'
import type { OnboardingState } from '../infra/onboarding.js'
import { BACKUP_ACTIONS, HOST_HARDEN_ACTION, type CatalogId, type CommandAction, type HardenItem } from '../infra/protocol.js'
import { effectiveStatus, type InfraNodeRow } from '../infra/service.js'

/**
 * docs/BARE_HOST.md C1 — what a server Ibrahim creates is set up AS: who may SSH in, which
 * web stack, and whether the host is hardened. Chosen in the wizard, stored on the request
 * (`cloud_servers.setup`), approved with it, and turned into three things at create time:
 *
 *   1. the cloud firewall — SSH is closed unless one narrow block was named;
 *   2. the user-data — the root password is always locked, a public key is written only
 *      when one was given, and the agent is installed with exactly the `--allow-*` flags
 *      the preset needs (the host owner's consent, given by whoever asked for the server);
 *   3. the onboarding steps on the node — hardening, then packages, then the web server —
 *      which `tickServerSetup` sends one at a time once the agent reports it can take them.
 *
 * Each step is an ordinary command through `issueCommand`, so the node's policy, the audit
 * and the command history apply exactly as if an admin had pressed the button. A failed
 * step stops the rest (`not_run`): the next one was chosen for the host the failed one was
 * meant to leave behind.
 */

export const STACK_PRESETS = ['none', 'nginx-php', 'nginx-node', 'caddy', 'traefik'] as const
export type StackPreset = (typeof STACK_PRESETS)[number]

export const PRESET_PACKAGES: Record<StackPreset, CatalogId[]> = {
  none: [],
  'nginx-php': ['nginx', 'php@8.3', 'composer'],
  'nginx-node': ['nginx', 'node@22'],
  caddy: ['caddy'],
  traefik: ['traefik'],
}

export const PRESET_LABEL: Record<StackPreset, string> = {
  none: 'Nothing — a bare server',
  'nginx-php': 'nginx + PHP 8.3',
  'nginx-node': 'nginx + Node.js 22',
  caddy: 'Caddy',
  traefik: 'Traefik',
}

/** "Apply recommended" on the Security tab — keys-only SSH is never part of it. */
export const SETUP_HARDEN_ITEMS: HardenItem[] = ['unattended', 'fail2ban', 'ssh-no-root-password', 'ufw']

const PUBLIC_KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,3}(?: [A-Za-z0-9 ._@+:-]{0,100})?$/

/** One block of addresses, narrow enough to be "my IP" and never the world. */
function cidrProblem(cidr: string): string | null {
  const [addr, bits] = cidr.split('/')
  if (!addr || bits === undefined || !/^\d{1,3}$/.test(bits)) return 'write it as an address block, like 203.0.113.7/32'
  const n = Number(bits)
  if (addr.includes(':')) {
    if (!/^[0-9a-f:]+$/i.test(addr) || n > 128) return 'that is not an IPv6 block'
    if (n < 48) return 'an IPv6 block wider than /48 is refused — SSH stays narrow'
    return null
  }
  const parts = addr.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255) || n > 32) return 'that is not an IPv4 block'
  if (n < 24) return 'an IPv4 block wider than /24 is refused — SSH stays narrow'
  return null
}

export const serverSetupSchema = z
  .object({
    preset: z.enum(STACK_PRESETS).default('none'),
    harden: z.boolean().default(true),
    ssh: z
      .object({
        /** off = no SSH port in the firewall at all (the default) */
        mode: z.enum(['off', 'restricted']).default('off'),
        cidr: z.string().trim().max(64).optional(),
        publicKey: z.string().trim().max(2000).optional(),
      })
      .default({ mode: 'off' }),
  })
  .superRefine((v, ctx) => {
    if (v.ssh.mode === 'restricted') {
      if (!v.ssh.cidr) ctx.addIssue({ code: 'custom', path: ['ssh', 'cidr'], message: 'name the address SSH is allowed from' })
      else {
        const problem = cidrProblem(v.ssh.cidr)
        if (problem) ctx.addIssue({ code: 'custom', path: ['ssh', 'cidr'], message: problem })
      }
    }
    if (v.ssh.publicKey && !PUBLIC_KEY_RE.test(v.ssh.publicKey)) {
      ctx.addIssue({ code: 'custom', path: ['ssh', 'publicKey'], message: 'paste one OpenSSH public key (ssh-ed25519 AAAA… comment)' })
    }
  })
export type ServerSetup = z.infer<typeof serverSetupSchema>

export const DEFAULT_SETUP: ServerSetup = { preset: 'none', harden: true, ssh: { mode: 'off' } }

export const readSetup = (raw: unknown): ServerSetup => {
  const parsed = serverSetupSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : DEFAULT_SETUP
}

export const sshCidrOf = (setup: ServerSetup): string | null => (setup.ssh.mode === 'restricted' ? (setup.ssh.cidr ?? null) : null)

/** The `--allow-*` flags the agent is installed with: what the preset will need, nothing more. */
export function agentFlags(setup: ServerSetup): string[] {
  return [
    ...(setup.preset !== 'none' ? ['--allow-web'] : []),
    ...(setup.harden ? ['--allow-harden'] : []),
    // backups are opt-in per policy; the flag is the host owner's consent, which asking for
    // a managed server already is
    '--allow-backup',
  ]
}

/**
 * The cloud-init user-data: the agent install with a single-use join token. The root password
 * is always locked (a Droplet made without a key mails one to the account owner); a public
 * key, when given, is root's only way in — and only from the block the firewall opens.
 */
export function userDataFor(planeApi: string, joinToken: string, setup: ServerSetup = DEFAULT_SETUP): string {
  const key = setup.ssh.publicKey && PUBLIC_KEY_RE.test(setup.ssh.publicKey) ? setup.ssh.publicKey : null
  return [
    '#!/bin/sh',
    'set -eu',
    'passwd -l root || true',
    ...(key
      ? [
          'install -d -m 700 /root/.ssh',
          // the pattern admits no quote, so single quotes are enough
          `printf '%s\\n' '${key}' >> /root/.ssh/authorized_keys`,
          'chmod 600 /root/.ssh/authorized_keys',
        ]
      : []),
    `curl -fsSL ${planeApi}/agent/install.sh | sh -s -- --url ${planeApi} --join-token ${joinToken} ${agentFlags(setup).join(' ')}`.trimEnd(),
    '',
  ].join('\n')
}

// ---- steps --------------------------------------------------------------------------------

export type SetupStepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'not_run'

export interface SetupStep {
  id: string
  label: string
  status: SetupStepStatus
  commandId?: string | null
  detail?: string | null
  startedAt?: string | null
  finishedAt?: string | null
}

export interface SetupState {
  preset: StackPreset
  harden: boolean
  /** the admin who approved the create — the steps are sent in their name */
  approvedBy: string
  steps: SetupStep[]
  finishedAt?: string | null
}

export function setupSteps(setup: ServerSetup): SetupStep[] {
  return [
    ...(setup.harden ? [{ id: 'harden', label: 'Harden the host', status: 'waiting' as const }] : []),
    ...PRESET_PACKAGES[setup.preset].map((p) => ({ id: `package:${p}`, label: `Install ${p.replace('@', ' ')}`, status: 'waiting' as const })),
  ]
}

/** What the node's policy must list for the setup to run, and for what the flags allow later. */
export function setupActions(state: SetupState): CommandAction[] {
  return [
    ...(state.harden ? [HOST_HARDEN_ACTION, 'host-inspect' as CommandAction] : []),
    ...(state.preset !== 'none' ? (['host-package', 'web-site', 'web-server'] as CommandAction[]) : []),
    ...BACKUP_ACTIONS,
  ]
}

const STEP_TIMEOUT_MS = { harden: 600_000, package: 900_000 }
/** how long a created server may take to enroll and report what it can do */
const ENROLL_GRACE_MS = 45 * 60_000

const now = () => new Date().toISOString()

async function save(node: InfraNodeRow, onboarding: OnboardingState, state: SetupState) {
  await db.update(infraNodes).set({ onboarding: { ...onboarding, setup: state } }).where(eq(infraNodes.id, node.id))
}

function stopAfter(state: SetupState, failedIndex: number, detail: string): SetupState {
  return {
    ...state,
    finishedAt: now(),
    steps: state.steps.map((s, i) =>
      i === failedIndex ? { ...s, status: 'failed', detail, finishedAt: now() } : i > failedIndex && s.status === 'waiting' ? { ...s, status: 'not_run' } : s,
    ),
  }
}

/** Read a finished step's result. Null = still out (the command row may say `timeout` early). */
async function settleStep(step: SetupStep): Promise<{ ok: boolean; detail: string } | null> {
  if (!step.commandId) return { ok: false, detail: 'The command was never written.' }
  const [res] = await db.select().from(infraCommandResults).where(eq(infraCommandResults.commandId, step.commandId)).limit(1)
  const limit = step.id === 'harden' ? STEP_TIMEOUT_MS.harden : STEP_TIMEOUT_MS.package
  if (!res) {
    if (Date.now() - new Date(step.startedAt ?? 0).getTime() < limit + 10 * 60_000) return null
    return { ok: false, detail: 'The agent never answered.' }
  }
  if (res.status !== 'ok') return { ok: false, detail: (res.stderr || res.stdout || res.status).slice(0, 500) }
  if (step.id === 'harden') {
    const report = readHardenReport(res.stdout ?? '')
    if (!report) return { ok: false, detail: 'The agent answered without a hardening report.' }
    const failed = report.items.filter((i) => i.status === 'failed')
    const applied = report.items.filter((i) => i.status === 'applied' || i.status === 'already').length
    return failed.length
      ? { ok: false, detail: `${failed.map((f) => `${f.item}: ${f.detail}`).join('; ')}`.slice(0, 500) }
      : { ok: true, detail: `${applied} of ${report.items.length} in place` }
  }
  return { ok: true, detail: 'Installed' }
}

/** Advance one node's setup by at most one transition. */
export async function advanceSetup(redis: Redis, node: InfraNodeRow): Promise<void> {
  const onboarding = node.onboarding as OnboardingState | null
  const state = onboarding?.setup
  if (!onboarding || !state || state.finishedAt) return

  const i = state.steps.findIndex((s) => s.status === 'waiting' || s.status === 'running')
  if (i === -1) {
    await save(node, onboarding, { ...state, finishedAt: now() })
    return
  }
  const step = state.steps[i]!

  if (step.status === 'running') {
    const out = await settleStep(step)
    if (!out) return
    const next = out.ok
      ? { ...state, steps: state.steps.map((s, j) => (j === i ? { ...s, status: 'done' as const, detail: out.detail, finishedAt: now() } : s)) }
      : stopAfter(state, i, out.detail)
    await save(node, onboarding, next)
    if (!out.ok || next.steps.every((s) => s.status !== 'waiting')) {
      await writeAudit({
        workspaceId: node.workspaceId,
        actorId: null,
        action: out.ok ? 'node.setup_complete' : 'node.setup_failed',
        resourceType: 'node',
        resourceId: node.id,
        metadata: { step: step.id, detail: out.detail },
      })
    }
    return
  }

  // waiting: the server must have enrolled and reported what it can take
  const waitedMs = Date.now() - new Date(onboarding.startedAt).getTime()
  const caps = ((node.host ?? null) as { capabilities?: string[] } | null)?.capabilities ?? []
  const policy = await getNodePolicy(node.workspaceId, node.id)
  const block =
    step.id === 'harden'
      ? hostSupport(node, policy.allowedActions.includes(HOST_HARDEN_ACTION)).hardenBlock
      : webSupport(node, policy.allowedActions).manageBlock
  if (block) {
    // still coming up: no agent yet, no heartbeat yet, or no capability list yet
    const comingUp = !node.agentTokenHash || effectiveStatus(node) === 'offline' || caps.length === 0 || block.code === 'os_not_reported'
    if (comingUp && waitedMs < ENROLL_GRACE_MS) return
    await save(node, onboarding, stopAfter(state, i, comingUp ? 'The server did not connect within 45 minutes.' : block.message))
    return
  }

  try {
    const { row } = await issueCommand({
      redis,
      workspaceId: node.workspaceId,
      nodeId: node.id,
      action: step.id === 'harden' ? HOST_HARDEN_ACTION : 'host-package',
      params: step.id === 'harden' ? { items: SETUP_HARDEN_ITEMS } : { id: step.id.slice('package:'.length) },
      actor: { type: 'user', id: state.approvedBy },
      timeoutMs: step.id === 'harden' ? STEP_TIMEOUT_MS.harden : STEP_TIMEOUT_MS.package,
      fromHostRoute: step.id === 'harden',
    })
    await save(node, onboarding, {
      ...state,
      steps: state.steps.map((s, j) => (j === i ? { ...s, status: 'running', commandId: row.id, startedAt: now() } : s)),
    })
  } catch (err) {
    await save(node, onboarding, stopAfter(state, i, (err as Error).message.slice(0, 500)))
  }
}

/** Fleet tick: every node with a setup still under way. */
export async function tickServerSetup(redis: Redis): Promise<void> {
  const rows = await db
    .select()
    .from(infraNodes)
    .where(and(isNotNull(infraNodes.onboarding), sql`${infraNodes.onboarding}->'setup' is not null`, sql`${infraNodes.onboarding}->'setup'->>'finishedAt' is null`))
    .limit(200)
  for (const node of rows) {
    await advanceSetup(redis, node).catch(() => {})
  }
}
