import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema/infra.js'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'
import { awaitCommandResult, getNodePolicy, issueCommand } from '../infra/command-service.js'
import { effectiveStatus } from '../infra/service.js'
import { artifactEnv, envKeysEnv } from './drivers.js'
import type { DeployContext, DeployDriver, TrafficShift } from './drivers.js'
import type { DeployTargetRow, ServiceDeployRow } from './service.js'
import type { TargetSecrets, TrafficRouting } from './schemas.js'

/**
 * The Fleet Agent deploy target.
 *
 * A host that already runs an agent has an authenticated, signed, audited
 * channel into it. Asking the same operator to also open sshd and hand us a
 * private key buys nothing but a second credential to lose — so this driver runs
 * the SAME `deployScript` the ssh driver runs, over the command channel PLAN_2
 * built. There is no second exec path: it issues `run-script`, which means the
 * node's own allowlist, the workspace kill-switch, the Ed25519 envelope and the
 * `node.command_issue` audit row all apply exactly as they do to a human pressing
 * "Run script" in the node drawer.
 *
 * **What this costs.** `run-script` returns one result when the script finishes;
 * it is not a live stream like an ssh channel. The deployment log therefore fills
 * in at the end rather than as it goes, and the driver says so instead of leaving
 * a stalled-looking log.
 *
 * **Dual control (PLAN_2 §2.4).** `run-script` is a DUAL_CONTROL action, so by
 * default a node's policy requires a second approver — and an automated deploy
 * has no one to ask mid-rollout. The approval is therefore taken in advance and
 * PINNED TO A HASH OF THE SCRIPT, the way WORKFLOW_DAG W5 pins a graph approval
 * to a hash of its tasks: `POST /deploy-targets/:id/approve-script` records
 * `{ approvedBy, approvedAt, scriptHash }` per service on the target. Edit the
 * deploy script and the hash changes, which revokes the approval — the next
 * deploy fails closed with `approval_required` rather than running unreviewed
 * code as root on someone's server.
 *
 * A node whose policy does NOT require approval for `run-script` needs none of
 * this; that is the operator's decision to make in the node policy editor, and
 * this driver does not second-guess it.
 */

let agentRedis: import('ioredis').Redis | null = null
function redis(): import('ioredis').Redis {
  if (!agentRedis) agentRedis = createRedis('deploy-agent')
  return agentRedis
}

export function closeAgentDriver(): void {
  agentRedis?.disconnect()
  agentRedis = null
}

const deployCfg = (service: ServiceDeployRow): Record<string, unknown> =>
  (service.deployConfig as Record<string, unknown> | null) ?? {}

const targetCfg = (target: DeployTargetRow): Record<string, unknown> =>
  (target.config as Record<string, unknown> | null) ?? {}

export function agentNodeId(target: DeployTargetRow): string {
  const nodeId = targetCfg(target).nodeId
  if (typeof nodeId !== 'string' || !nodeId) throw new Error('agent target requires config.nodeId')
  return nodeId
}

/** The same shell quoting the ssh driver uses — env arrives as an export prologue. */
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

export const hashScript = (script: string): string => createHash('sha256').update(script).digest('hex')

export interface ScriptApproval {
  approvedBy: string
  approvedAt: string
  scriptHash: string
}

/** `config.scriptApprovals` is keyed by service id: one target may host many. */
export function scriptApprovalFor(target: DeployTargetRow, serviceId: string): ScriptApproval | null {
  const all = targetCfg(target).scriptApprovals
  if (!all || typeof all !== 'object') return null
  const hit = (all as Record<string, unknown>)[serviceId]
  if (!hit || typeof hit !== 'object') return null
  const { approvedBy, approvedAt, scriptHash } = hit as Record<string, unknown>
  if (typeof approvedBy !== 'string' || typeof approvedAt !== 'string' || typeof scriptHash !== 'string') return null
  return { approvedBy, approvedAt, scriptHash }
}

export interface AgentNodeState {
  id: string
  name: string
  online: boolean
  enrolled: boolean
  /** `run-script` is in the node's allowlist — without it no deploy can ever run */
  scriptAllowed: boolean
  /** the node's policy demands a second approver for `run-script` */
  needsApproval: boolean
}

export async function loadAgentNode(target: DeployTargetRow): Promise<AgentNodeState> {
  const nodeId = agentNodeId(target)
  const [node] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.id, nodeId), eq(infraNodes.workspaceId, target.workspaceId)))
    .limit(1)
  if (!node) throw new Error(`node ${nodeId} does not exist in this workspace`)
  const policy = await getNodePolicy(target.workspaceId, nodeId)
  return {
    id: node.id,
    name: node.name,
    online: effectiveStatus(node) !== 'offline',
    enrolled: Boolean(node.agentTokenHash),
    scriptAllowed: policy.allowedActions.includes('run-script'),
    needsApproval: policy.requiresApproval.includes('run-script'),
  }
}

async function runAgentScript(ctx: DeployContext, script: string, label: string): Promise<void> {
  const node = await loadAgentNode(ctx.target)
  if (!node.enrolled) throw new Error(`node ${node.name} has never enrolled an agent`)
  if (!node.online) throw new Error(`node ${node.name} is offline — the command would only expire unsent`)
  if (!node.scriptAllowed) {
    throw new Error(
      `node ${node.name} does not allow "run-script". Add it to the node's allowed actions ` +
        '(Fleet Agents → node → Policy) before deploying onto this host.',
    )
  }

  // a per-environment projection is approved through the script it projects
  const scriptHash = hashScript(label === 'deploy' && ctx.approvalScript ? ctx.approvalScript : script)
  let approvedBy: string | null = null
  if (node.needsApproval) {
    const approval = scriptApprovalFor(ctx.target, ctx.service.id)
    if (!approval) {
      throw new Error(
        `node ${node.name} requires a second approver for "run-script" and this service's deploy script ` +
          'has not been approved. An admin must approve it on the deploy target first.',
      )
    }
    if (approval.scriptHash !== scriptHash) {
      throw new Error(
        'the deploy script changed since it was approved, so the approval is void. ' +
          'An admin must review and approve the new script before it runs on this host.',
      )
    }
    approvedBy = approval.approvedBy
  }

  // The env the ssh driver exports, exported the same way: sshd's AcceptEnv is
  // locked down and the agent's run-script takes no env map, so an inline
  // prologue is the one portable answer both paths already agree on.
  const env: Record<string, string> = {
    ...ctx.env,
    ...envKeysEnv(ctx.env),
    IBRAHIM_ENVIRONMENT: ctx.deployment.environment,
    IBRAHIM_VERSION: ctx.deployment.version,
    IBRAHIM_COMMIT_SHA: ctx.deployment.commitSha,
    IBRAHIM_DEPLOYMENT_ID: ctx.deployment.id,
    ...artifactEnv(ctx.artifacts),
  }
  const prologue = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
    .join('\n')
  // Substituted AFTER `hashScript` above: the dual-control approval is taken on
  // the STORED script, so interpolating a version into it before hashing would
  // void every approval on the next release.
  const resolved = script.replaceAll('{version}', ctx.deployment.version)
  const program = prologue ? `${prologue}\n${resolved}` : resolved

  const cwd = targetCfg(ctx.target).cwd
  ctx.log('system', `${label} → agent node ${node.name} (${node.id}) as run-script`)
  ctx.log('system', 'the agent returns one result when the script finishes — output appears below at that point')

  // actor is the deployment, not a user: an unattended rollout is exactly what
  // the workspace kill-switch exists to be able to stop
  const issued = await issueCommand({
    redis: redis(),
    workspaceId: ctx.target.workspaceId,
    nodeId: node.id,
    action: 'run-script',
    params: { script: program, shell: 'bash', ...(typeof cwd === 'string' && cwd ? { cwd } : {}) },
    actor: { type: 'rule', id: ctx.deployment.id },
    approvedBy,
    timeoutMs: config.DEPLOY_ROLLOUT_TIMEOUT_MS,
  })

  const waitSeconds = Math.ceil(config.DEPLOY_ROLLOUT_TIMEOUT_MS / 1000) + 15
  const result = await awaitCommandResult(issued.row.id, waitSeconds)
  for (const line of (result.stdout ?? '').split('\n')) {
    if (line.trim().length > 0) ctx.log('stdout', line.slice(0, 8192))
  }
  for (const line of (result.stderr ?? '').split('\n')) {
    if (line.trim().length > 0) ctx.log('stderr', line.slice(0, 8192))
  }
  if (result.status !== 'ok') {
    throw new Error(
      `node ${node.name}: command ${result.status}` +
        (result.exitCode !== null ? ` (exit ${result.exitCode})` : '') +
        (result.stderr ? `: ${result.stderr.slice(0, 500)}` : ''),
    )
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    throw new Error(`deploy script exited with code ${result.exitCode}`)
  }
}

export const agentDriver: DeployDriver = {
  /**
   * No socket to open: the agent dials us. What is worth probing is everything
   * that would make the FIRST deploy fail — enrollment, liveness, and whether
   * this node is even allowed to run a script. Reporting "ok" on a node whose
   * policy forbids `run-script` would be a green tick in front of a locked door.
   */
  async test(target: DeployTargetRow, _secrets: TargetSecrets) {
    try {
      const node = await loadAgentNode(target)
      if (!node.enrolled) return { ok: false, message: `node ${node.name} has no enrolled agent` }
      if (!node.online) return { ok: false, message: `node ${node.name} is offline` }
      if (!node.scriptAllowed) {
        return {
          ok: false,
          message: `node ${node.name} is online, but its policy does not allow "run-script" — add it under Fleet Agents → node → Policy`,
        }
      }
      return {
        ok: true,
        message: node.needsApproval
          ? `agent on ${node.name} is online; "run-script" needs a second approver, so each service's deploy script must be approved on this target`
          : `agent on ${node.name} is online and may run scripts`,
      }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  },

  async deploy(ctx) {
    const cfg = deployCfg(ctx.service)
    if (typeof cfg.deployScript !== 'string' || !cfg.deployScript) {
      throw new Error('agent deployConfig requires { deployScript }')
    }
    await runAgentScript(ctx, cfg.deployScript, 'deploy')
  },

  async promote(ctx) {
    const cfg = deployCfg(ctx.service)
    if (typeof cfg.promoteScript !== 'string' || !cfg.promoteScript) {
      ctx.log('system', 'promote: no deployConfig.promoteScript configured — nothing to switch')
      return
    }
    await runAgentScript(ctx, cfg.promoteScript, 'promote')
  },

  /**
   * One host running one container splits no traffic. R3's rule is that a driver
   * says so rather than letting the UI imply a weight — `none` is that answer.
   */
  async probeTrafficRouting(): Promise<TrafficRouting> {
    return 'none'
  },

  async setTrafficWeight(ctx, weightPct): Promise<TrafficShift> {
    return {
      weightPct,
      routing: 'none',
      honored: false,
      detail: `a Fleet Agent host runs one container for ${ctx.service.name}; it cannot split traffic by weight`,
    }
  },
}
