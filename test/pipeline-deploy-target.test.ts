import { describe, expect, it } from 'vitest'
import { deployTargetFor, resolveDeployEnvironment } from '../src/modules/pipelines/runner.js'
import type { PipelineDef, PipelineStep } from '../src/modules/pipelines/schemas.js'

// A manual deploy names an environment; the generated pipeline's deploy step
// names the one it was provisioned for. The run's target decides.

const deploy = (environment?: string): PipelineStep =>
  ({ uses: 'deploy', with: environment ? { environment } : {} }) as unknown as PipelineStep

const defWith = (...steps: PipelineStep[]): PipelineDef =>
  ({ triggers: {}, jobs: steps.map((s, i) => ({ id: `j${i}`, needs: [], steps: [s] })) }) as unknown as PipelineDef

describe('manual deploy target', () => {
  it('no target: the step decides, exactly as before', () => {
    const step = deploy('production')
    expect(deployTargetFor(defWith(step), null, [], 'main')).toBeNull()
    expect(resolveDeployEnvironment(step, [], 'main', null)).toBe('production')
  })

  it('single deploy step: redirected to the chosen environment', () => {
    const step = deploy('production')
    const target = deployTargetFor(defWith(step), 'staging', [], 'feature-x')
    expect(target).toMatchObject({ environment: 'staging', ownStep: false })
    expect(resolveDeployEnvironment(step, [], 'feature-x', target)).toBe('staging')
  })

  it('deploys the target once, never twice', () => {
    const a = deploy('production')
    const b = deploy('production')
    const target = deployTargetFor(defWith(a, b), 'staging', [], 'main')
    expect(resolveDeployEnvironment(a, [], 'main', target)).toBe('staging')
    expect(resolveDeployEnvironment(b, [], 'main', target)).toBeNull()
  })

  it('a step already aimed at the target runs, and production is skipped', () => {
    const staging = deploy('staging')
    const production = deploy('production')
    const target = deployTargetFor(defWith(staging, production), 'staging', [], 'main')
    expect(target?.ownStep).toBe(true)
    expect(resolveDeployEnvironment(staging, [], 'main', target)).toBe('staging')
    expect(resolveDeployEnvironment(production, [], 'main', target)).toBeNull()
  })

  it('a step with no environment resolves through branch rules first', () => {
    const step = deploy()
    const rules = [{ pattern: 'develop', environment: 'dev', autoDeploy: true }]
    const target = deployTargetFor(defWith(step), 'dev', rules, 'develop')
    expect(target?.ownStep).toBe(true)
    expect(resolveDeployEnvironment(step, rules, 'develop', target)).toBe('dev')
  })
})
