import { describe, expect, it } from 'vitest'
import {
  createWidgetSchema,
  describeWidgetInput,
  identityMatches,
  publicSuggestion,
  resolveWidgetInput,
  signWidgetUser,
  type WidgetSuggestion,
} from '../src/modules/support/widgets.js'

/**
 * The widget's two judgements, on their own — no app, no database: whose request
 * this is (the identity signature) and what a submitted form may carry into a
 * workflow's `ctx.input`.
 */

const WORKFLOW = '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234'

const suggestion = createWidgetSchema.parse({
  name: 'Back office',
  suggestions: [
    {
      id: 'update-policy',
      label: 'Update policy',
      workflowId: WORKFLOW,
      fields: [
        { name: 'input1', label: 'User' },
        { name: 'amount', label: 'Amount', type: 'number' },
        { name: 'kind', label: 'Kind', type: 'select', options: ['a', 'b'], required: false },
      ],
    },
  ],
}).suggestions[0] as WidgetSuggestion

describe('widget identity', () => {
  const secret = 'swg_test-secret'

  it('accepts only the signature of exactly this user id', () => {
    const hash = signWidgetUser(secret, 'user-1')
    expect(identityMatches(secret, 'user-1', hash)).toBe(true)
    expect(identityMatches(secret, 'user-1', hash.toUpperCase())).toBe(true)
    // somebody else's id with a signature lifted from this page
    expect(identityMatches(secret, 'user-2', hash)).toBe(false)
    expect(identityMatches('swg_other', 'user-1', hash)).toBe(false)
    expect(identityMatches(secret, 'user-1', '')).toBe(false)
    expect(identityMatches(secret, 'user-1', hash.slice(0, 10))).toBe(false)
  })
})

describe('widget suggestion input', () => {
  it('keeps declared values, typed', () => {
    expect(resolveWidgetInput(suggestion, { input1: ' u1 ', amount: '12.5', kind: 'a' })).toEqual({
      input1: 'u1',
      amount: 12.5,
      kind: 'a',
    })
    // an optional field left blank is absent, not an empty string
    expect(resolveWidgetInput(suggestion, { input1: 'u1', amount: 3, kind: '' })).toEqual({ input1: 'u1', amount: 3 })
  })

  it('refuses rather than repairs', () => {
    expect(() => resolveWidgetInput(suggestion, { input1: 'u1', amount: 1, extra: 'x' })).toThrow(/takes no "extra"/)
    expect(() => resolveWidgetInput(suggestion, { amount: 1 })).toThrow(/User is required/)
    expect(() => resolveWidgetInput(suggestion, { input1: '   ', amount: 1 })).toThrow(/User is required/)
    expect(() => resolveWidgetInput(suggestion, { input1: 'u1', amount: 'ten' })).toThrow(/must be a number/)
    expect(() => resolveWidgetInput(suggestion, { input1: 'u1', amount: 1, kind: 'c' })).toThrow(/listed options/)
  })

  it('describes the request by label', () => {
    expect(describeWidgetInput(suggestion, { input1: 'u1', amount: 2 }, 'please')).toBe('please\n\nUser: u1\nAmount: 2')
  })

  it('never hands the page the workflow behind a suggestion', () => {
    expect(JSON.stringify(publicSuggestion(suggestion))).not.toContain(WORKFLOW)
  })
})

describe('widget definition', () => {
  const base = { label: 'x', workflowId: WORKFLOW }

  it('mints an id for a new suggestion and keeps a given one', () => {
    const parsed = createWidgetSchema.parse({ name: 'w', suggestions: [base, { ...base, id: 'kept' }] })
    expect(parsed.suggestions[0]!.id).toMatch(/^[a-f0-9]{12}$/)
    expect(parsed.suggestions[1]!.id).toBe('kept')
  })

  it('refuses a field name that is not an identifier, duplicates, and an empty select', () => {
    const bad = (fields: unknown[]) => createWidgetSchema.safeParse({ name: 'w', suggestions: [{ ...base, fields }] }).success
    expect(bad([{ name: "x'; drop", label: 'l' }])).toBe(false)
    expect(bad([{ name: 'a', label: 'l' }, { name: 'a', label: 'm' }])).toBe(false)
    expect(bad([{ name: 'a', label: 'l', type: 'select' }])).toBe(false)
  })
})
