import { and, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { forWorkspace } from '../../db/scoped.js'
import { appEnvironments } from '../../db/schema/applications.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { infraNodes } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import type { CommandAction } from './protocol.js'
import { getNodePolicy, putNodePolicy } from './command-service.js'
import type { InfraNodeRow } from './service.js'
import { setupActions, type SetupState } from '../cloud-servers/setup.js'

/**
 * docs/PLAN.md §5.2 — what happens when a server enrolled through the onboarding
 * command (`curl … /install | sudo sh -s -- --token …`) first connects.
 *
 * The person who pasted that command wanted ONE thing: a server they can deploy to.
 * So enrollment finishes the job the old flow left to three more screens — the node
 * may run the deploy actions, an `agent` deploy target points at it, and it becomes
 * the workspace default when the workspace has none. Never more than that:
 *
 *   - `run-script` is ALLOWED, not pre-approved — dual control still applies (§3.4
 *     makes it answerable for a workspace of one), so `requiresApproval` is untouched;
 *   - an existing default target is never taken over (`madeDefault: false` says so);
 *   - a node enrolled the old way (`onboarding` null) gets none of this.
 *
 * Best-effort and idempotent: enrollment has already succeeded when this runs, and a
 * failure here is recorded on `onboarding.error` (the readiness screen shows it) rather
 * than costing the agent its token. Running it twice finds the target it made.
 */

export interface OnboardingState {
  startedBy: string
  startedAt: string
  makeDefaultTarget: boolean
  completedAt?: string | null
  targetId?: string | null
  madeDefault?: boolean
  error?: string | null
  /**
   * docs/PLAN.md §7A N2 — a server Ibrahim created for one application environment. When
   * it enrolls, that environment is pointed at the new target if it had none; one that
   * already runs somewhere keeps its target (moving a live app is the Environment tab's
   * decision, said there), and `environmentAssigned` records which happened.
   */
  environmentId?: string | null
  environmentAssigned?: boolean
  cloudServerId?: string | null
  /**
   * docs/BARE_HOST.md C1 — the stack preset + hardening a created server was approved with.
   * Its steps are sent by `tickServerSetup` once the agent reports it can take them.
   */
  setup?: SetupState
}

/** The actions a deploy onto this host needs — the bare-host recipes, container restarts, unit status. */
export const ONBOARDING_ACTIONS: readonly CommandAction[] = [
  'run-script',
  'docker-restart',
  'docker-stop',
  'docker-start',
  'service-status',
  'restart-service',
  // docs/PLAN.md §5.4 — the app's domains, routed through the Caddy the installer set up
  'caddy-site',
]

export const onboardingOf = (row: Pick<InfraNodeRow, 'onboarding'>): OnboardingState | null => {
  const o = row.onboarding
  return o && typeof o === 'object' ? (o as OnboardingState) : null
}

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === '23505' || e?.cause?.code === '23505'
}

async function ensureTarget(
  node: InfraNodeRow,
  state: OnboardingState,
): Promise<{ targetId: string; madeDefault: boolean }> {
  const s = forWorkspace(node.workspaceId)
  const [existing] = await s
    .pick({ id: deployTargets.id, isDefault: deployTargets.isDefault }, deployTargets, and(
      eq(deployTargets.type, 'agent'),
      sql`${deployTargets.config}->>'nodeId' = ${node.id}`,
    ))
    .limit(1)
  if (existing) return { targetId: existing.id, madeDefault: existing.isDefault }

  const [hasDefault] = await s.pick({ id: deployTargets.id }, deployTargets, eq(deployTargets.isDefault, true)).limit(1)
  const wantDefault = state.makeDefaultTarget && !hasDefault
  const insert = (isDefault: boolean) =>
    s
      .insert(deployTargets, {
        name: node.name,
        type: 'agent',
        config: { nodeId: node.id },
        isDefault,
        createdBy: state.startedBy ?? node.createdBy ?? null,
      })
      .returning({ id: deployTargets.id })
  try {
    const [row] = await insert(wantDefault)
    if (!row) throw new Error('deploy target insert returned nothing')
    return { targetId: row.id, madeDefault: wantDefault }
  } catch (err) {
    // two servers finishing onboarding at the same moment both saw "no default"; the
    // partial unique index lets one win, and the other is an ordinary target
    if (!wantDefault || !isUniqueViolation(err)) throw err
    const [row] = await insert(false)
    if (!row) throw new Error('deploy target insert returned nothing')
    return { targetId: row.id, madeDefault: false }
  }
}

export async function completeOnboarding(
  node: InfraNodeRow,
  log?: Pick<FastifyBaseLogger, 'warn'>,
): Promise<OnboardingState | null> {
  const state = onboardingOf(node)
  if (!state || state.completedAt) return state
  const s = forWorkspace(node.workspaceId)
  let next: OnboardingState
  try {
    const policy = await getNodePolicy(node.workspaceId, node.id)
    await putNodePolicy(node.workspaceId, node.id, {
      allowedActions: [...new Set([...policy.allowedActions, ...ONBOARDING_ACTIONS, ...(state.setup ? setupActions(state.setup) : [])])],
      // dual control stays exactly as it was: allowed to run is not approved to run
      requiresApproval: policy.requiresApproval,
    })
    const { targetId, madeDefault } = await ensureTarget(node, state)
    let environmentAssigned: boolean | undefined
    if (state.environmentId) {
      // only an environment with no target is pointed here — never a running one moved
      const moved = await s
        .update(appEnvironments, { targetId }, and(eq(appEnvironments.id, state.environmentId), isNull(appEnvironments.targetId))!)
        .returning({ id: appEnvironments.id })
      environmentAssigned = moved.length > 0
    }
    next = {
      ...state,
      completedAt: new Date().toISOString(),
      targetId,
      madeDefault,
      error: null,
      ...(environmentAssigned === undefined ? {} : { environmentAssigned }),
    }
    await s.update(infraNodes, { onboarding: next }, eq(infraNodes.id, node.id))
    await writeAudit({
      workspaceId: node.workspaceId,
      actorId: null,
      action: 'node.onboard_complete',
      resourceType: 'node',
      resourceId: node.id,
      metadata: { targetId, madeDefault, actions: ONBOARDING_ACTIONS, ...(state.environmentId ? { environmentId: state.environmentId, environmentAssigned } : {}) },
    })
  } catch (err) {
    const message = (err as Error).message.slice(0, 500)
    log?.warn({ err: message, nodeId: node.id }, 'server onboarding did not complete')
    next = { ...state, error: message }
    await s.update(infraNodes, { onboarding: next }, eq(infraNodes.id, node.id)).catch(() => {})
  }
  return next
}
