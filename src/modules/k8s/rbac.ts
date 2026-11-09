import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { k8sRoleBindings } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import type { CreateBindingInput, K8sBindingVerb } from './schemas.js'
import { teamsOfUser } from '../teams/access.js'

/**
 * PLAN_5 K2 — additive RBAC.
 *
 * The rule, stated once so the code below reads as an implementation of it:
 *
 *   1. The workspace role is the OUTER gate and is checked first, by the route's
 *      `requireRole('editor')`. A viewer never reaches this file for a mutating
 *      verb, so no binding can promote one.
 *   2. Owners and admins pass. Not because they are special-cased for
 *      convenience — because they can edit or delete the bindings table and
 *      rotate the cluster credential, so a fence they control is not a fence.
 *   3. Everyone else needs a binding that matches cluster + namespace + verb.
 *      **No binding means no operations**, which is the deny-by-default half of
 *      "a developer persona can restart their own namespace's deployment and
 *      nothing else".
 *
 * Nothing that worked before K2 stops working: mutating verbs did not exist.
 */

export type BindingRow = typeof k8sRoleBindings.$inferSelect
export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer'

const PRIVILEGED: WorkspaceRole[] = ['owner', 'admin']

/**
 * Single-`*` glob over a namespace name. Deliberately not a regex: an operator
 * writing `team-*` should not have to know what `.` means, and a pattern that
 * silently matches more than it looks like it does is a security bug.
 */
export function namespaceMatches(pattern: string, namespace: string): boolean {
  if (pattern === '*') return true
  const star = pattern.indexOf('*')
  if (star === -1) return pattern === namespace
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  return (
    namespace.length >= prefix.length + suffix.length &&
    namespace.startsWith(prefix) &&
    namespace.endsWith(suffix)
  )
}

export function bindingCovers(
  binding: BindingRow,
  target: { clusterId: string; namespace: string; verb: K8sBindingVerb },
): boolean {
  if (binding.clusterId && binding.clusterId !== target.clusterId) return false
  const verbs = binding.verbs as string[]
  if (!verbs.includes('*') && !verbs.includes(target.verb)) return false
  // a cluster-scoped object (node, PV) has no namespace; only a `*` binding, or one
  // written for the empty namespace, can reach it — a `team-*` grant must not drain nodes
  return namespaceMatches(binding.namespacePattern, target.namespace)
}

/**
 * A user's bindings: their own, plus every binding on a team they belong to
 * (docs/TEAMS.md TM3 — the `team` subject reserved in K2). Bindings only ever add
 * verbs, so a team binding can widen what a member may do, never narrow it.
 */
export async function listBindingsForSubject(workspaceId: string, subjectId: string): Promise<BindingRow[]> {
  const myTeams = (await teamsOfUser(workspaceId, subjectId)).map((t) => t.id)
  return db
    .select()
    .from(k8sRoleBindings)
    .where(
      and(
        eq(k8sRoleBindings.workspaceId, workspaceId),
        or(
          and(eq(k8sRoleBindings.subjectType, 'user'), eq(k8sRoleBindings.subjectId, subjectId)),
          myTeams.length ? and(eq(k8sRoleBindings.subjectType, 'team'), inArray(k8sRoleBindings.subjectId, myTeams)) : undefined,
        ),
      ),
    )
}

export interface OperationTarget {
  clusterId: string
  namespace: string
  verb: K8sBindingVerb
}

/**
 * Throws unless the actor may run this verb here. Returns the binding that
 * allowed it (or null for a privileged role) so the operations row can record
 * *why* it was permitted — "who approved this" is the second question after
 * "who did this".
 */
export async function assertOperationAllowed(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  target: OperationTarget,
): Promise<BindingRow | null> {
  if (PRIVILEGED.includes(role)) return null
  const bindings = await listBindingsForSubject(workspaceId, userId)
  const match = bindings.find((b) => bindingCovers(b, target))
  if (!match) {
    throw errors.forbidden(
      bindings.length === 0
        ? `No Kubernetes role binding grants you "${target.verb}" — ask an admin for one`
        : `Your Kubernetes role bindings do not cover "${target.verb}" in namespace "${target.namespace || '(cluster-scoped)'}"`,
    )
  }
  return match
}

// ---- binding CRUD --------------------------------------------------------------------

export async function listBindings(
  workspaceId: string,
  filter: { subjectId?: string; clusterId?: string } = {},
): Promise<BindingRow[]> {
  const where = [eq(k8sRoleBindings.workspaceId, workspaceId)]
  if (filter.subjectId) where.push(eq(k8sRoleBindings.subjectId, filter.subjectId))
  // a cluster filter must also return the workspace-wide bindings — they apply here too
  if (filter.clusterId) {
    where.push(or(eq(k8sRoleBindings.clusterId, filter.clusterId), isNull(k8sRoleBindings.clusterId))!)
  }
  return db
    .select()
    .from(k8sRoleBindings)
    .where(and(...where))
}

export async function loadBinding(workspaceId: string, id: string): Promise<BindingRow> {
  const [row] = await db
    .select()
    .from(k8sRoleBindings)
    .where(and(eq(k8sRoleBindings.id, id), eq(k8sRoleBindings.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('role binding', id)
  return row
}

export async function createBinding(
  workspaceId: string,
  userId: string,
  input: CreateBindingInput,
): Promise<BindingRow> {
  const [row] = await db
    .insert(k8sRoleBindings)
    .values({
      workspaceId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      clusterId: input.clusterId,
      namespacePattern: input.namespacePattern,
      verbs: input.verbs,
      description: input.description,
      createdBy: userId,
    })
    .returning()
  if (!row) throw errors.internal('role binding insert failed')
  return row
}

export async function updateBinding(
  workspaceId: string,
  id: string,
  input: Partial<CreateBindingInput>,
): Promise<BindingRow> {
  await loadBinding(workspaceId, id)
  const [row] = await db
    .update(k8sRoleBindings)
    .set({
      ...(input.subjectType !== undefined ? { subjectType: input.subjectType } : {}),
      ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
      ...(input.clusterId !== undefined ? { clusterId: input.clusterId } : {}),
      ...(input.namespacePattern !== undefined ? { namespacePattern: input.namespacePattern } : {}),
      ...(input.verbs !== undefined ? { verbs: input.verbs } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
    })
    .where(eq(k8sRoleBindings.id, id))
    .returning()
  if (!row) throw errors.notFound('role binding', id)
  return row
}

export async function deleteBinding(workspaceId: string, id: string): Promise<void> {
  await loadBinding(workspaceId, id)
  await db
    .delete(k8sRoleBindings)
    .where(and(eq(k8sRoleBindings.id, id), eq(k8sRoleBindings.workspaceId, workspaceId)))
}

export function serializeBinding(row: BindingRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    clusterId: row.clusterId,
    namespacePattern: row.namespacePattern,
    verbs: row.verbs,
    description: row.description,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}
