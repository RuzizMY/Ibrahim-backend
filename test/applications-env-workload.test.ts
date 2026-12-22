import { describe, expect, it } from 'vitest'
import { deployConfigFor } from '../src/modules/applications/provision.js'
import {
  HOST_PORT_STEP,
  hostShareIndex,
  scopeDeployConfig,
  suggestedNamespace,
  workloadNameFor,
  type ScopeInput,
} from '../src/modules/applications/env-workload.js'
import type { ApplicationRow } from '../src/modules/applications/service.js'
import { identityUnderSelector, newDeploymentBody } from '../src/modules/deployments/drivers.js'

/**
 * One application, several environments, one deploy service row. Before this,
 * every environment deployed onto the same workload (`<slug>` container /
 * Deployment), so whichever environment shipped last replaced the other. Each
 * environment now deploys a deterministic projection of the stored config.
 */

const app = (config: Record<string, unknown> = {}): ApplicationRow =>
  ({ slug: 'shop', workspaceId: 'ws', name: 'Shop', config, detected: {} }) as unknown as ApplicationRow

const input = (over: Partial<ScopeInput>): ScopeInput => ({
  app: app({ port: 3000 }),
  slot: 'staging',
  targetType: 'ssh',
  targetConfig: {},
  deployConfig: {},
  healthCheck: { type: 'tcp', port: 3000 },
  shareIndex: 0,
  ...over,
})

describe('workloadNameFor', () => {
  it('keeps production on the bare slug, so live workloads do not move', () => {
    expect(workloadNameFor('shop', 'production')).toBe('shop')
  })
  it('suffixes every other slot', () => {
    expect(workloadNameFor('shop', 'staging')).toBe('shop-staging')
    expect(workloadNameFor('shop', 'dev')).toBe('shop-dev')
  })
  it('stays short enough for the k8s suffixes', () => {
    expect(workloadNameFor('a'.repeat(80), 'staging').length).toBeLessThanOrEqual(52)
  })
})

describe('hostShareIndex', () => {
  const envs = [
    { slot: 'staging', order: 1, targetId: null },
    { slot: 'production', order: 0, targetId: null },
    { slot: 'dev', order: 2, targetId: 't2' },
  ]
  it('production owns the port on its host', () => {
    expect(hostShareIndex(envs, 't1', 'production')).toBe(0)
  })
  it('an environment on the same host as production is shifted', () => {
    expect(hostShareIndex(envs, 't1', 'staging')).toBe(1)
  })
  it('an environment on its own host is not', () => {
    expect(hostShareIndex(envs, 't1', 'dev')).toBe(0)
  })
  it('production ranks first even when listed after', () => {
    expect(hostShareIndex([{ slot: 'staging', order: 0, targetId: 't1' }, { slot: 'production', order: 5, targetId: 't1' }], 't1', 'staging')).toBe(1)
  })
})

describe('scopeDeployConfig — kubernetes', () => {
  const cfg = deployConfigFor('kubernetes', app({ port: 3000 }), 'reg/shop', { port: 3000 }, 'apps')
  it('gives staging its own Deployment', () => {
    const out = scopeDeployConfig(input({ targetType: 'kubernetes', deployConfig: cfg }))
    expect(out.deployConfig.deployment).toBe('shop-staging')
    expect(out.deployConfig.namespace).toBe('apps')
    expect(out.notes).toEqual([])
  })
  it('leaves production untouched', () => {
    const out = scopeDeployConfig(input({ targetType: 'kubernetes', deployConfig: cfg, slot: 'production' }))
    expect(out.deployConfig).toBe(cfg)
  })
  it('does not rename a Deployment somebody named by hand, and says so', () => {
    const out = scopeDeployConfig(input({ targetType: 'kubernetes', deployConfig: { ...cfg, deployment: 'legacy' } }))
    expect(out.deployConfig.deployment).toBe('legacy')
    expect(out.notes[0]).toMatch(/by hand/)
  })
})

describe('scopeDeployConfig — an environment with its own namespace', () => {
  const cfg = deployConfigFor('kubernetes', app({ port: 3000 }), 'reg/shop', { port: 3000 }, 'apps')
  it('deploys into that namespace under the bare slug, so short names match production', () => {
    const out = scopeDeployConfig(input({ targetType: 'kubernetes', deployConfig: cfg, namespace: 'staging' }))
    expect(out.deployConfig.namespace).toBe('staging')
    expect(out.deployConfig.deployment).toBe('shop')
    expect(out.name).toBe('shop')
    expect(out.ownNamespace).toBe('staging')
  })
  it('the service namespace again is the shipped case: suffixed name, nothing to create', () => {
    const out = scopeDeployConfig(input({ targetType: 'kubernetes', deployConfig: cfg, namespace: 'apps' }))
    expect(out.deployConfig.deployment).toBe('shop-staging')
    expect(out.ownNamespace).toBeUndefined()
  })
  it('is ignored off Kubernetes', () => {
    const out = scopeDeployConfig(input({ targetType: 'ssh', deployConfig: {}, namespace: 'staging' }))
    expect(out.ownNamespace).toBeUndefined()
  })
  it('keeps a hand-named Deployment as written', () => {
    const out = scopeDeployConfig(
      input({ targetType: 'kubernetes', deployConfig: { ...cfg, deployment: 'legacy' }, namespace: 'staging' }),
    )
    expect(out.deployConfig.deployment).toBe('legacy')
    expect(out.deployConfig.namespace).toBe('staging')
  })
})

describe('suggestedNamespace', () => {
  it('is the slot under a default target namespace', () => {
    expect(suggestedNamespace('default', 'staging')).toBe('staging')
    expect(suggestedNamespace(null, 'dev')).toBe('dev')
  })
  it('groups under a named target namespace', () => {
    expect(suggestedNamespace('shop', 'staging')).toBe('shop-staging')
  })
  it('production keeps the target namespace', () => {
    expect(suggestedNamespace('shop', 'production')).toBe('shop')
  })
})

describe('scopeDeployConfig — ssh container', () => {
  const stored = deployConfigFor('ssh', app({ port: 3000 }), 'reg/shop', { port: 3000 }, '')
  it('generates a container of its own for staging', () => {
    const out = scopeDeployConfig(input({ deployConfig: stored }))
    const script = String(out.deployConfig.deployScript)
    expect(script).toContain('--name shop-staging')
    expect(script).not.toMatch(/--name shop /)
    expect(script).toContain('-p 3000:3000')
    expect(out.approvalScript).toBe(stored.deployScript)
  })
  it('publishes on another host port when production shares the host', () => {
    const out = scopeDeployConfig(input({ deployConfig: stored, shareIndex: 1 }))
    expect(String(out.deployConfig.deployScript)).toContain(`-p ${3000 + HOST_PORT_STEP}:3000`)
    expect(out.healthCheck).toEqual({ type: 'tcp', port: 3000 + HOST_PORT_STEP })
    expect(out.deployConfig.hostPort).toBe(3000 + HOST_PORT_STEP)
  })
  it('leaves a hand-written script alone, with a note', () => {
    const out = scopeDeployConfig(input({ deployConfig: { ...stored, deployScript: 'docker compose up -d' } }))
    expect(out.deployConfig.deployScript).toBe('docker compose up -d')
    expect(out.approvalScript).toBeNull()
    expect(out.notes[0]).toMatch(/not the generated one/)
  })
})

describe('scopeDeployConfig — ssh script runtime', () => {
  const appCfg = { runtime: 'script', scriptRecipe: 'pm2', port: 3000, startCommand: 'npm start' }
  const stored = deployConfigFor('ssh', app(appCfg), 'local/shop', appCfg as never, '')
  it('gives staging its own pm2 process, folder and port', () => {
    const out = scopeDeployConfig(input({ app: app(appCfg), deployConfig: stored, shareIndex: 1 }))
    const script = String(out.deployConfig.deployScript)
    expect(script).toContain("'shop-staging'")
    expect(script).toContain('/opt/ibrahim/shop-staging')
    expect(script).toContain(`PORT="${3000 + HOST_PORT_STEP}"`)
  })
})

describe('scopeDeployConfig — hosted providers', () => {
  it('leaves Vercel alone: it already separates preview from production', () => {
    const cfg = { project: 'shop' }
    expect(scopeDeployConfig(input({ targetType: 'vercel', deployConfig: cfg })).deployConfig).toBe(cfg)
  })
})

describe('pod template labels under a per-environment selector', () => {
  // the 422 "selector does not match template labels": the identity's
  // app.kubernetes.io/name is the app (`shop`), the selector is `shop-staging`
  const identity = {
    labels: {
      'app.kubernetes.io/name': 'shop',
      'ibrahim.io/app-id': '01a0fcf5-99c5-7599-87f1-6ee282b02a24',
      'ibrahim.io/environment': 'staging',
    },
    env: {},
  }

  it('a new staging Deployment keeps its selector in the template', () => {
    const body = newDeploymentBody('shop-staging', 'apps', 'shop', 'reg/shop:v1', { identity })
    const selector = body.spec!.selector.matchLabels!
    const labels = body.spec!.template.metadata!.labels!
    for (const [key, value] of Object.entries(selector)) expect(labels[key]).toBe(value)
    expect(labels['ibrahim.io/environment']).toBe('staging')
    expect(labels['ibrahim.io/service']).toBe('shop')
  })

  it('a patch never rewrites a selector label', () => {
    const selector = { 'app.kubernetes.io/name': 'shop-staging', 'app.kubernetes.io/managed-by': 'ibrahim' }
    const scoped = identityUnderSelector(identity, selector)!
    expect(scoped.labels['app.kubernetes.io/name']).toBe('shop-staging')
    expect(scoped.labels['ibrahim.io/app-id']).toBe(identity.labels['ibrahim.io/app-id'])
  })

  it('production is unchanged: the names already agree', () => {
    const selector = { 'app.kubernetes.io/name': 'shop', 'app.kubernetes.io/managed-by': 'ibrahim' }
    const scoped = identityUnderSelector(identity, selector)!
    expect(scoped.labels['ibrahim.io/service']).toBeUndefined()
    expect(scoped.labels['app.kubernetes.io/name']).toBe('shop')
  })
})

describe('domainsOnWorkload — one Ingress per environment', () => {
  const d = (id: string, environmentId: string | null) => ({ id, environmentId, domain: `${id}.example.com` }) as never
  const keys = new Map([
    ['env-prod', 't1\u0000apps\u0000shop'],
    ['env-staging', 't1\u0000apps\u0000shop-staging'],
  ])
  const all = [d('rapid', 'env-prod'), d('rapidstaging', 'env-staging'), d('legacy', null)]

  it('production Ingress carries only production hosts (and unbound legacy ones)', async () => {
    const { domainsOnWorkload } = await import('../src/modules/applications/domains.js')
    const ids = domainsOnWorkload(all, keys, 'env-prod', 't1\u0000apps\u0000shop').map((x) => x.id)
    expect(ids).toEqual(['rapid', 'legacy'])
  })
  it('staging Ingress carries only the staging host', async () => {
    const { domainsOnWorkload } = await import('../src/modules/applications/domains.js')
    const ids = domainsOnWorkload(all, keys, 'env-prod', 't1\u0000apps\u0000shop-staging').map((x) => x.id)
    expect(ids).toEqual(['rapidstaging'])
  })
})
