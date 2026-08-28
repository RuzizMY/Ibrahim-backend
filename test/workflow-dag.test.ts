import { describe, expect, it } from 'vitest'
import {
  compileLegacy,
  compileWorkflow,
  descendantsOf,
  leafTaskIds,
  topoOrder,
  validateDag,
} from '../src/modules/workflows/compile.js'
import type { TaskSpec } from '../src/modules/workflows/schemas.js'
import type { WorkflowRow } from '../src/modules/workflows/service.js'
import { evaluateWhen, WhenError } from '../src/modules/workflows/when.js'

/**
 * WORKFLOW_DAG W1 — pure unit coverage for the compiler, the graph checks and the
 * `when` evaluator. No Postgres, no Redis: these are the parts that decide
 * whether a run is even schedulable, so they must be testable without a stack.
 */

const task = (id: string, needs: string[] = [], extra: Partial<TaskSpec> = {}): TaskSpec => ({
  id,
  name: id,
  needs,
  run: { kind: 'script', language: 'nodejs', code: 'return rows', memoryMb: 256 },
  onFailure: 'fail',
  ...extra,
})

const SOURCE_ID = '11111111-1111-1111-1111-111111111111'

describe('compile: legacy trio → tasks', () => {
  it('source + transform + action becomes a three-task line', () => {
    const tasks = compileLegacy(
      { type: 'datasource', sourceId: SOURCE_ID, query: { kind: 'sql', text: 'select 1' } },
      { language: 'python', code: 'return rows', timeoutMs: 5000, memoryMb: 128 },
      { type: 'webhook', url: 'https://example.test/hook', method: 'POST', headers: {}, bodyTemplate: '' },
    )
    expect(tasks.map((t) => [t.id, t.needs])).toEqual([
      ['source', []],
      ['transform', ['source']],
      ['action', ['transform']],
    ])
    expect(tasks[0]!.run).toEqual({ kind: 'query', sourceId: SOURCE_ID, query: { kind: 'sql', text: 'select 1' } })
    expect(tasks[1]!.timeoutMs).toBe(5000)
  })

  it('source "none" drops the source task and rewires the chain', () => {
    const tasks = compileLegacy({ type: 'none' }, { language: 'nodejs', code: 'return 1', timeoutMs: 1000, memoryMb: 64 }, {
      type: 'telegram',
      sourceId: SOURCE_ID,
      template: 'x',
    })
    expect(tasks.map((t) => t.id)).toEqual(['transform', 'action'])
    expect(tasks[0]!.needs).toEqual([])
    expect(tasks[1]!.needs).toEqual(['transform'])
  })

  it('a saved-search source compiles to its own task kind', () => {
    const [first] = compileLegacy({ type: 'saved_search', savedSearchId: SOURCE_ID }, null, {
      type: 'telegram',
      sourceId: SOURCE_ID,
      template: 'x',
    })
    expect(first!.run).toEqual({ kind: 'saved-search', savedSearchId: SOURCE_ID })
  })

  it('stored tasks win over the legacy fields', () => {
    const row = {
      tasks: [task('a'), task('b', ['a'])],
      source: { type: 'none' },
      transform: null,
      action: { type: 'telegram', sourceId: SOURCE_ID, template: 'x' },
    } as unknown as WorkflowRow
    expect(compileWorkflow(row).map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('a workflow with neither tasks nor action is rejected, not silently empty', () => {
    const row = { tasks: null, source: { type: 'none' }, transform: null, action: null } as unknown as WorkflowRow
    expect(() => compileWorkflow(row)).toThrow(/no runnable step/)
  })
})

describe('DAG validation', () => {
  it('accepts a diamond', () => {
    const tasks = [task('a'), task('b', ['a']), task('c', ['a']), task('d', ['b', 'c'])]
    expect(validateDag(tasks)).toEqual([])
    expect(topoOrder(tasks)).toEqual([['a'], ['b', 'c'], ['d']])
    expect(leafTaskIds(tasks)).toEqual(['d'])
  })

  it('reports duplicates, unknown needs and self-dependency together', () => {
    const issues = validateDag([task('a'), task('a'), task('b', ['nope']), task('c', ['c'])])
    const text = issues.map((i) => i.message).join(' | ')
    expect(text).toMatch(/duplicate task id "a"/)
    expect(text).toMatch(/needs unknown task "nope"/)
    expect(text).toMatch(/depends on itself/)
  })

  it('detects a cycle and names the stuck tasks', () => {
    const issues = validateDag([task('a', ['c']), task('b', ['a']), task('c', ['b'])])
    expect(issues.some((i) => /cycle detected/.test(i.message))).toBe(true)
  })

  it('descendantsOf walks the whole downstream cone', () => {
    const tasks = [task('a'), task('b', ['a']), task('c', ['a']), task('d', ['b', 'c']), task('e')]
    expect([...descendantsOf(tasks, ['b'])].sort()).toEqual(['b', 'd'])
    expect([...descendantsOf(tasks, ['a'])].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect([...descendantsOf(tasks, ['e'])]).toEqual(['e'])
  })
})

describe('when expressions', () => {
  const scope = {
    tasks: { fetch: { count: 5, label: 'prod-api', items: ['a', 'b'] }, empty: [] },
    run: { trigger: 'manual' },
    ctx: { env: 'prod' },
  }

  it('compares numbers, strings and paths', () => {
    expect(evaluateWhen('tasks.fetch.count > 3', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.count <= 5', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.label == "prod-api"', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.label != "prod-api"', scope)).toBe(false)
    expect(evaluateWhen('tasks.fetch.items.length == 2', scope)).toBe(true)
  })

  it('handles boolean composition, negation and parentheses', () => {
    expect(evaluateWhen('ctx.env == "prod" && tasks.fetch.count > 1', scope)).toBe(true)
    expect(evaluateWhen('ctx.env == "dev" || run.trigger == "manual"', scope)).toBe(true)
    expect(evaluateWhen('!(ctx.env == "dev")', scope)).toBe(true)
    expect(evaluateWhen('(ctx.env == "dev" || ctx.env == "stg") && tasks.fetch.count > 0', scope)).toBe(false)
  })

  it('treats empty collections as falsy and an empty guard as pass', () => {
    expect(evaluateWhen('tasks.empty', scope)).toBe(false)
    expect(evaluateWhen('tasks.fetch.items', scope)).toBe(true)
    expect(evaluateWhen('   ', scope)).toBe(true)
  })

  it('supports the word operators', () => {
    expect(evaluateWhen('tasks.fetch.label contains "api"', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.label startsWith "prod"', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.label matches "^prod-.*$"', scope)).toBe(true)
    expect(evaluateWhen('tasks.fetch.items contains "b"', scope)).toBe(true)
  })

  it('missing data is false, never a throw', () => {
    expect(evaluateWhen('tasks.nope.count > 0', scope)).toBe(false)
    expect(evaluateWhen('tasks.nope', scope)).toBe(false)
  })

  it('rejects anything that is not the tiny grammar — no eval reachable', () => {
    expect(() => evaluateWhen('process.exit(1)', scope)).toThrow(WhenError)
    expect(() => evaluateWhen('1 +', scope)).toThrow(WhenError)
    expect(() => evaluateWhen('"unterminated', scope)).toThrow(WhenError)
  })
})
