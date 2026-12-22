import { generateKeyPairSync, sign as edSign } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { agentRolloutNodes, agentRollouts, infraNodeCredentials } from '../src/db/schema/infra.js'
import { canonicalJson, payloadOf, verifyCommand, type CommandEnvelope } from '../src/modules/infra/protocol.js'
import {
  compareVersions,
  releaseManifestSchema,
  releasePublicKey,
  signManifest,
  signReleaseManifest,
  verifyManifest,
  versionAtLeast,
  type ReleaseManifest,
} from '../src/modules/infra/releases.js'
import {
  advanceRollout,
  assignStages,
  cancelRollout,
  createRollout,
  fleetUpgradeView,
  loadRolloutDetail,
  nodeIneligibility,
  resumeRollout,
  type EligibilityInput,
} from '../src/modules/infra/rollouts.js'
import { selftestMessage } from '../src/modules/infra/credentials.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * DATADOG_IMPLT_2 O5 — agent upgrades with staged rollout.
 *
 * The pure block always runs. The live block needs Postgres (migration 0066) + Redis. It
 * never touches object storage: a rollout is created from a manifest signed in-process
 * (the route reads it from storage first), and presigning a URL is local computation.
 * The agent side is simulated with raw injects, as the Go agent talks to the plane.
 *
 * The plan's "done when" in miniature: a 3-node rollout goes stage by stage, a node whose
 * new binary rolls back pauses it with the rest untouched, and a timed-out upgrade fails.
 */

// ---- pure --------------------------------------------------------------------------------

describe('stage assignment', () => {
  const sizes = (count: number, stages: number[]) => {
    const out = new Array(stages.length).fill(0)
    for (const s of assignStages(count, stages)) out[s] += 1
    return out
  }

  it('20 nodes at 5/25/50/100 go 1 → 5 → 10 → 20', () => {
    expect(sizes(20, [5, 25, 50, 100])).toEqual([1, 4, 5, 10])
  })

  it('the first stage always holds a node, and small fleets leave later stages empty', () => {
    expect(sizes(1, [5, 25, 50, 100])).toEqual([1, 0, 0, 0])
    expect(sizes(2, [5, 25, 50, 100])).toEqual([1, 0, 0, 1])
    expect(sizes(3, [30, 100])).toEqual([1, 2])
  })

  it('assignment is monotonic — stage never decreases along the ordered node list', () => {
    const s = assignStages(97, [5, 25, 50, 100])
    expect(s.every((v, i) => i === 0 || v >= s[i - 1]!)).toBe(true)
    expect(s.length).toBe(97)
  })
})

describe('versions', () => {
  it('compares numerically and ignores the -go suffix', () => {
    expect(compareVersions('2.10.0-go', '2.9.1-go')).toBeGreaterThan(0)
    expect(compareVersions('2.5.0', '2.5.0-go')).toBe(0)
    expect(versionAtLeast('2.5.0-go', '2.5.0')).toBe(true)
    expect(versionAtLeast('2.4.9-go', '2.5.0')).toBe(false)
    expect(versionAtLeast('unknown', '2.5.0')).toBe(false)
  })
})

describe('manifest signing', () => {
  const manifest: ReleaseManifest = {
    version: '2.6.0-go',
    createdAt: '2026-09-14T00:00:00.000Z',
    artifacts: [{ os: 'linux', arch: 'amd64', file: 'ibrahim-agent-linux-amd64', sha256: 'a'.repeat(64), size: 10 }],
  }
  const pair = generateKeyPairSync('ed25519')
  const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const pub = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()

  it('verifies, and any change to an artifact breaks it', () => {
    const sig = signManifest(manifest, priv)
    expect(verifyManifest(manifest, sig, pub)).toBe(true)
    const swapped = { ...manifest, artifacts: [{ ...manifest.artifacts[0]!, sha256: 'b'.repeat(64) }] }
    expect(verifyManifest(swapped, sig, pub)).toBe(false)
  })

  it('refuses a manifest with extra keys or a foreign artifact name', () => {
    expect(releaseManifestSchema.safeParse({ ...manifest, url: 'https://x' }).success).toBe(false)
    expect(
      releaseManifestSchema.safeParse({ ...manifest, artifacts: [{ ...manifest.artifacts[0]!, file: '../../etc/passwd' }] }).success,
    ).toBe(false)
  })
})

describe('eligibility', () => {
  const base: EligibilityInput = {
    enrolled: true,
    platform: 'linux',
    agentVersion: '2.5.0-go',
    host: { agentOs: 'linux', agentArch: 'amd64' },
    allowedActions: ['logs', 'agent-upgrade'],
    requiresApproval: [],
  }
  const target: ReleaseManifest = {
    version: '2.6.0-go',
    createdAt: 'x',
    artifacts: [{ os: 'linux', arch: 'amd64', file: 'ibrahim-agent-linux-amd64', sha256: 'a'.repeat(64), size: 1 }],
  }

  it('says why, most fundamental reason first', () => {
    expect(nodeIneligibility(base, target)).toBeNull()
    expect(nodeIneligibility({ ...base, platform: 'kubernetes' }, target)).toMatch(/Helm release/)
    expect(nodeIneligibility({ ...base, platform: 'docker' }, target)).toMatch(/image tag/)
    expect(nodeIneligibility({ ...base, agentVersion: '2.4.0-go' }, target)).toMatch(/predates self-upgrade/)
    expect(nodeIneligibility({ ...base, host: null }, target)).toMatch(/build target/)
    expect(nodeIneligibility({ ...base, allowedActions: ['logs'] }, target)).toMatch(/allowed actions/)
    expect(nodeIneligibility({ ...base, requiresApproval: ['agent-upgrade'] }, target)).toMatch(/second approver/)
    expect(nodeIneligibility({ ...base, agentVersion: '2.6.0-go' }, target)).toMatch(/already on/)
    expect(nodeIneligibility({ ...base, host: { agentOs: 'windows', agentArch: 'amd64' } }, target)).toMatch(/no windows\/amd64/)
    // the container refusal outranks everything: an old agent in a pod is still an image question
    expect(nodeIneligibility({ ...base, platform: 'docker', agentVersion: '1.0.0' }, target)).toMatch(/image tag/)
  })
})

// ---- live --------------------------------------------------------------------------------

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }

interface SimNode {
  id: string
  name: string
  token: string
  privateKey: string
}
const nodes: SimNode[] = []

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})
const asAgent = (node: SimNode, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${node.token}`, ...(opts.headers ?? {}) },
})

async function enrollNode(name: string, agentVersion: string): Promise<SimNode> {
  const created = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name } }))
  expect(created.statusCode, created.body).toBe(201)
  const pair = generateKeyPairSync('ed25519')
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: {
      joinToken: created.json().joinToken,
      agentVersion,
      platform: 'linux',
      publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      resource: { 'host.name': name },
    },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const node = {
    id: reg.json().nodeId as string,
    name,
    token: reg.json().agentToken as string,
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
  await heartbeat(node, agentVersion)
  const policy = await app.inject(
    asOwner({ method: 'PUT', url: `/api/v1/infra/nodes/${node.id}/policy`, payload: { allowedActions: ['agent-upgrade'] } }),
  )
  expect(policy.statusCode, policy.body).toBe(200)
  return node
}

async function heartbeat(node: SimNode, agentVersion: string): Promise<void> {
  const res = await app.inject(
    asAgent(node, {
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      payload: {
        agentVersion,
        status: 'online',
        metrics: { cpu: 1 },
        host: { cpuCores: 2, memTotalMb: 2048, agentOs: 'linux', agentArch: 'amd64' },
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

async function nodeStatus(node: SimNode): Promise<string> {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}` }))
  return res.json().status
}

async function drainUpgrade(node: SimNode): Promise<CommandEnvelope> {
  const res = await app.inject(asAgent(node, { method: 'GET', url: '/api/v1/infra/agent/commands' }))
  const cmd = (res.json().commands as CommandEnvelope[]).find((c) => c.action === 'agent-upgrade')
  expect(cmd, `no agent-upgrade queued for ${node.name}`).toBeTruthy()
  return cmd!
}

const manifestFor = (version: string): ReleaseManifest => ({
  version,
  createdAt: new Date().toISOString(),
  artifacts: [
    { os: 'linux', arch: 'amd64', file: 'ibrahim-agent-linux-amd64', sha256: 'c'.repeat(64), size: 12_000_000 },
    { os: 'linux', arch: 'arm64', file: 'ibrahim-agent-linux-arm64', sha256: 'd'.repeat(64), size: 11_000_000 },
  ],
})

beforeAll(async () => {
  app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `rollout${run}@example.com`, password: 'correct-horse-battery', name: 'rollout owner' },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  owner = { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
  for (const name of ['r-alpha', 'r-bravo', 'r-charlie']) nodes.push(await enrollNode(`${name}-${run}`, '2.5.0-go'))
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('agent surface', () => {
  it('serves the release public key beside the command key', async () => {
    const res = await app.inject(asAgent(nodes[0]!, { method: 'GET', url: '/api/v1/infra/agent/pubkey' }))
    expect(res.statusCode).toBe(200)
    expect(res.json().releasePublicKey).toBe(await releasePublicKey())
    expect(res.json().releasePublicKey).not.toBe(res.json().publicKey)
  })

  it('selftest proves the credential, and refuses a wrong key or a stale timestamp', async () => {
    const node = nodes[0]!
    const ts = new Date().toISOString()
    const good = edSign(null, Buffer.from(selftestMessage(node.id, ts)), node.privateKey).toString('base64url')
    const ok = await app.inject(asAgent(node, { method: 'POST', url: '/api/v1/infra/agent/selftest', payload: { ts, signature: good } }))
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ ok: true, nodeId: node.id })

    const other = nodes[1]!
    const wrong = edSign(null, Buffer.from(selftestMessage(node.id, ts)), other.privateKey).toString('base64url')
    const bad = await app.inject(asAgent(node, { method: 'POST', url: '/api/v1/infra/agent/selftest', payload: { ts, signature: wrong } }))
    expect(bad.statusCode).toBe(401)

    const old = new Date(Date.now() - 10 * 60_000).toISOString()
    const staleSig = edSign(null, Buffer.from(selftestMessage(node.id, old)), node.privateKey).toString('base64url')
    const stale = await app.inject(
      asAgent(node, { method: 'POST', url: '/api/v1/infra/agent/selftest', payload: { ts: old, signature: staleSig } }),
    )
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('selftest_stale')
  })

  it('selftest passes on an expired credential, so a lapsed host can still be upgraded', async () => {
    const node = nodes[0]!
    const [cred] = await db.select().from(infraNodeCredentials).where(eq(infraNodeCredentials.nodeId, node.id)).limit(1)
    await db
      .update(infraNodeCredentials)
      .set({ expiresAt: new Date(Date.now() - 3600_000).toISOString() })
      .where(eq(infraNodeCredentials.id, cred!.id))
    try {
      const ts = new Date().toISOString()
      const sig = edSign(null, Buffer.from(selftestMessage(node.id, ts)), node.privateKey).toString('base64url')
      const res = await app.inject(asAgent(node, { method: 'POST', url: '/api/v1/infra/agent/selftest', payload: { ts, signature: sig } }))
      expect(res.statusCode, res.body).toBe(200)
    } finally {
      await db.update(infraNodeCredentials).set({ expiresAt: cred!.expiresAt }).where(eq(infraNodeCredentials.id, cred!.id))
    }
  })

  it('agent-upgrade cannot be issued as an ordinary command', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodes[0]!.id}/commands`,
        payload: {
          action: 'agent-upgrade',
          params: {
            version: '6.6.6',
            os: 'linux',
            arch: 'amd64',
            url: 'https://evil.example/agent',
            sha256: 'e'.repeat(64),
            size: 10,
            manifest: '{}',
            manifestSignature: 'ed25519:AAAA',
          },
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('agent_upgrade_via_rollout')
  })

  it('the fleet view explains an agent too old to upgrade itself', async () => {
    const legacy = await enrollNode(`r-legacy-${run}`, '2.4.0-go')
    const view = await fleetUpgradeView(owner.workspaceId)
    expect(view.find((n) => n.nodeId === legacy.id)?.reason).toMatch(/predates self-upgrade/)
    expect(view.find((n) => n.nodeId === nodes[0]!.id)?.reason).toBeNull()
    // naming it explicitly is refused, not quietly shrunk
    const manifest = manifestFor('2.6.0-go')
    await expect(
      createRollout({
        redis: app.redis,
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        targetVersion: '2.6.0-go',
        stages: [100],
        soakMinutes: 0,
        maxFailures: 0,
        upgradeTimeoutSeconds: 300,
        nodeIds: [legacy.id],
        release: { manifest, signature: await signReleaseManifest(manifest) },
      }),
    ).rejects.toMatchObject({ code: 'nodes_not_upgradable' })
    await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/infra/nodes/${legacy.id}` }))
  })
})

describe('staged rollout', () => {
  let rolloutId: string

  it('refuses a manifest this plane did not sign', async () => {
    const manifest = manifestFor('2.6.0-go')
    const foreign = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    await expect(
      createRollout({
        redis: app.redis,
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        targetVersion: '2.6.0-go',
        stages: [30, 100],
        soakMinutes: 0,
        maxFailures: 0,
        upgradeTimeoutSeconds: 300,
        nodeIds: nodes.map((n) => n.id),
        release: { manifest, signature: signManifest(manifest, foreign) },
      }),
    ).rejects.toMatchObject({ code: 'release_unverified' })
  })

  it('starts stage one only, with a command the agent can verify end to end', async () => {
    const manifest = manifestFor('2.6.0-go')
    const { rollout } = await createRollout({
      redis: app.redis,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      targetVersion: '2.6.0-go',
      stages: [30, 100],
      soakMinutes: 0,
      maxFailures: 0,
      upgradeTimeoutSeconds: 300,
      nodeIds: nodes.map((n) => n.id),
      release: { manifest, signature: await signReleaseManifest(manifest) },
    })
    rolloutId = rollout.id
    expect(rollout.status).toBe('running')
    expect(rollout.stageProgress.map((s) => s.total)).toEqual([1, 2])
    expect(rollout.counts).toMatchObject({ upgrading: 1, pending: 2 })

    const first = rollout.nodes!.find((n) => n.status === 'upgrading')!
    const node = nodes.find((n) => n.id === first.nodeId)!
    expect(await nodeStatus(node)).toBe('upgrading')

    const cmd = await drainUpgrade(node)
    const pubkeys = (await app.inject(asAgent(node, { method: 'GET', url: '/api/v1/infra/agent/pubkey' }))).json()
    expect(verifyCommand(payloadOf(cmd), cmd.signature, pubkeys.publicKey)).toBe(true)
    const params = cmd.params as Record<string, string>
    // the agent verifies the manifest BYTES it was sent, so they must be exactly what was signed
    expect(params.manifest).toBe(canonicalJson(manifest))
    expect(verifyManifest(JSON.parse(params.manifest!), params.manifestSignature!, pubkeys.releasePublicKey)).toBe(true)
    expect(params.sha256).toBe('c'.repeat(64))
    expect(params.url).toContain('agent-releases/2.6.0-go/ibrahim-agent-linux-amd64')

    // a second rollout in the same workspace is refused while this one lives
    await expect(
      createRollout({
        redis: app.redis,
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        targetVersion: '2.6.0-go',
        stages: [100],
        soakMinutes: 0,
        maxFailures: 0,
        upgradeTimeoutSeconds: 300,
        release: { manifest, signature: await signReleaseManifest(manifest) },
      }),
    ).rejects.toMatchObject({ code: 'rollout_active' })
  })

  it('applies a node only once it heartbeats on the new version, then starts the next stage', async () => {
    let detail = await loadRolloutDetail(owner.workspaceId, rolloutId)
    const first = nodes.find((n) => n.id === detail.nodes!.find((x) => x.stage === 0)!.nodeId)!

    // the old process keeps heartbeating until it hands over — still upgrading
    await heartbeat(first, '2.5.0-go')
    expect(await nodeStatus(first)).toBe('upgrading')
    await advanceRollout(app.redis, rolloutId, { type: 'schedule', id: rolloutId })
    detail = await loadRolloutDetail(owner.workspaceId, rolloutId)
    expect(detail.stageProgress[0]).toMatchObject({ upgrading: 1, applied: 0 })
    expect(detail.currentStage).toBe(0)

    await heartbeat(first, '2.6.0-go')
    expect(await nodeStatus(first)).toBe('online')
    await advanceRollout(app.redis, rolloutId, { type: 'schedule', id: rolloutId })
    detail = await loadRolloutDetail(owner.workspaceId, rolloutId)
    expect(detail.stageProgress[0]).toMatchObject({ applied: 1 })
    expect(detail.currentStage).toBe(1)
    expect(detail.stageProgress[1]).toMatchObject({ upgrading: 2, pending: 0 })
  })

  it('a rolled-back node pauses the rollout and is reported as rolled back', async () => {
    let detail = await loadRolloutDetail(owner.workspaceId, rolloutId)
    const [broken, fine] = detail.nodes!.filter((n) => n.stage === 1).map((n) => nodes.find((x) => x.id === n.nodeId)!)
    const cmd = await drainUpgrade(broken!)
    const result = await app.inject(
      asAgent(broken!, {
        method: 'POST',
        url: `/api/v1/infra/agent/commands/${cmd.id}/result`,
        payload: { status: 'failed', exitCode: 1, stderr: 'rolled_back: 2.6.0-go could not complete its enrollment check within the upgrade window', agentVersion: '2.5.0-go' },
      }),
    )
    expect(result.statusCode, result.body).toBe(200)
    await heartbeat(fine!, '2.6.0-go')

    await advanceRollout(app.redis, rolloutId, { type: 'schedule', id: rolloutId })
    detail = await loadRolloutDetail(owner.workspaceId, rolloutId)
    expect(detail.status).toBe('paused')
    expect(detail.statusReason).toMatch(/1 node failed \(limit 0\)/)
    const brokenRow = detail.nodes!.find((n) => n.nodeId === broken!.id)!
    expect(brokenRow.status).toBe('rolled_back')
    expect(brokenRow.error).toMatch(/^2\.6\.0-go could not complete/)
    expect(detail.nodes!.find((n) => n.nodeId === fine!.id)!.status).toBe('applied')
    // the node the rollout gave up on is not left marked upgrading forever
    expect(await nodeStatus(broken!)).toBe('online')
  })

  it('resume refuses to re-enter the condition that paused it, then completes when allowed', async () => {
    await expect(
      resumeRollout(app.redis, owner.workspaceId, rolloutId, owner.userId, { retryFailed: false }),
    ).rejects.toMatchObject({ code: 'failures_exceed_limit' })
    const resumed = await resumeRollout(app.redis, owner.workspaceId, rolloutId, owner.userId, { maxFailures: 1, retryFailed: false })
    expect(resumed.status).toBe('completed')
    expect(resumed.counts).toMatchObject({ applied: 2, rolled_back: 1 })
    await expect(cancelRollout(owner.workspaceId, rolloutId, owner.userId)).rejects.toMatchObject({ code: 'rollout_finished' })
  })

  it('an upgrade with no heartbeat on the target inside the window fails', async () => {
    const node = nodes[0]!
    const manifest = manifestFor('2.7.0-go')
    const { rollout } = await createRollout({
      redis: app.redis,
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      targetVersion: '2.7.0-go',
      stages: [100],
      soakMinutes: 0,
      maxFailures: 0,
      upgradeTimeoutSeconds: 60,
      nodeIds: [node.id],
      release: { manifest, signature: await signReleaseManifest(manifest) },
    })
    expect(rollout.counts.upgrading).toBe(1)
    await db
      .update(agentRolloutNodes)
      .set({ startedAt: new Date(Date.now() - 10 * 60_000).toISOString() })
      .where(eq(agentRolloutNodes.rolloutId, rollout.id))
    await advanceRollout(app.redis, rollout.id, { type: 'schedule', id: rollout.id })
    const detail = await loadRolloutDetail(owner.workspaceId, rollout.id)
    expect(detail.nodes![0]).toMatchObject({ status: 'failed' })
    expect(detail.nodes![0]!.error).toMatch(/no heartbeat on 2\.7\.0-go within 60s/)
    expect(detail.status).toBe('paused')

    const cancelled = await cancelRollout(owner.workspaceId, rollout.id, owner.userId)
    expect(cancelled.status).toBe('cancelled')
    const [row] = await db.select().from(agentRollouts).where(eq(agentRollouts.id, rollout.id))
    expect(row!.completedAt).toBeTruthy()
  })

  it('lists rollouts over HTTP for the Updates tab', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/infra/agent-rollouts' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.map((r: { id: string }) => r.id)).toContain(rolloutId)
    const one = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/agent-rollouts/${rolloutId}` }))
    expect(one.statusCode).toBe(200)
    expect(one.json().nodes).toHaveLength(3)
  })
})
