import { and, eq, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { workspaceMembers } from '../../db/schema/auth.js'
import { k8sClusters, k8sWorkloadOwners } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'

/**
 * docs/KUBE.md "Workload-to-application ownership mapping · Team / owner /
 * escalation contact".
 *
 * A rule names a namespace, optionally one workload in it, optionally one
 * cluster. Resolution picks the most specific rule (`resolveOwner`, pure):
 *
 *   workload on this cluster > workload on any cluster
 *     > namespace on this cluster > namespace on any cluster > the workload's labels
 *
 * and says which one answered, so "owned by payments" can be traced to the row
 * (or the label) that said so. Escalation is ordered steps a responder walks;
 * the platform does not page from it — alert rules keep their own escalation —
 * it is the contact sheet a person diagnosing an issue needs in front of them.
 */

export const OWNER_WORKLOAD_KINDS = ['deployments', 'statefulsets', 'daemonsets', 'cronjobs', 'jobs'] as const
export const ESCALATION_CHANNELS = ['email', 'slack', 'teams', 'pagerduty', 'phone', 'other'] as const

const k8sName = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/, 'must be a Kubernetes object name')

const escalationStep = z.object({
  afterMinutes: z.number().int().min(0).max(7 * 24 * 60),
  channel: z.enum(ESCALATION_CHANNELS),
  contact: z.string().trim().min(1).max(300),
})

const ownerFields = {
  team: z.string().trim().max(120).default(''),
  ownerUserId: z.string().uuid().nullable().default(null),
  contact: z.string().trim().max(300).default(''),
  escalation: z.array(escalationStep).max(6).default([]),
  runbookUrl: z
    .string()
    .url()
    .max(2000)
    .refine((u) => /^https?:\/\//.test(u), 'must be an http(s) URL')
    .nullable()
    .default(null),
  notes: z.string().max(4000).default(''),
}

export const createOwnerSchema = z
  .object({
    clusterId: z.string().uuid().nullable().default(null),
    namespace: k8sName.max(63),
    kind: z.enum(OWNER_WORKLOAD_KINDS).nullable().default(null),
    name: k8sName.nullable().default(null),
    ...ownerFields,
  })
  .superRefine((b, ctx) => {
    if ((b.kind == null) !== (b.name == null)) {
      ctx.addIssue({ code: 'custom', path: ['name'], message: 'A workload rule names both kind and name; a namespace rule names neither' })
    }
    if (!b.team && !b.ownerUserId && !b.contact && b.escalation.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['team'], message: 'Say who owns it — a team, an owner, a contact or an escalation step' })
    }
    const sorted = b.escalation.every((s, i, a) => i === 0 || a[i - 1]!.afterMinutes <= s.afterMinutes)
    if (!sorted) ctx.addIssue({ code: 'custom', path: ['escalation'], message: 'Escalation steps run in order of afterMinutes' })
  })
export type CreateOwnerInput = z.infer<typeof createOwnerSchema>

export const updateOwnerSchema = z
  .object({
    team: ownerFields.team.optional(),
    ownerUserId: ownerFields.ownerUserId.optional(),
    contact: ownerFields.contact.optional(),
    escalation: ownerFields.escalation.optional(),
    runbookUrl: ownerFields.runbookUrl.optional(),
    notes: ownerFields.notes.optional(),
  })
  .strict()

export const listOwnersQuerySchema = z.object({
  clusterId: z.string().uuid().optional(),
  namespace: z.string().max(63).optional(),
})

export type OwnerRow = typeof k8sWorkloadOwners.$inferSelect
export type EscalationStep = z.infer<typeof escalationStep>

export interface ResolvedOwner {
  source: 'workload' | 'namespace' | 'label'
  /** the rule that answered; null for a label */
  ruleId: string | null
  /** true when the rule applies on every cluster rather than this one */
  anyCluster: boolean
  team: string | null
  ownerUserId: string | null
  contact: string | null
  escalation: EscalationStep[]
  runbookUrl: string | null
}

const OWNER_LABELS = ['team', 'owner', 'app.kubernetes.io/team', 'ibrahim.io/owner', 'ibrahim.io/team']

/** Most specific rule wins; labels are the last resort. Pure. */
export function resolveOwner(
  rules: OwnerRow[],
  target: { clusterId: string; namespace: string; kind: string; name: string; labels?: Record<string, string> },
): ResolvedOwner | null {
  const rank = (r: OwnerRow): number => {
    if (r.namespace !== target.namespace) return -1
    if (r.clusterId && r.clusterId !== target.clusterId) return -1
    if (r.kind != null && (r.kind !== target.kind || r.name !== target.name)) return -1
    return (r.kind != null ? 2 : 0) + (r.clusterId ? 1 : 0)
  }
  let best: OwnerRow | null = null
  let bestRank = -1
  for (const r of rules) {
    const k = rank(r)
    if (k > bestRank) {
      best = r
      bestRank = k
    }
  }
  if (best) {
    return {
      source: best.kind != null ? 'workload' : 'namespace',
      ruleId: best.id,
      anyCluster: best.clusterId == null,
      team: best.team || null,
      ownerUserId: best.ownerUserId,
      contact: best.contact || null,
      escalation: (best.escalation as EscalationStep[]) ?? [],
      runbookUrl: best.runbookUrl,
    }
  }
  const labels = target.labels ?? {}
  const label = OWNER_LABELS.map((k) => labels[k]).find(Boolean)
  if (!label) return null
  return { source: 'label', ruleId: null, anyCluster: false, team: label, ownerUserId: null, contact: null, escalation: [], runbookUrl: null }
}

export function serializeOwner(r: OwnerRow) {
  return {
    id: r.id,
    clusterId: r.clusterId,
    namespace: r.namespace,
    kind: r.kind,
    name: r.name,
    team: r.team,
    ownerUserId: r.ownerUserId,
    contact: r.contact,
    escalation: r.escalation,
    runbookUrl: r.runbookUrl,
    notes: r.notes,
    createdBy: r.createdBy,
    updatedBy: r.updatedBy,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
}

async function assertMember(workspaceId: string, userId: string): Promise<void> {
  const [row] = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1)
  if (!row) throw errors.badRequest('owner_not_member', 'The owner is not a member of this workspace')
}

async function assertCluster(workspaceId: string, clusterId: string): Promise<void> {
  const [row] = await db
    .select({ id: k8sClusters.id })
    .from(k8sClusters)
    .where(and(eq(k8sClusters.id, clusterId), eq(k8sClusters.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('cluster', clusterId)
}

/** Rules that could apply to a cluster: its own and the any-cluster ones. */
export async function ownerRulesFor(workspaceId: string, clusterId: string): Promise<OwnerRow[]> {
  return db
    .select()
    .from(k8sWorkloadOwners)
    .where(
      and(
        eq(k8sWorkloadOwners.workspaceId, workspaceId),
        or(eq(k8sWorkloadOwners.clusterId, clusterId), isNull(k8sWorkloadOwners.clusterId)),
      ),
    )
}

export async function listOwners(workspaceId: string, q: z.infer<typeof listOwnersQuerySchema>): Promise<OwnerRow[]> {
  const conds = [eq(k8sWorkloadOwners.workspaceId, workspaceId)]
  if (q.clusterId) conds.push(or(eq(k8sWorkloadOwners.clusterId, q.clusterId), isNull(k8sWorkloadOwners.clusterId))!)
  if (q.namespace) conds.push(eq(k8sWorkloadOwners.namespace, q.namespace))
  return db.select().from(k8sWorkloadOwners).where(and(...conds)).orderBy(k8sWorkloadOwners.namespace, k8sWorkloadOwners.name)
}

const isUniqueViolation = (err: unknown) => (err as { code?: string }).code === '23505' || (err as { cause?: { code?: string } }).cause?.code === '23505'

export async function createOwner(workspaceId: string, actorId: string, input: CreateOwnerInput): Promise<OwnerRow> {
  if (input.clusterId) await assertCluster(workspaceId, input.clusterId)
  if (input.ownerUserId) await assertMember(workspaceId, input.ownerUserId)
  try {
    const [row] = await db
      .insert(k8sWorkloadOwners)
      .values({ workspaceId, ...input, createdBy: actorId, updatedBy: actorId })
      .returning()
    if (!row) throw errors.internal('owner insert failed')
    return row
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw errors.conflict('owner_rule_exists', 'An ownership rule for exactly this scope already exists — edit it instead')
    }
    throw err
  }
}

export async function loadOwner(workspaceId: string, id: string): Promise<OwnerRow> {
  const [row] = await db
    .select()
    .from(k8sWorkloadOwners)
    .where(and(eq(k8sWorkloadOwners.id, id), eq(k8sWorkloadOwners.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('owner rule', id)
  return row
}

export async function updateOwner(
  workspaceId: string,
  actorId: string,
  id: string,
  patch: z.infer<typeof updateOwnerSchema>,
): Promise<OwnerRow> {
  const current = await loadOwner(workspaceId, id)
  if (patch.ownerUserId) await assertMember(workspaceId, patch.ownerUserId)
  const merged = { ...current, ...patch }
  if (!merged.team && !merged.ownerUserId && !merged.contact && (merged.escalation as unknown[]).length === 0) {
    throw errors.badRequest('owner_empty', 'Say who owns it — a team, an owner, a contact or an escalation step')
  }
  const [row] = await db
    .update(k8sWorkloadOwners)
    .set({ ...patch, updatedBy: actorId })
    .where(eq(k8sWorkloadOwners.id, id))
    .returning()
  return row!
}

export async function deleteOwner(workspaceId: string, id: string): Promise<OwnerRow> {
  const row = await loadOwner(workspaceId, id)
  await db.delete(k8sWorkloadOwners).where(eq(k8sWorkloadOwners.id, id))
  return row
}
