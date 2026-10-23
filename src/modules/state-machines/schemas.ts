import { z } from 'zod'

/**
 * §17.1 entity shapes. The definition is stored as-given (drafts allowed) —
 * semantic checks (initial state, reachability, refs) live in
 * POST /state-machines/:id/validate and in validateDefinition().
 */

export const transitionActionSchema = z.discriminatedUnion('type', [
  /** params from event payload/context via `:name` placeholders */
  z.object({ type: z.literal('sql'), sourceId: z.string().uuid(), query: z.string().min(1).max(20_000) }),
  z.object({
    type: z.literal('webhook'),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
    url: z.string().url().max(2048),
    /** `{{payload.x}}` / `{{context.x}}` template — sent as the request body */
    body: z.string().max(20_000).default(''),
    /** bearer source whose `signingSecret` signs the delivery (X-Ibrahim-Signature) */
    signingSourceId: z.string().uuid().optional(),
  }),
  z.object({ type: z.literal('workflow'), workflowId: z.string().uuid() }),
])

export type TransitionAction = z.infer<typeof transitionActionSchema>

export const CONDITION_OPERATORS = ['==', '!=', '>', '>=', '<', '<=', 'contains', 'exists'] as const

export const conditionSchema = z.object({
  /** dot path resolved from payload.* then context.* */
  field: z.string().min(1).max(512),
  operator: z.enum(CONDITION_OPERATORS),
  value: z.unknown().optional(),
})

export type TransitionCondition = z.infer<typeof conditionSchema>

export const stateSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().max(255).default(''),
  kind: z.enum(['initial', 'normal', 'final']).default('normal'),
  description: z.string().max(2000).default(''),
  /** run whenever the state is entered (initial entryActions run on instance create) */
  entryActions: z.array(transitionActionSchema).max(10).default([]),
})

export type MachineState = z.infer<typeof stateSchema>

export const transitionSchema = z.object({
  id: z.string().min(1).max(120),
  from: z.string().min(1).max(120),
  to: z.string().min(1).max(120),
  event: z.string().min(1).max(255),
  conditionLogic: z.enum(['AND', 'OR']).default('AND'),
  conditions: z.array(conditionSchema).max(20).default([]),
  actions: z.array(transitionActionSchema).max(10).default([]),
})

export type MachineTransition = z.infer<typeof transitionSchema>

export const definitionSchema = z.object({
  states: z.array(stateSchema).max(200).default([]),
  transitions: z.array(transitionSchema).max(500).default([]),
})

export type MachineDefinition = z.infer<typeof definitionSchema>

export const createMachineSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  definition: definitionSchema.default({ states: [], transitions: [] }),
  /** React Flow layout — opaque to the engine (§17.1) */
  layout: z.record(z.unknown()).nullable().default(null),
  status: z.enum(['active', 'paused']).default('active'),
  /** webhook ingress may create missing instances — off by default (§17.2) */
  autoCreateInstances: z.boolean().default(false),
})

export const patchMachineSchema = createMachineSchema.partial()

export type CreateMachineInput = z.infer<typeof createMachineSchema>

export const createInstanceSchema = z.object({
  businessKey: z.string().min(1).max(255),
  context: z.record(z.unknown()).default({}),
})

export const deliverEventSchema = z.object({
  event: z.string().min(1).max(255),
  payload: z.record(z.unknown()).default({}),
})

export const ingressEventSchema = deliverEventSchema.extend({
  businessKey: z.string().min(1).max(255),
})
