import { beforeEach, describe, expect, it, vi } from 'vitest'
import { validateDag } from '../src/modules/workflows/compile.js'
import { taskSpecSchema, type TaskSpec } from '../src/modules/workflows/schemas.js'
import { renderTemplate, type TemplateContext } from '../src/modules/workflows/templates.js'
import { evaluateWhen } from '../src/modules/workflows/when.js'
import type { TaskContext } from '../src/modules/workflows/tasks/index.js'
import { WORKFLOW_TEMPLATES } from '../src/modules/workflows/workflow-templates.js'

/**
 * The general `model` task: a registry model asked one question inside any
 * graph, whose ANSWER IS THE TASK OUTPUT. The tests below are about the two
 * things that makes true — that the answer is reachable downstream through the
 * ordinary `tasks.<id>` channel, and that the call is governed exactly like an
 * assistant turn — plus the JSON contract, which is prompt-and-parse and so is
 * the part that can actually go wrong at run time.
 */

const chat = vi.fn()
const recordWorkflowModelCall = vi.fn()
const loadSettings = vi.fn(async () => ({ enabled: true }))

vi.mock('../src/modules/assistant/service.js', () => ({
  loadSettings: (...args: unknown[]) => loadSettings(...(args as [])),
  resolveAssistantModel: vi.fn(async () => ({
    model: { id: 'model-1', name: 'Local Llama' },
    source: { kind: 'provider', provider: 'ollama', modelId: 'llama3', baseUrl: null, credRef: null },
    apiKey: null,
  })),
}))

vi.mock('../src/modules/models/drivers.js', () => ({
  predictionDrivers: { ollama: { chat: (ctx: unknown) => chat(ctx) } },
}))

vi.mock('../src/modules/models/service.js', () => ({
  recordWorkflowModelCall: (args: unknown) => recordWorkflowModelCall(args),
}))

const { runModelTask } = await import('../src/modules/workflows/tasks/model.js')

const modelTask = (run: Partial<Extract<TaskSpec['run'], { kind: 'model' }>> = {}): TaskSpec =>
  taskSpecSchema.parse({
    id: 'classify',
    name: 'Classify',
    needs: [],
    run: { kind: 'model', prompt: 'Classify this.', ...run },
  })

const ctxFor = (spec: TaskSpec, over: Partial<TaskContext> = {}): TaskContext =>
  ({
    workspaceId: 'ws-1',
    workflow: { id: 'wf-1', name: 'Route inbound', slug: 'route-inbound' },
    runId: 'run-1',
    spec,
    attempt: 1,
    mapIndex: null,
    item: null,
    dryRun: false,
    inputs: {},
    inputRefs: {},
    rows: [],
    input: null,
    trigger: 'support',
    runStartedAt: '2026-08-27T00:00:00.000Z',
    interval: null,
    payload: { caseId: 'case-9', message: 'my card was charged twice' },
    timeoutMs: 30_000,
    log: () => {},
    signal: new AbortController().signal,
    ...over,
  }) as unknown as TaskContext

beforeEach(() => {
  chat.mockReset()
  recordWorkflowModelCall.mockReset()
  loadSettings.mockReset()
  loadSettings.mockResolvedValue({ enabled: true })
})

describe('model task: schema', () => {
  it('defaults to the workspace assistant model and a text reply', () => {
    const run = modelTask().run as Extract<TaskSpec['run'], { kind: 'model' }>
    expect(run.modelId).toBeNull()
    expect(run.responseFormat).toBe('text')
    expect(run.input).toEqual({})
  })

  it('rejects an outputKey that is not a plain identifier — it becomes a template path', () => {
    expect(() => modelTask({ outputKey: 'my key' })).toThrow()
  })
})

describe('model task: validation', () => {
  it('needs a prompt', () => {
    expect(validateDag([modelTask({ prompt: '   ' })])[0]?.message).toMatch(/no prompt/)
  })

  it('refuses a remote executor — the task holds the provider credential', () => {
    const spec = { ...modelTask(), executor: { kind: 'node' as const, roleTag: 'batch' } }
    expect(validateDag([spec]).map((i) => i.message).join(' ')).toMatch(/always runs inline/)
  })

  it('accepts an ordinary inline model task', () => {
    expect(validateDag([modelTask()])).toEqual([])
  })
})

describe('model task: the call', () => {
  it('renders run data into the prompt and passes named input as JSON', async () => {
    chat.mockResolvedValue({ content: 'billing' })
    const spec = modelTask({
      system: 'You are a triage bot for {{workflow.name}}.',
      prompt: 'Classify this message.',
      input: { message: '{{ctx.message}}', upstream: '{{tasks.fetch.tier}}' },
    })
    const result = await runModelTask(ctxFor(spec, { inputs: { fetch: { tier: 'gold' } } }))

    const sent = chat.mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> }
    expect(sent.messages[0]!.content).toBe('You are a triage bot for Route inbound.')
    expect(sent.messages[1]!.content).toContain('my card was charged twice')
    expect(sent.messages[1]!.content).toContain('"upstream": "gold"')
    expect(result.output).toBe('billing')
    expect(recordWorkflowModelCall).toHaveBeenCalledWith(expect.objectContaining({ status: 200, modelId: 'model-1' }))
  })

  it('fails rather than calling the model when the prompt renders empty', async () => {
    await expect(runModelTask(ctxFor(modelTask({ prompt: '{{ctx.missing}}' })))).rejects.toThrow(/empty prompt/)
    expect(chat).not.toHaveBeenCalled()
  })

  it('is a side effect: a dry run renders the prompt and spends nothing', async () => {
    const result = await runModelTask(ctxFor(modelTask(), { dryRun: true, input: { rows: 1 } }))
    expect(chat).not.toHaveBeenCalled()
    expect(result.dryRunSkipped).toBe(true)
    expect(result.preview?.prompt).toContain('Classify this.')
    // pass-through, so a `when` guard below still has something to read
    expect(result.output).toEqual({ rows: 1 })
  })

  it('obeys the assistant kill switch — a workflow is not a cheaper way to call a model', async () => {
    loadSettings.mockResolvedValue({ enabled: false })
    await expect(runModelTask(ctxFor(modelTask()))).rejects.toThrow(/switched off/)
    expect(chat).not.toHaveBeenCalled()
  })

  it('parses a fenced JSON reply into a real value', async () => {
    chat.mockResolvedValue({ content: '```json\n{"category":"billing","urgency":"high"}\n```' })
    const result = await runModelTask(ctxFor(modelTask({ responseFormat: 'json' })))
    expect(result.output).toEqual({ category: 'billing', urgency: 'high' })
  })

  it('asks once more when the first JSON reply is prose, and uses the second', async () => {
    chat.mockResolvedValueOnce({ content: 'Sure! Here you go.' })
    chat.mockResolvedValueOnce({ content: '{"category":"security"}' })
    const result = await runModelTask(ctxFor(modelTask({ responseFormat: 'json' })))
    expect(chat).toHaveBeenCalledTimes(2)
    expect(result.output).toEqual({ category: 'security' })
    expect(result.preview?.retried).toBe(true)
  })

  it('fails the task after a second miss instead of passing prose downstream', async () => {
    chat.mockResolvedValue({ content: 'still prose' })
    await expect(runModelTask(ctxFor(modelTask({ responseFormat: 'json' })))).rejects.toThrow(/prose twice/)
    expect(recordWorkflowModelCall).toHaveBeenCalledWith(expect.objectContaining({ status: 422 }))
  })

  it('wraps under outputKey only when one is set', async () => {
    chat.mockResolvedValue({ content: '{"category":"bug"}' })
    const result = await runModelTask(ctxFor(modelTask({ responseFormat: 'json', outputKey: 'ai' })))
    expect(result.output).toEqual({ ai: { category: 'bug' } })
  })

  it('gives a mapped instance its own item, so fan-out is N different calls', async () => {
    chat.mockResolvedValue({ content: 'ok' })
    await runModelTask(ctxFor(modelTask(), { mapIndex: 2, item: { id: 'row-3' } }))
    const sent = chat.mock.calls[0]![0] as { messages: Array<{ content: string }> }
    expect(sent.messages[0]!.content).toContain('"row-3"')
  })
})

describe('model task: the answer downstream', () => {
  const tpl = (tasks: Record<string, unknown>): TemplateContext => ({
    run: { id: 'run-1', trigger: 'support', startedAt: null },
    workflow: { id: 'wf-1', name: 'Route inbound', slug: 'route-inbound' },
    rows: [],
    output: null,
    ctx: null,
    tasks,
  })

  it('is addressable by task id in an action template', () => {
    const text = renderTemplate('AI classified this as {{tasks.classify.category}}', tpl({
      classify: { category: 'security' },
    }))
    expect(text).toBe('AI classified this as security')
  })

  it('is addressable by task id in a `when` guard', () => {
    const scope = { tasks: { classify: { category: 'security', confidence: 0.9 } } }
    expect(evaluateWhen('tasks.classify.category == "security" && tasks.classify.confidence > 0.7', scope)).toBe(true)
    expect(evaluateWhen('tasks.classify.category == "billing"', scope)).toBe(false)
  })
})

describe('the classify-and-route template', () => {
  const template = WORKFLOW_TEMPLATES.find((t) => t.id === 'classify-and-route')!

  it('is a valid graph out of the box', () => {
    expect(validateDag(template.tasks)).toEqual([])
  })

  it('routes on the fields the model returned, so the branch needs no AI-specific primitive', () => {
    const page = template.tasks.find((t) => t.id === 'page_oncall')!
    expect(page.when).toContain('tasks.classify.category')
    expect(evaluateWhen(page.when!, { tasks: { classify: { category: 'security', urgency: 'low' } } })).toBe(true)
    expect(evaluateWhen(page.when!, { tasks: { classify: { category: 'billing', urgency: 'low' } } })).toBe(false)
  })
})
