import type { Redis } from 'ioredis'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { appStackInstalls } from '../../db/schema/apps.js'
import { errors } from '../../lib/errors.js'
import { getMemberRole } from '../../plugins/auth.js'
import { awaitCommandResult, getNodePolicy, issueCommand } from '../infra/command-service.js'
import { effectiveStatus, loadNode } from '../infra/service.js'
import type { WorkspaceRole } from '../k8s/rbac.js'
import { loadCluster } from '../k8s/service.js'
import { installStackOnCluster, readStackOnCluster, removeStackFromCluster } from './stack-k8s.js'
import {
  STACK_RESULT_MARKER,
  generateStackSecrets,
  getStack,
  newStackName,
  optionAppliesTo,
  parseStackFiles,
  parseStackOptions,
  parseStackStatus,
  stackEndpoints,
  stackFiles,
  stackInstallScript,
  stackReconfigureScript,
  stackK8sEndpoints,
  stackRemoveScript,
  stackStatusScript,
  stackWarnings,
  summarizeStackStatus,
  type StackDef,
  type StackTarget,
  type StackValues,
} from './stacks.js'

/**
 * Installing, reading and removing a stack — on whichever of its two targets
 * the caller named (see `stacks.ts` for what a stack and a target are).
 *
 * This file is the fork in the road and the docker half. The kubernetes half is
 * `stack-k8s.ts`; nothing above this file knows there are two.
 *
 * On a fleet node, every host-side action is one `run-script` through the agent, which
 * means the node's own allowlist, the workspace kill-switch, dual control and
 * the audit trail all apply without this file knowing about any of them. There
 * is no ssh, no second exec path, and no docker client: the platform never
 * talks to the host's daemon, it asks the agent to.
 */

export type StackInstallRow = typeof appStackInstalls.$inferSelect

/** the install script only writes files and forks compose; past this the host is hung */
const INSTALL_WAIT_SECONDS = 45
const STATUS_WAIT_SECONDS = 30
/** `down` stops containers gracefully — ten seconds each by default, and there may be three */
const REMOVE_WAIT_SECONDS = 80

export const stackDeploySchema = z
  .object({
    /** a fleet node: the stack runs there as a docker compose bundle */
    nodeId: z.string().uuid().optional(),
    /** a registered cluster: the stack runs there as Kubernetes objects */
    clusterId: z.string().uuid().optional(),
  /** stack options; unknown keys are refused by the stack's own schema */
  options: z.record(z.unknown()).default({}),
    /**
     * Operator-written configuration, by the key the stack names (Debezium
     * Server's `config`). Sent to the target and nowhere else: not stored on
     * the install, not written to the audit trail.
     */
    files: z.record(z.string().max(256 * 1024)).default({}),
  /** address other machines reach the host on; defaults to the node's ssh host, then its first IP */
  publicHost: z
    .string()
    .regex(/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/, 'hostname or IPv4 address')
    .optional(),
  approvedBy: z.string().uuid().optional(),
  })
  // WHERE is the one thing a stack cannot default: exactly one answer
  .refine((v) => Boolean(v.nodeId) !== Boolean(v.clusterId), {
    message: 'name exactly one of `clusterId` (Kubernetes) or `nodeId` (a server with Docker)',
  })
export type StackDeployInput = z.infer<typeof stackDeploySchema>

export const targetOf = (input: { clusterId?: string }): StackTarget => (input.clusterId ? 'kubernetes' : 'docker')

export const stackActionSchema = z.object({ approvedBy: z.string().uuid().optional() }).default({})

export const stackReconfigureSchema = z.object({
  /** only the options that change; the rest keep the value the install has */
  options: z.record(z.unknown()).default({}),
  /** only the files that change; one left out stays as it is on the host */
  files: z.record(z.string().max(256 * 1024)).default({}),
  approvedBy: z.string().uuid().optional(),
})
export type StackReconfigureInput = z.infer<typeof stackReconfigureSchema>

export const stackRemoveSchema = z
  .object({
    /** also delete the named volumes — the data. Off keeps them on the host. */
    removeVolumes: z.boolean().default(false),
    /**
     * Drop the record without asking the host — for a node that was deleted or
     * will never come back. Nothing on the host is stopped or removed.
     */
    forget: z.boolean().default(false),
    approvedBy: z.string().uuid().optional(),
  })
  .default({})

interface RunArgs {
  redis: Redis
  workspaceId: string
  userId: string
  ip?: string
  nodeId: string
  script: string
  waitSeconds: number
  approvedBy?: string
}

interface RunResult {
  commandId: string
  stdout: string
  stderr: string
  nodeName: string
  nodeHost: string | null
}

/** One script on one node, with every refusal turned into a sentence that says what to change. */
async function runOnNode(args: RunArgs, failure: string): Promise<RunResult> {
  const node = await loadNode(args.workspaceId, args.nodeId)
  if (!node.agentTokenHash) throw errors.conflict('node_not_enrolled', 'Node has no enrolled agent')
  if (effectiveStatus(node) === 'offline') throw errors.conflict('node_offline', `Node ${node.name} is offline`)

  const policy = await getNodePolicy(args.workspaceId, node.id)
  if (!policy.allowedActions.includes('run-script')) {
    throw errors.conflict(
      'run_script_not_allowed',
      `run-script is not in ${node.name}'s command policy — allow it under Fleet Agents → Policy, or use the manual install`,
    )
  }
  if (args.approvedBy) {
    const role = await getMemberRole(args.workspaceId, args.approvedBy)
    if (role !== 'admin' && role !== 'owner') {
      throw errors.badRequest('approver_not_admin', 'The second approver must be an admin or owner')
    }
  }

  const { row } = await issueCommand({
    redis: args.redis,
    workspaceId: args.workspaceId,
    nodeId: node.id,
    action: 'run-script',
    params: { script: args.script, shell: 'bash' },
    actor: { type: 'user', id: args.userId },
    approvedBy: args.approvedBy ?? null,
    timeoutMs: args.waitSeconds * 1000,
    ip: args.ip,
  })
  const result = await awaitCommandResult(row.id, args.waitSeconds + 5)
  if (result.status !== 'ok' || (result.exitCode ?? 0) !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-2000)
    throw errors.conflict(
      failure,
      result.status === 'rejected' && /allow-script|IBRAHIM_ALLOW_SCRIPT/.test(detail)
        ? `The agent on ${node.name} refuses scripts — restart it with IBRAHIM_ALLOW_SCRIPT=1`
        : `Script ${result.status}${detail ? `: ${detail}` : ''}`,
      { commandId: row.id },
    )
  }
  const ssh = (node.ssh ?? null) as { host?: string } | null
  return { commandId: row.id, stdout: result.stdout, stderr: result.stderr, nodeName: node.name, nodeHost: ssh?.host ?? null }
}

function reportedIps(stdout: string): string[] {
  const line = stdout.split('\n').find((l) => l.startsWith(STACK_RESULT_MARKER))
  if (!line) return []
  try {
    const parsed = JSON.parse(line.slice(STACK_RESULT_MARKER.length)) as { ips?: string }
    return (parsed.ips ?? '').split(' ').filter(Boolean)
  } catch {
    return []
  }
}

export async function loadStackInstall(workspaceId: string, id: string): Promise<StackInstallRow> {
  const [row] = await db
    .select()
    .from(appStackInstalls)
    .where(and(eq(appStackInstalls.id, id), eq(appStackInstalls.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('stack install', id)
  return row
}

export const listStackInstalls = (workspaceId: string): Promise<StackInstallRow[]> =>
  db
    .select()
    .from(appStackInstalls)
    .where(eq(appStackInstalls.workspaceId, workspaceId))
    .orderBy(desc(appStackInstalls.createdAt))
    .limit(200)

/** A stack whose catalog entry was removed still has a row; it serializes without endpoints. */
export function serializeStackInstall(row: StackInstallRow) {
  let stack: StackDef | null = null
  try {
    stack = getStack(row.stackId)
  } catch {
    stack = null
  }
  const values = row.options as StackValues
  const onCluster = row.target === 'kubernetes'
  return {
    id: row.id,
    stackId: row.stackId,
    stackName: stack?.name ?? row.stackId,
    target: row.target as StackTarget,
    nodeId: row.nodeId,
    clusterId: row.clusterId,
    /** kubernetes only — the namespace the stack owns */
    namespace: onCluster ? row.name : null,
    name: row.name,
    options: row.options,
    host: row.host,
    status: row.status,
    services: row.services,
    error: row.error,
    endpoints: !stack ? [] : onCluster ? stackK8sEndpoints(stack, row.name) : stackEndpoints(stack, values, row.host),
    checkedAt: row.checkedAt,
    createdAt: row.createdAt,
  }
}

export interface StackDeployResult {
  install: StackInstallRow
  /** the agent command that started it; null on a cluster, where there is none */
  commandId: string | null
  /** generated passwords, by the variable that carries them — returned here and nowhere else */
  secrets: Record<string, string>
  warnings: string[]
}

export async function deployStack(args: {
  redis: Redis
  workspaceId: string
  userId: string
  role: WorkspaceRole
  ip?: string
  stackId: string
  input: StackDeployInput
}): Promise<StackDeployResult> {
  const stack = getStack(args.stackId)
  const project = newStackName(stack)
  const secrets = generateStackSecrets(stack)
  const files = parseStackFiles(stack, args.input.files)

  if (args.input.clusterId) {
    const values = parseStackOptions(stack, args.input.options, 'kubernetes')
    const cluster = await loadCluster(args.workspaceId, args.input.clusterId)
    const { operatorInstalled } = await installStackOnCluster({
      cluster,
      who: { userId: args.userId, role: args.role, ip: args.ip },
      stack,
      values,
      secrets,
      files,
      namespace: project,
    })
    const operator = stack.kubernetes?.operator
    const [install] = await db
      .insert(appStackInstalls)
      .values({
        workspaceId: args.workspaceId,
        stackId: stack.id,
        target: 'kubernetes',
        clusterId: cluster.id,
        name: project,
        options: values,
        status: 'installing',
        createdBy: args.userId,
      })
      .returning()
    if (!install) throw errors.internal('stack install insert failed')
    return {
      install,
      commandId: null,
      secrets,
      warnings:
        operatorInstalled && operator
          ? [`${operator.title} ${operator.version} was installed on ${cluster.name}, in the ${operator.namespace} namespace. It is shared by every stack that needs it and stays when a stack is removed.`]
          : [],
    }
  }

  let values = parseStackOptions(stack, args.input.options, 'docker')
  const nodeId = args.input.nodeId!

  // Kafka hands `advertisedHost` to every client that connects from outside. A
  // stack exposed to other machines and still advertising `localhost` accepts
  // the connection and then sends the client back to itself.
  const node = await loadNode(args.workspaceId, nodeId)
  const knownHost = args.input.publicHost ?? ((node.ssh ?? null) as { host?: string } | null)?.host ?? null
  if (values.expose && values.advertisedHost === 'localhost' && knownHost) {
    values = { ...values, advertisedHost: knownHost }
  }

  const run = await runOnNode(
    {
      redis: args.redis,
      workspaceId: args.workspaceId,
      userId: args.userId,
      ip: args.ip,
      nodeId,
      script: stackInstallScript(stack, stackFiles(stack, values, secrets, project, files), project),
      waitSeconds: INSTALL_WAIT_SECONDS,
      approvedBy: args.input.approvedBy,
    },
    'stack_install_failed',
  )

  const host = knownHost ?? reportedIps(run.stdout)[0] ?? null
  const warnings = [
    ...run.stderr
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('warning:')),
    ...stackWarnings(stack, values),
  ]
  if (values.expose && values.advertisedHost === 'localhost') {
    warnings.push('Kafka still advertises "localhost" — clients on other machines will fail to reconnect. Reinstall with advertisedHost or publicHost set.')
  }

  const [install] = await db
    .insert(appStackInstalls)
    .values({
      workspaceId: args.workspaceId,
      stackId: stack.id,
      target: 'docker',
      nodeId,
      name: project,
      options: values,
      host,
      status: 'installing',
      commandId: run.commandId,
      createdBy: args.userId,
    })
    .returning()
  if (!install) throw errors.internal('stack install insert failed')
  return { install, commandId: run.commandId, secrets, warnings }
}

export interface StackReconfigureResult {
  install: StackInstallRow
  commandId: string
  /** option keys whose value moved */
  changed: string[]
  /** keys of the operator files that were replaced — never their content */
  replacedFiles: string[]
  warnings: string[]
}

/**
 * Change a running install where it stands: new option values, a replaced
 * configuration file, or both, written into the SAME directory and compose
 * project so the volumes — the data, a CDC engine's position — are the ones it
 * already has.
 *
 * Docker only. On a cluster the stack's objects are edited through the cluster
 * screens, which already preview and diff; a second path here would be a second
 * opinion on the same objects.
 */
export async function reconfigureStack(args: {
  redis: Redis
  workspaceId: string
  userId: string
  ip?: string
  install: StackInstallRow
  input: StackReconfigureInput
}): Promise<StackReconfigureResult> {
  const { install, input } = args
  const stack = getStack(install.stackId)
  if (install.target !== 'docker') {
    const file = stack.files?.[0]
    throw errors.badRequest(
      'stack_reconfigure_unsupported',
      file
        ? `On a cluster, replace the ${file.k8sSecret} Secret in the ${install.name} namespace and restart ${file.k8sWorkload}`
        : `On a cluster, edit this stack's objects in the ${install.name} namespace from the Kubernetes screens`,
    )
  }

  const asked = stack.options.filter((option) => optionAppliesTo(option, 'docker'))
  const stored = install.options as StackValues
  // an option the catalog dropped since this install must not make every later edit a 400
  const current = Object.fromEntries(asked.filter((o) => stored[o.key] !== undefined).map((o) => [o.key, stored[o.key]!]))
  let values = parseStackOptions(stack, { ...current, ...input.options }, 'docker')
  const files = parseStackFiles(stack, input.files, { partial: true })

  const fixed = asked.find((o) => o.initOnly && current[o.key] !== undefined && values[o.key] !== current[o.key])
  if (fixed) {
    throw errors.badRequest(
      'stack_option_fixed',
      `${fixed.label} is read once, when the data is first created — changing it here would change nothing. Install a new ${stack.name} for a different one.`,
    )
  }
  if (values.expose && values.advertisedHost === 'localhost' && install.host) {
    values = { ...values, advertisedHost: install.host }
  }
  const changed = asked.filter((o) => values[o.key] !== current[o.key]).map((o) => o.key)
  const replacedFiles = Object.keys(files)
  if (changed.length === 0 && replacedFiles.length === 0) {
    throw errors.badRequest('stack_reconfigure_empty', 'Nothing was changed')
  }

  const run = await runOnNode(
    {
      redis: args.redis,
      workspaceId: args.workspaceId,
      userId: args.userId,
      ip: args.ip,
      nodeId: install.nodeId!,
      script: stackReconfigureScript(stack, values, install.name, files),
      waitSeconds: INSTALL_WAIT_SECONDS,
      approvedBy: input.approvedBy,
    },
    'stack_reconfigure_failed',
  )

  // the containers are being recreated: the last reading describes the old ones
  const [updated] = await db
    .update(appStackInstalls)
    .set({ options: values, status: 'installing', error: null, commandId: run.commandId })
    .where(eq(appStackInstalls.id, install.id))
    .returning()
  return {
    install: updated ?? install,
    commandId: run.commandId,
    changed,
    replacedFiles,
    warnings: changed.length > 0 ? stackWarnings(stack, values) : [],
  }
}

/**
 * Ask the host what is running and record the answer. A host that cannot be
 * asked — offline, script refused — leaves the stored status alone and records
 * why, because "I could not look" is not "it is down".
 */
export async function refreshStackInstall(args: {
  redis: Redis
  workspaceId: string
  userId: string
  ip?: string
  install: StackInstallRow
  approvedBy?: string
}): Promise<StackInstallRow> {
  const { install } = args
  let patch: Partial<typeof appStackInstalls.$inferInsert>
  try {
    if (install.target === 'kubernetes') {
      // a read of the cluster's own API — no command, nothing to approve
      const cluster = await loadCluster(args.workspaceId, install.clusterId!)
      const reading = await readStackOnCluster(cluster, getStack(install.stackId), install.options as StackValues, install.name)
      const unwell = reading.services.filter((s) => s.state === 'exited').map((s) => `${s.service}: ${s.status}`)
      const [updated] = await db
        .update(appStackInstalls)
        .set({
          status: reading.status,
          services: reading.services,
          error: unwell.length ? unwell.join('; ') : null,
          checkedAt: new Date().toISOString(),
        })
        .where(eq(appStackInstalls.id, install.id))
        .returning()
      return updated ?? install
    }
    const run = await runOnNode(
      {
        redis: args.redis,
        workspaceId: args.workspaceId,
        userId: args.userId,
        ip: args.ip,
        nodeId: install.nodeId!,
        script: stackStatusScript(install.name),
        waitSeconds: STATUS_WAIT_SECONDS,
        approvedBy: args.approvedBy,
      },
      'stack_status_failed',
    )
    const { services, log } = parseStackStatus(run.stdout)
    const status = summarizeStackStatus(services, log)
    patch = {
      status,
      services,
      error: status === 'failed' || status === 'degraded' ? log.split('\n').slice(-5).join('\n') || null : null,
      checkedAt: new Date().toISOString(),
    }
  } catch (err) {
    patch = { error: (err as Error).message, checkedAt: new Date().toISOString() }
  }
  const [updated] = await db.update(appStackInstalls).set(patch).where(eq(appStackInstalls.id, install.id)).returning()
  return updated ?? install
}

/**
 * Take the stack down and delete the row. The row goes only when the target
 * said the stack is gone: a removal that could not run leaves the record, so a
 * stack still serving traffic never disappears from the list that shows it.
 */
export async function removeStack(args: {
  redis: Redis
  workspaceId: string
  userId: string
  role: WorkspaceRole
  ip?: string
  install: StackInstallRow
  removeVolumes: boolean
  approvedBy?: string
}): Promise<{ commandId: string | null }> {
  if (args.install.target === 'kubernetes') {
    const cluster = await loadCluster(args.workspaceId, args.install.clusterId!)
    await removeStackFromCluster({
      cluster,
      who: { userId: args.userId, role: args.role, ip: args.ip },
      stack: getStack(args.install.stackId),
      values: args.install.options as StackValues,
      namespace: args.install.name,
      removeVolumes: args.removeVolumes,
    })
    await db.delete(appStackInstalls).where(eq(appStackInstalls.id, args.install.id))
    return { commandId: null }
  }
  const run = await runOnNode(
    {
      redis: args.redis,
      workspaceId: args.workspaceId,
      userId: args.userId,
      ip: args.ip,
      nodeId: args.install.nodeId!,
      script: stackRemoveScript(args.install.name, args.removeVolumes),
      waitSeconds: REMOVE_WAIT_SECONDS,
      approvedBy: args.approvedBy,
    },
    'stack_remove_failed',
  )
  await db.delete(appStackInstalls).where(eq(appStackInstalls.id, args.install.id))
  return { commandId: run.commandId }
}
