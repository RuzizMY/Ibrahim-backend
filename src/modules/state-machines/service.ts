import { createHash, randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { machineHistory, machineInstances, stateMachines } from '../../db/schema/state-machines.js'
import { workflows } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import { loadSource } from '../data-sources/service.js'
import type { MachineDefinition, TransitionAction } from './schemas.js'

export type MachineRow = typeof stateMachines.$inferSelect
export type InstanceRow = typeof machineInstances.$inferSelect
export type HistoryRow = typeof machineHistory.$inferSelect

export async function loadMachine(workspaceId: string, id: string): Promise<MachineRow> {
  const [row] = await db
    .select()
    .from(stateMachines)
    .where(and(eq(stateMachines.id, id), eq(stateMachines.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('state machine', id)
  return row
}

export async function loadInstance(workspaceId: string, id: string): Promise<InstanceRow> {
  const [row] = await db
    .select()
    .from(machineInstances)
    .where(and(eq(machineInstances.id, id), eq(machineInstances.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('machine instance', id)
  return row
}

export const MACHINE_TOKEN_PREFIX = 'smt_'
export const newMachineToken = (): string => MACHINE_TOKEN_PREFIX + randomBytes(24).toString('base64url')
export const hashMachineToken = (token: string): string => createHash('sha256').update(token).digest('hex')

const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'machine'

/** Per-workspace unique slug (§3.1) — suffix on collision. */
export async function uniqueSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name)
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`
    const [hit] = await db
      .select({ id: stateMachines.id })
      .from(stateMachines)
      .where(and(eq(stateMachines.workspaceId, workspaceId), eq(stateMachines.slug, candidate)))
      .limit(1)
    if (!hit || hit.id === excludeId) return candidate
  }
  return `${base}-${randomBytes(3).toString('hex')}`
}

/** All actions in a definition — transition actions + state entryActions. */
export function collectActions(def: MachineDefinition): Array<{ where: string; action: TransitionAction }> {
  return [
    ...def.states.flatMap((s) => s.entryActions.map((action, i) => ({ where: `state "${s.id}" entryAction ${i}`, action }))),
    ...def.transitions.flatMap((t) => t.actions.map((action, i) => ({ where: `transition "${t.id}" action ${i}`, action }))),
  ]
}

/**
 * Structural checks (plan 13 task 1): exactly one initial state, transitions
 * reference existing states, final states have no outgoing transitions,
 * every state reachable from the initial (BFS).
 */
export function validateDefinition(def: MachineDefinition): string[] {
  const errs: string[] = []
  const stateIds = new Set<string>()
  for (const s of def.states) {
    if (stateIds.has(s.id)) errs.push(`duplicate state id: ${s.id}`)
    stateIds.add(s.id)
  }
  const transitionIds = new Set<string>()
  for (const t of def.transitions) {
    if (transitionIds.has(t.id)) errs.push(`duplicate transition id: ${t.id}`)
    transitionIds.add(t.id)
  }

  const initials = def.states.filter((s) => s.kind === 'initial')
  if (initials.length === 0) errs.push('no initial state')
  if (initials.length > 1) errs.push(`multiple initial states: ${initials.map((s) => s.id).join(', ')}`)

  const finals = new Set(def.states.filter((s) => s.kind === 'final').map((s) => s.id))
  for (const t of def.transitions) {
    for (const ref of [t.from, t.to]) {
      if (!stateIds.has(ref)) errs.push(`transition "${t.id}" references missing state: ${ref}`)
    }
    if (finals.has(t.from)) errs.push(`final state "${t.from}" has outgoing transitions`)
  }

  if (initials.length === 1) {
    const reachable = new Set<string>([initials[0]!.id])
    const queue = [initials[0]!.id]
    while (queue.length > 0) {
      const current = queue.shift()!
      for (const t of def.transitions) {
        if (t.from === current && stateIds.has(t.to) && !reachable.has(t.to)) {
          reachable.add(t.to)
          queue.push(t.to)
        }
      }
    }
    for (const s of def.states) {
      if (!reachable.has(s.id)) errs.push(`unreachable state: ${s.id}`)
    }
  }

  return errs
}

/** Referential checks (async): sourceId / workflowId of every action must exist. */
export async function validateActionRefs(workspaceId: string, def: MachineDefinition): Promise<string[]> {
  const errs: string[] = []
  for (const { where, action } of collectActions(def)) {
    if (action.type === 'sql') {
      const row = await loadSource(workspaceId, action.sourceId).catch(() => null)
      if (!row) errs.push(`${where}: missing data source ${action.sourceId}`)
      else if (!sqlDialectOf(row.type)) {
        errs.push(`${where}: sql action requires a ${SQL_SOURCE_TYPES.join(', ')} source`)
      }
    }
    if (action.type === 'workflow') {
      const [row] = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(and(eq(workflows.id, action.workflowId), eq(workflows.workspaceId, workspaceId)))
        .limit(1)
      if (!row) errs.push(`${where}: missing workflow ${action.workflowId}`)
    }
  }
  return errs
}

// §5.2 DELETE guard: a data source cannot be deleted while a machine definition
// references it via a sql action. Module-level so it registers once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: stateMachines.id, name: stateMachines.name, definition: stateMachines.definition })
    .from(stateMachines)
    .where(eq(stateMachines.workspaceId, workspaceId))
  return rows
    .filter((r) =>
      collectActions(r.definition as MachineDefinition).some(
        ({ action }) => action.type === 'sql' && action.sourceId === sourceId,
      ),
    )
    .map((r) => ({ type: 'state_machine', id: r.id, name: r.name }))
})
