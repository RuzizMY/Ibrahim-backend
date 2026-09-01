import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { maskedKeys, planQuery, type FieldCatalog, type ResolvedField } from '../src/modules/analytics/plan.js'
import {
  createPolicySchema,
  patchPolicySchema,
  policyMatches,
  resolvePolicies,
  simulatePolicySchema,
  type PolicyRow,
} from '../src/modules/analytics/policy.js'
import { analyticsQuerySchema } from '../src/modules/analytics/schemas.js'
import { compileSql } from '../src/modules/analytics/sql.js'
import type { DatasetRow } from '../src/modules/datasets/service.js'

/**
 * PLAN_12 D5 — row-level and column-level security.
 *
 * Pure, like the D0 suite: policies are built by hand and folded against a
 * hand-built catalog, so the whole enforcement path runs with no database and
 * no server. What is really being asserted is that a restriction always
 * NARROWS, that a refusal is a refusal (never a quietly smaller answer), and
 * that a policy's values land in the statement as bound parameters exactly like
 * a chart's own.
 */

const field = (over: Partial<ResolvedField> & { key: string }): ResolvedField => ({
  label: over.key,
  kind: 'dimension',
  expression: over.key,
  agg: null,
  percentile: null,
  semanticType: 'text',
  format: null,
  sensitive: false,
  hidden: false,
  derived: false,
  ...over,
})

const dataset = (over: Partial<DatasetRow> = {}): DatasetRow =>
  ({
    id: 'ds-1',
    workspaceId: 'ws-1',
    label: 'Sales',
    sourceId: 'src-1',
    query: 'SELECT * FROM sales',
    fields: [],
    cache: null,
    refreshedAt: null,
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as DatasetRow

const FIELDS = new Map<string, ResolvedField>([
  ['branch', field({ key: 'branch' })],
  ['region', field({ key: 'region' })],
  ['email', field({ key: 'email', semanticType: 'email', sensitive: true })],
  ['salary', field({ key: 'salary', kind: 'metric', agg: 'sum', semanticType: 'currency', sensitive: true })],
  ['revenue', field({ key: 'revenue', kind: 'metric', agg: 'sum', semanticType: 'currency' })],
])

const policy = (over: Partial<PolicyRow> & { subjectType: PolicyRow['subjectType']; subjectId: string }): PolicyRow =>
  ({
    id: `pol-${over.subjectId}`,
    workspaceId: 'ws-1',
    datasetId: 'ds-1',
    name: '',
    rowFilter: [],
    maskedFields: [],
    maskSensitive: false,
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as PolicyRow

const catalog = (over: Partial<FieldCatalog> = {}): FieldCatalog => ({
  dataset: dataset(),
  joins: [],
  fields: FIELDS,
  masked: new Set(),
  policy: { filters: [], masked: new Set(), maskSensitive: false, applied: [] },
  ...over,
})

const query = (over: Record<string, unknown>) => analyticsQuerySchema.parse({ datasetId: crypto.randomUUID(), ...over })

const expectRefusal = (fn: () => unknown, code: string): AppError => {
  try {
    fn()
    throw new Error(`expected ${code}, but the call succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe(code)
    return err as AppError
  }
}

describe('subject matching', () => {
  it('matches a role, a user and an embed, and nothing else', () => {
    const rolePolicy = policy({ subjectType: 'role', subjectId: 'viewer' })
    expect(policyMatches(rolePolicy, { userId: 'u1', role: 'viewer' })).toBe(true)
    expect(policyMatches(rolePolicy, { userId: 'u1', role: 'editor' })).toBe(false)

    const userPolicy = policy({ subjectType: 'user', subjectId: 'u1' })
    expect(policyMatches(userPolicy, { userId: 'u1', role: 'admin' })).toBe(true)
    expect(policyMatches(userPolicy, { userId: 'u2', role: 'admin' })).toBe(false)

    const embedPolicy = policy({ subjectType: 'embed', subjectId: 'e1' })
    expect(policyMatches(embedPolicy, { userId: null, role: null, embedId: 'e1' })).toBe(true)
    expect(policyMatches(embedPolicy, { userId: null, role: null })).toBe(false)
  })

  it('leaves an admin alone unless a policy names them — nobody is implicitly covered', () => {
    const policies = [policy({ subjectType: 'role', subjectId: 'viewer', maskedFields: ['email'] })]
    expect(resolvePolicies(policies, { userId: 'u1', role: 'admin' }).applied).toEqual([])
    expect(resolvePolicies(policies, { userId: 'u1', role: 'viewer' }).applied).toHaveLength(1)
  })
})

describe('composition', () => {
  it('ANDs every matching policy — a second policy can only narrow', () => {
    const effect = resolvePolicies(
      [
        policy({
          subjectType: 'role',
          subjectId: 'viewer',
          rowFilter: [{ field: 'region', operator: 'equals', value: 'MY' }],
        }),
        policy({
          subjectType: 'user',
          subjectId: 'u1',
          rowFilter: [{ field: 'branch', operator: 'in', value: ['KL', 'JB'] }],
          maskedFields: ['email'],
        }),
      ],
      { userId: 'u1', role: 'viewer' },
    )
    expect(effect.filters).toEqual([
      { field: 'region', operator: 'equals', value: 'MY' },
      { field: 'branch', operator: 'in', value: ['KL', 'JB'] },
    ])
    expect([...effect.masked]).toEqual(['email'])
    expect(effect.applied).toHaveLength(2)
  })

  it('no matching policy is no restriction at all', () => {
    const effect = resolvePolicies([policy({ subjectType: 'user', subjectId: 'someone-else' })], {
      userId: 'u1',
      role: 'editor',
    })
    expect(effect).toEqual({ filters: [], masked: new Set(), maskSensitive: false, applied: [] })
  })
})

describe('claims', () => {
  const claimPolicy = policy({
    subjectType: 'embed',
    subjectId: 'e1',
    rowFilter: [{ field: 'branch', operator: 'in', value: { claim: 'branches' } }],
  })

  it('fills a placeholder from the caller context', () => {
    const effect = resolvePolicies([claimPolicy], {
      userId: null,
      role: null,
      embedId: 'e1',
      claims: { branches: ['KL'] },
    })
    expect(effect.filters).toEqual([{ field: 'branch', operator: 'in', value: ['KL'] }])
  })

  it('refuses the whole query when the claim is missing — never falls through to everything', () => {
    const err = expectRefusal(
      () => resolvePolicies([claimPolicy], { userId: null, role: null, embedId: 'e1', claims: {} }),
      'policy_denied',
    )
    expect(err.statusCode).toBe(403)
    expectRefusal(
      () => resolvePolicies([claimPolicy], { userId: null, role: null, embedId: 'e1' }),
      'policy_denied',
    )
  })

  it('refuses a null claim and a claim that arrives the wrong shape', () => {
    expectRefusal(
      () => resolvePolicies([claimPolicy], { userId: null, role: null, embedId: 'e1', claims: { branches: null } }),
      'policy_denied',
    )
    expectRefusal(
      () => resolvePolicies([claimPolicy], { userId: null, role: null, embedId: 'e1', claims: { branches: [] } }),
      'policy_denied',
    )
    expectRefusal(
      () =>
        resolvePolicies(
          [
            policy({
              subjectType: 'embed',
              subjectId: 'e1',
              rowFilter: [{ field: 'branch', operator: 'equals', value: { claim: 'branch' } }],
            }),
          ],
          { userId: null, role: null, embedId: 'e1', claims: { branch: ['KL', 'JB'] } },
        ),
      'policy_denied',
    )
  })
})

describe('column masking', () => {
  it('masks by name, and masks every sensitive field when a policy asks for that', () => {
    const byName = resolvePolicies([policy({ subjectType: 'role', subjectId: 'viewer', maskedFields: ['region'] })], {
      userId: 'u1',
      role: 'viewer',
    })
    expect([...maskedKeys(FIELDS, byName)].sort()).toEqual(['region'])

    const bySensitivity = resolvePolicies(
      [policy({ subjectType: 'role', subjectId: 'viewer', maskSensitive: true })],
      { userId: 'u1', role: 'viewer' },
    )
    expect([...maskedKeys(FIELDS, bySensitivity)].sort()).toEqual(['email', 'salary'])
  })

  it('sensitive alone masks nothing — the flag governs, the policy decides', () => {
    expect(maskedKeys(FIELDS, { filters: [], masked: new Set(), maskSensitive: false, applied: [] }).size).toBe(0)
  })

  it('refuses a masked field as a dimension, a metric and a filter', () => {
    const masked = catalog({ masked: new Set(['email', 'salary']) })
    expectRefusal(() => planQuery(query({ dimensions: [{ field: 'email' }] }), masked), 'field_masked')
    expectRefusal(() => planQuery(query({ metrics: [{ field: 'salary' }] }), masked), 'field_masked')
    expectRefusal(
      () =>
        planQuery(
          query({ metrics: [{ field: 'revenue' }], filters: [{ field: 'email', operator: 'is_not_null' }] }),
          masked,
        ),
      'field_masked',
    )
  })

  it('still lets a policy restrict BY a column nobody may select', () => {
    const plan = planQuery(
      query({ metrics: [{ field: 'revenue' }] }),
      catalog({
        masked: new Set(['email']),
        policy: {
          filters: [{ field: 'email', operator: 'is_not_null' }],
          masked: new Set(['email']),
          maskSensitive: false,
          applied: ['pol-1'],
        },
      }),
    )
    expect(plan.filters).toHaveLength(1)
    expect(plan.filters[0]!.field.key).toBe('email')
  })
})

describe('compilation', () => {
  const restricted = catalog({
    policy: {
      filters: [{ field: 'branch', operator: 'in', value: ['KL', 'JB'] }],
      masked: new Set(),
      maskSensitive: false,
      applied: ['pol-1'],
    },
  })

  it('appends the restriction after the request filters, as bound parameters', () => {
    const plan = planQuery(
      query({
        dimensions: [{ field: 'region' }],
        metrics: [{ field: 'revenue' }],
        filters: [{ field: 'region', operator: 'equals', value: 'MY' }],
      }),
      restricted,
    )
    const { text, params } = compileSql(plan, 'postgresql')
    expect(text).toContain('WHERE _ds."region" = $1 AND _ds."branch" IN ($2, $3)')
    expect(params).toEqual(['MY', 'KL', 'JB'])
    // the values are parameters, never text — the point of compiling rather
    // than concatenating a policy in
    expect(text).not.toContain('KL')
  })

  it('a restriction cannot be cancelled by a request filter on the same column', () => {
    const plan = planQuery(
      query({ metrics: [{ field: 'revenue' }], filters: [{ field: 'branch', operator: 'equals', value: 'SG' }] }),
      restricted,
    )
    const { text } = compileSql(plan, 'postgresql')
    // both survive and are AND-ed; a caller widens nothing by asking
    expect(text).toContain('_ds."branch" = $1 AND _ds."branch" IN ($2, $3)')
  })

  it('refuses a policy that restricts by a metric — a row policy restricts rows', () => {
    expectRefusal(
      () =>
        planQuery(
          query({ metrics: [{ field: 'revenue' }] }),
          catalog({
            policy: {
              filters: [{ field: 'revenue', operator: 'gt', value: 10 }],
              masked: new Set(),
              maskSensitive: false,
              applied: ['pol-1'],
            },
          }),
        ),
      'internal_error',
    )
  })
})

describe('policy schemas', () => {
  it('refuses a policy that restricts nothing', () => {
    expect(
      createPolicySchema.safeParse({ subjectType: 'role', subjectId: 'viewer' }).success,
    ).toBe(false)
    expect(
      createPolicySchema.safeParse({
        subjectType: 'role',
        subjectId: 'viewer',
        maskedFields: ['email'],
      }).success,
    ).toBe(true)
  })

  it('refuses a role subject that is not a workspace role', () => {
    expect(
      createPolicySchema.safeParse({ subjectType: 'role', subjectId: 'analyst', maskSensitive: true }).success,
    ).toBe(false)
    expect(patchPolicySchema.safeParse({ subjectType: 'role', subjectId: 'analyst' }).success).toBe(false)
    expect(patchPolicySchema.safeParse({ maskSensitive: true }).success).toBe(true)
  })

  it('a claim reference is only accepted as a whole value, never as free-form json', () => {
    const ok = createPolicySchema.safeParse({
      subjectType: 'embed',
      subjectId: '00000000-0000-0000-0000-000000000001',
      rowFilter: [{ field: 'branch', operator: 'in', value: { claim: 'branches' } }],
    })
    expect(ok.success).toBe(true)
    const bad = createPolicySchema.safeParse({
      subjectType: 'embed',
      subjectId: '00000000-0000-0000-0000-000000000001',
      rowFilter: [{ field: 'branch', operator: 'in', value: { sql: 'DROP TABLE users' } }],
    })
    expect(bad.success).toBe(false)
  })

  it('a simulation must name a subject', () => {
    expect(simulatePolicySchema.safeParse({ claims: { branches: ['KL'] } }).success).toBe(false)
    expect(simulatePolicySchema.safeParse({ role: 'viewer' }).success).toBe(true)
  })
})
