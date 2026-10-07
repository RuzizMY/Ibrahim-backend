import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { createAlertRule, type ActorContext } from '../alerts/create.js'
import { createAlertRuleSchema, type K8sAlertCheck } from '../alerts/schemas.js'
import type { AlertRuleRow } from '../alerts/service.js'

/**
 * PLAN_5 K3 — the rules a workspace gets without asking.
 *
 * The checks exist, but a check nobody wrote a rule for watches nothing, and the
 * moment an operator learns that is the moment a node has already been down for
 * an hour. So the first cluster a workspace registers brings these with it.
 *
 * They are ordinary rows in `alert_rules`, made through `createAlertRule` like
 * any other: editable, silenceable, deletable, audited. Nothing reads them back
 * as special — the `pack` label exists only so installing twice adds nothing.
 *
 * **Workspace-wide, not per cluster.** No rule names a `clusterId`, so the
 * second cluster is covered by the rules the first one brought and a fleet of a
 * hundred is still seven evaluations, not seven hundred.
 *
 * **No channels.** A pack cannot know where this workspace wants to be woken, so
 * a firing rule opens an alert and notifies nobody until someone adds one.
 *
 * Left out on purpose: `pod-restarts` (cumulative — it would fire on every
 * long-lived pod), `cert-expiry` (errors where cert-manager is not installed)
 * and `version-below` (needs a floor only the operator can choose).
 */

export const K8S_ALERT_PACK = 'k8s-default'

interface PackRule {
  check: K8sAlertCheck
  name: string
  description: string
  severity: 'critical' | 'warning'
  forDuration: string
}

const PACK: PackRule[] = [
  {
    check: 'cluster-unreachable',
    name: 'Kubernetes: cluster unreachable',
    description:
      'A cluster failed its health probe, or has not been probed recently. Every other Kubernetes rule skips a cluster it cannot see, so this is the one that speaks for it.',
    severity: 'critical',
    forDuration: '2m',
  },
  {
    check: 'node-not-ready',
    name: 'Kubernetes: node not ready',
    description: 'At least one node is NotReady. Its pods are being rescheduled, or are stuck if nothing else has room.',
    severity: 'critical',
    forDuration: '5m',
  },
  {
    check: 'crashloop',
    name: 'Kubernetes: pod crash-looping',
    description: 'At least one pod is in CrashLoopBackOff — it starts, dies and is restarted with a growing delay.',
    severity: 'warning',
    forDuration: '5m',
  },
  {
    check: 'pod-status',
    name: 'Kubernetes: pod failing to run',
    description:
      'At least one pod cannot pull its image, has a broken container config, was evicted, or had a container killed for exceeding its memory limit.',
    severity: 'warning',
    forDuration: '5m',
  },
  {
    check: 'pods-pending',
    name: 'Kubernetes: pod stuck pending',
    description: 'At least one pod has not been scheduled — usually no node has the CPU or memory it requests, or its volume cannot bind.',
    severity: 'warning',
    forDuration: '10m',
  },
  {
    check: 'replicas-unavailable',
    name: 'Kubernetes: workload below desired replicas',
    description: 'A Deployment, StatefulSet or DaemonSet has fewer ready pods than it asks for. The window is long enough to ignore a normal rollout.',
    severity: 'warning',
    forDuration: '10m',
  },
  {
    check: 'pvc-unbound',
    name: 'Kubernetes: volume claim not bound',
    description: 'A PersistentVolumeClaim is not Bound, so the pod that mounts it cannot start.',
    severity: 'warning',
    forDuration: '10m',
  },
]

export interface PackResult {
  created: AlertRuleRow[]
  /** checks that already had a pack rule, so nothing was added for them */
  skipped: K8sAlertCheck[]
}

/**
 * Add whichever pack rules this workspace does not have yet. A rule the operator
 * edited or disabled still counts as present — only a deleted one comes back, and
 * only when this is called again by hand.
 */
export async function installK8sAlertPack(ctx: ActorContext): Promise<PackResult> {
  const existing = await db
    .select({ labels: alertRules.labels })
    .from(alertRules)
    .where(and(eq(alertRules.workspaceId, ctx.workspaceId), sql`${alertRules.labels} ->> 'pack' = ${K8S_ALERT_PACK}`))
  const have = new Set(existing.map((r) => (r.labels as Record<string, string>).check))

  const created: AlertRuleRow[] = []
  const skipped: K8sAlertCheck[] = []
  for (const rule of PACK) {
    if (have.has(rule.check)) {
      skipped.push(rule.check)
      continue
    }
    // through the schema, so a pack rule carries the same defaults a hand-made one does
    const input = createAlertRuleSchema.parse({
      name: rule.name,
      description: rule.description,
      severity: rule.severity,
      condition: {
        query: { kind: 'k8s', check: rule.check },
        operator: '>',
        threshold: 0,
        forDuration: rule.forDuration,
        evaluateEvery: '1m',
      },
      labels: { pack: K8S_ALERT_PACK, check: rule.check },
    })
    created.push(await createAlertRule(ctx, input))
  }
  return { created, skipped }
}
