import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { machineHistory, machineInstances } from '../../db/schema/state-machines.js'
import { emitEvent } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { getQueue } from '../../queue/index.js'
import type { MachineDefinition, MachineState, MachineTransition, TransitionAction, TransitionCondition } from './schemas.js'
import type { HistoryRow, InstanceRow, MachineRow } from './service.js'

/**
 * Transition engine (§17.2 semantics). Event delivery is transactional per
 * instance: the row is SELECT ... FOR UPDATE-locked, so concurrent posts of the
 * same event serialize and exactly one wins the transition. Actions are
 * enqueued POST-COMMIT (at-least-once) — the history row id + action index is
 * the idempotency key the executor checks before re-running side effects.
 */

// ---- condition evaluation ----------------------------------------------------

/** Dot-path lookup: `payload.*` wins over `context.*` (§17.2). */
export function resolveField(field: string, payload: Record<string, unknown>, context: Record<string, unknown>): unknown {
  const fromPayload = lookupPath(payload, field)
  return fromPayload !== undefined ? fromPayload : lookupPath(context, field)
}

function lookupPath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      const idx = Number(part)
      current = part === 'length' ? current.length : Number.isInteger(idx) ? current[idx] : undefined
      continue
    }
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Loose equality: numeric when both sides are number-ish, JSON-deep otherwise. */
function looseEquals(a: unknown, b: unknown): boolean {
  const na = asNumber(a)
  const nb = asNumber(b)
  if (na !== null && nb !== null) return na === nb
  if (a === b) return true
  if (a === null || b === null || a === undefined || b === undefined) return false
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

export function evaluateCondition(cond: TransitionCondition, actual: unknown): boolean {
  switch (cond.operator) {
    case '==':
      return looseEquals(actual, cond.value)
    case '!=':
      return !looseEquals(actual, cond.value)
    case '>':
    case '>=':
    case '<':
    case '<=': {
      const a = asNumber(actual)
      const b = asNumber(cond.value)
      if (a === null || b === null) return false
      if (cond.operator === '>') return a > b
      if (cond.operator === '>=') return a >= b
      if (cond.operator === '<') return a < b
      return a <= b
    }
    case 'contains':
      if (typeof actual === 'string') return actual.includes(String(cond.value ?? ''))
      if (Array.isArray(actual)) return actual.some((item) => looseEquals(item, cond.value))
      return false
    case 'exists':
      return actual !== undefined
  }
}

export interface ConditionResult {
  field: string
  operator: TransitionCondition['operator']
  value: unknown
  actual: unknown
  passed: boolean
}

export interface TransitionEvaluation {
  transitionId: string
  logic: 'AND' | 'OR'
  matched: boolean
  results: ConditionResult[]
}

export function evaluateTransition(
  transition: MachineTransition,
  payload: Record<string, unknown>,
  context: Record<string, unknown>,
): TransitionEvaluation {
  const results: ConditionResult[] = transition.conditions.map((cond) => {
    const actual = resolveField(cond.field, payload, context)
    return { field: cond.field, operator: cond.operator, value: cond.value ?? null, actual: actual ?? null, passed: evaluateCondition(cond, actual) }
  })
  const matched =
    results.length === 0 ||
    (transition.conditionLogic === 'AND' ? results.every((r) => r.passed) : results.some((r) => r.passed))
  return { transitionId: transition.id, logic: transition.conditionLogic, matched, results }
}

// ---- action enqueue (post-commit, at-least-once) -------------------------------

/** jobId = historyId-index — duplicate enqueues dedupe, retries stay at-least-once. */
export async function enqueueHistoryActions(workspaceId: string, historyId: string, actionCount: number): Promise<void> {
  const queue = getQueue('machine-actions')
  for (let actionIndex = 0; actionIndex < actionCount; actionIndex++) {
    await queue.add(
      'machine-action',
      { meta: { workspaceId, enqueuedAt: new Date().toISOString() }, historyId, actionIndex },
      { jobId: `${historyId}-${actionIndex}`, attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
    )
  }
}

// ---- instance lifecycle ---------------------------------------------------------

export function initialStateOf(def: MachineDefinition): MachineState {
  const initials = def.states.filter((s) => s.kind === 'initial')
  if (initials.length !== 1) {
    throw errors.conflict('invalid_definition', 'Machine definition must have exactly one initial state', {
      errors: initials.length === 0 ? ['no initial state'] : ['multiple initial states'],
    })
  }
  return initials[0]!
}

/** Create an instance at the initial state and enqueue its entryActions. */
export async function createInstance(
  machine: MachineRow,
  input: { businessKey: string; context?: Record<string, unknown> },
): Promise<InstanceRow> {
  const def = machine.definition as MachineDefinition
  const initial = initialStateOf(def)

  const { instance, history } = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(machineInstances)
      .values({
        machineId: machine.id,
        workspaceId: machine.workspaceId,
        businessKey: input.businessKey,
        currentState: initial.id,
        context: input.context ?? {},
        status: initial.kind === 'final' ? 'completed' : 'running',
      })
      .onConflictDoNothing({ target: [machineInstances.machineId, machineInstances.businessKey] })
      .returning()
    if (!row) {
      throw errors.conflict('business_key_exists', `An instance with businessKey "${input.businessKey}" already exists`)
    }
    const [hist] = await tx
      .insert(machineHistory)
      .values({
        instanceId: row.id,
        machineId: machine.id,
        workspaceId: machine.workspaceId,
        kind: 'created',
        fromState: null,
        toState: initial.id,
        event: '$created',
        payload: input.context ?? {},
        actions: initial.entryActions,
      })
      .returning()
    return { instance: row, history: hist! }
  })

  // post-commit: entry actions of the initial state (at-least-once)
  await enqueueHistoryActions(machine.workspaceId, history.id, initial.entryActions.length)
  emitEvent({
    workspaceId: machine.workspaceId,
    kind: 'machine.instance_created',
    resourceType: 'machine_instance',
    resourceId: instance.id,
    payload: { machineId: machine.id, businessKey: instance.businessKey, state: initial.id },
  })
  return instance
}

// ---- event delivery ---------------------------------------------------------------

export interface DeliveryResult {
  transitioned: boolean
  instance: InstanceRow
  history: HistoryRow
  from: string
  to: string | null
}

/**
 * Deliver an event to an instance. First matching transition (definition
 * order) wins; conditions read `payload.*` then `context.*`. No match → the
 * event is recorded as an "ignored" history entry and 200 {transitioned:false}
 * is returned (documented choice from plan 13 task 2).
 */
export async function deliverEvent(
  machine: MachineRow,
  instanceId: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<DeliveryResult> {
  if (machine.status === 'paused') {
    throw errors.conflict('machine_paused', 'State machine is paused and rejects events')
  }
  const def = machine.definition as MachineDefinition
  const stateById = new Map(def.states.map((s) => [s.id, s]))

  const result = await db.transaction(async (tx) => {
    // row lock — concurrent deliveries to this instance serialize here (§17.2)
    const [instance] = await tx.select().from(machineInstances).where(eq(machineInstances.id, instanceId)).for('update')
    if (!instance || instance.machineId !== machine.id) throw errors.notFound('machine instance', instanceId)
    if (instance.status === 'completed') {
      throw errors.conflict('instance_completed', 'Instance is in a final state and rejects further events')
    }

    const context = instance.context as Record<string, unknown>
    const evaluations: TransitionEvaluation[] = []
    let matched: MachineTransition | null = null
    for (const t of def.transitions) {
      if (t.from !== instance.currentState || t.event !== event) continue
      const evaluation = evaluateTransition(t, payload, context)
      evaluations.push(evaluation)
      if (evaluation.matched) {
        matched = t
        break // first matching transition wins
      }
    }

    if (!matched) {
      const [hist] = await tx
        .insert(machineHistory)
        .values({
          instanceId: instance.id,
          machineId: machine.id,
          workspaceId: machine.workspaceId,
          kind: 'ignored',
          fromState: instance.currentState,
          toState: null,
          event,
          payload,
          conditionsEvaluated: evaluations,
        })
        .returning()
      return { transitioned: false as const, instance, history: hist!, from: instance.currentState, to: null }
    }

    const toState = stateById.get(matched.to)
    if (!toState) {
      throw errors.conflict('invalid_definition', `Transition "${matched.id}" targets missing state: ${matched.to}`)
    }

    // context merge: event payload keys overwrite existing context keys
    const mergedContext = { ...context, ...payload }
    const actions: TransitionAction[] = [...matched.actions, ...toState.entryActions]
    const completed = toState.kind === 'final'

    const [hist] = await tx
      .insert(machineHistory)
      .values({
        instanceId: instance.id,
        machineId: machine.id,
        workspaceId: machine.workspaceId,
        kind: 'transitioned',
        fromState: instance.currentState,
        toState: toState.id,
        event,
        payload,
        transitionId: matched.id,
        conditionsEvaluated: evaluations,
        actions,
      })
      .returning()
    const [updated] = await tx
      .update(machineInstances)
      .set({
        currentState: toState.id,
        context: mergedContext,
        status: completed ? 'completed' : instance.status,
      })
      .where(eq(machineInstances.id, instance.id))
      .returning()
    return { transitioned: true as const, instance: updated!, history: hist!, from: instance.currentState, to: toState.id }
  })

  // post-commit: queue delivery is at-least-once; executors dedupe by history id + index
  if (result.transitioned) {
    const actions = result.history.actions as TransitionAction[]
    await enqueueHistoryActions(machine.workspaceId, result.history.id, actions.length)
  }
  emitEvent({
    workspaceId: machine.workspaceId,
    kind: result.transitioned ? 'machine.transitioned' : 'machine.event_ignored',
    resourceType: 'machine_instance',
    resourceId: result.instance.id,
    payload: {
      machineId: machine.id,
      businessKey: result.instance.businessKey,
      event,
      from: result.from,
      to: result.to,
    },
  })
  return result
}
