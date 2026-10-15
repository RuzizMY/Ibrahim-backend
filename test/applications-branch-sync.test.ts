import { describe, expect, it } from 'vitest'
import { mergeBranchRules, mergePushBranches, rulesForEnvironments } from '../src/modules/applications/branch-sync.js'

// An application's environments say which branch deploys where; the pipeline
// reads projects.branchRules and the push trigger. These keep the two in step.

const env = (slot: string, branchPattern: string, order: number, autoDeploy = true) => ({
  slot,
  branchPattern,
  autoDeploy,
  order,
})

describe('rulesForEnvironments', () => {
  it('one rule per environment, in order, exact branches before globs', () => {
    const rules = rulesForEnvironments([env('production', 'main', 2), env('dev', 'feature/*', 0, false), env('staging', 'staging', 1)])
    expect(rules).toEqual([
      { pattern: 'staging', environment: 'staging', autoDeploy: true },
      { pattern: 'main', environment: 'production', autoDeploy: true },
      { pattern: 'feature/*', environment: 'dev', autoDeploy: false },
    ])
  })

  it('a pattern two environments share goes to the first, and a blank one is skipped', () => {
    const rules = rulesForEnvironments([env('staging', 'main', 1), env('production', 'main', 2), env('dev', ' ', 0)])
    expect(rules).toEqual([{ pattern: 'main', environment: 'staging', autoDeploy: true }])
  })
})

describe('mergeBranchRules', () => {
  it('replaces the environments’ rules and keeps somebody else’s', () => {
    const current = [
      { pattern: 'main', environment: 'production', autoDeploy: true },
      { pattern: 'preview/*', environment: 'preview', autoDeploy: true },
      { pattern: 'old-staging', environment: 'staging', autoDeploy: true },
    ]
    const desired = rulesForEnvironments([env('staging', 'staging', 1), env('production', 'main', 2), env('dev', 'dev/*', 0)])
    expect(mergeBranchRules(current, desired, new Set(['production', 'staging', 'dev']))).toEqual([
      { pattern: 'staging', environment: 'staging', autoDeploy: true },
      { pattern: 'main', environment: 'production', autoDeploy: true },
      { pattern: 'preview/*', environment: 'preview', autoDeploy: true },
      { pattern: 'dev/*', environment: 'dev', autoDeploy: true },
    ])
  })

  it('drops the rule of an environment that is gone', () => {
    const current = [
      { pattern: 'main', environment: 'production', autoDeploy: true },
      { pattern: 'staging', environment: 'staging', autoDeploy: true },
    ]
    const desired = rulesForEnvironments([env('production', 'main', 2)])
    expect(mergeBranchRules(current, desired, new Set(['production', 'staging']))).toEqual([
      { pattern: 'main', environment: 'production', autoDeploy: true },
    ])
  })
})

describe('mergePushBranches', () => {
  it('adds every environment branch and keeps what else was listed', () => {
    expect(mergePushBranches(['main', 'hotfix/*'], ['staging', 'main'], new Set())).toEqual(['main', 'hotfix/*', 'staging'])
  })

  it('removes a branch an environment stopped using, unless another still uses it', () => {
    expect(mergePushBranches(['main', 'staging'], ['main', 'qa'], new Set(['staging']))).toEqual(['main', 'qa'])
    expect(mergePushBranches(['main'], ['main'], new Set(['main']))).toEqual(['main'])
  })

  it('leaves `*` alone', () => {
    expect(mergePushBranches(['*'], ['staging'], new Set())).toEqual(['*'])
  })
})
