import { setTimeout as sleep } from 'node:timers/promises'
import { config } from '../../config.js'
import { guardedFetch } from '../../lib/ssrf.js'
import type { DeployContext, DeployDriver, TrafficShift } from './drivers.js'
import type { DeployTargetRow, ServiceDeployRow } from './service.js'
import type { TargetSecrets } from './schemas.js'

/**
 * PLAN_11 R4 — the hosted deploy targets: Vercel and Railway.
 *
 * Both have immutable-deployment models that map cleanly onto `releases`: their
 * deployment id is what `imageRef` is to a container target, and promotion is a
 * pointer move rather than a rebuild — which is exactly the rule §22 already
 * enforces for us. So the driver interface fits without bending: `deploy()`
 * creates the immutable thing and waits for it, `promote()` moves the pointer.
 *
 * Neither can split traffic. `setTrafficWeight` is implemented anyway, and
 * reports `routing: 'none'`, because R3's contract is that a driver says what it
 * did — a silent no-op would put the canary strip back to implying a weight
 * nothing is honouring.
 */

const deployCfg = (service: ServiceDeployRow): Record<string, unknown> =>
  (service.deployConfig as Record<string, unknown> | null) ?? {}

const targetCfg = (target: DeployTargetRow): Record<string, unknown> =>
  (target.config as Record<string, unknown> | null) ?? {}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

/**
 * Provider calls go through the shared egress guard, not bare `fetch`. The
 * bases are config constants today, but a self-hosted or proxied base is a
 * supported override, and an override is user input.
 */
async function callProvider(
  workspaceId: string,
  url: URL,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: unknown; text: string }> {
  const res = await guardedFetch(workspaceId, url, {
    ...init,
    timeoutMs: config.DEPLOY_PROVIDER_TIMEOUT_MS,
  })
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: res.status, body, text }
}

/** The provider's own error message when it gave one — ours is always worse. */
function providerError(prefix: string, status: number, body: unknown, text: string): Error {
  const record = (body ?? {}) as Record<string, any>
  const message =
    record?.error?.message ??
    record?.message ??
    (Array.isArray(record?.errors) ? record.errors[0]?.message : undefined) ??
    text.slice(0, 300) ??
    ''
  return new Error(`${prefix}: ${status} ${message || 'no detail'}`)
}

/** Neither hosted provider splits traffic; say so rather than doing nothing. */
const noTrafficSplit = (ctx: DeployContext, weightPct: number, provider: string): TrafficShift => {
  const detail = `${provider} promotes a whole deployment or none of it — the new version stays on its own URL until it is promoted`
  ctx.log('system', `canary weight ${weightPct}%: ${detail}`)
  return { weightPct, routing: 'none', honored: false, detail }
}

// ---- vercel ---------------------------------------------------------------------------

const vercelUrl = (path: string, teamId: string | null): URL => {
  const url = new URL(path, config.VERCEL_API_BASE)
  if (teamId) url.searchParams.set('teamId', teamId)
  return url
}

const vercelHeaders = (secrets: TargetSecrets): Record<string, string> => ({
  authorization: `Bearer ${secrets.token ?? ''}`,
  'content-type': 'application/json',
})

/** Terminal states of a Vercel deployment. QUEUED/BUILDING/INITIALIZING are not. */
const VERCEL_DONE = new Set(['READY', 'ERROR', 'CANCELED'])

/**
 * Our environments are dev / staging / production; Vercel's `target` is
 * `production`, `staging`, or absent for a preview. A preview URL is the right
 * default for anything that is not production — it is the deployment that gets
 * promoted later, which is the whole point of the model.
 */
export function vercelTargetFor(environment: string, override: string | null): string | null {
  if (override) return override
  return environment === 'production' ? 'production' : null
}

/**
 * docs/CI_GAPS.md B6 — remove one deployment we created (a PR preview). Only an
 * id we recorded ourselves is ever passed here; a 404 means it is already gone,
 * which is what was asked for.
 */
export async function deleteVercelDeployment(target: DeployTargetRow, secrets: TargetSecrets, deploymentId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(deploymentId)) throw new Error('vercel: not a deployment id')
  const teamId = str(targetCfg(target).teamId)
  const res = await callProvider(target.workspaceId, vercelUrl(`/v13/deployments/${deploymentId}`, teamId), {
    method: 'DELETE',
    headers: vercelHeaders(secrets),
  })
  if (res.status === 404) return
  if (res.status >= 300) throw providerError('vercel delete', res.status, res.body, res.text)
}

export const vercelDriver: DeployDriver = {
  async test(target, secrets) {
    if (!secrets.token) return { ok: false, message: 'vercel token missing from vault' }
    const teamId = str(targetCfg(target).teamId)
    try {
      const user = await callProvider(target.workspaceId, vercelUrl('/v2/user', teamId), {
        headers: vercelHeaders(secrets),
      })
      if (user.status !== 200) return { ok: false, message: providerError('vercel', user.status, user.body, user.text).message }
      const username = ((user.body ?? {}) as Record<string, any>)?.user?.username ?? 'unknown'

      // a token that authenticates but cannot see the project is a target that
      // will fail on its first deploy — better to learn that from a test button
      const project = str(targetCfg(target).project)
      if (project) {
        const res = await callProvider(target.workspaceId, vercelUrl(`/v9/projects/${encodeURIComponent(project)}`, teamId), {
          headers: vercelHeaders(secrets),
        })
        if (res.status !== 200) {
          return { ok: false, message: `authenticated as ${username}, but project "${project}" is not reachable (${res.status})` }
        }
        return { ok: true, message: `connected as ${username}, project ${project} reachable` }
      }
      return { ok: true, message: `connected as ${username} (no config.project set to verify)` }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  },

  async probeTrafficRouting() {
    return 'none'
  },

  async deploy(ctx) {
    const cfg = deployCfg(ctx.service)
    const tcfg = targetCfg(ctx.target)
    const teamId = str(cfg.teamId) ?? str(tcfg.teamId)
    const project = str(cfg.project) ?? str(tcfg.project)
    if (!project) throw new Error('vercel deployConfig requires { project }')

    const repoId = cfg.gitRepoId
    const body: Record<string, unknown> = {
      name: str(cfg.name) ?? project,
      project,
      ...(vercelTargetFor(ctx.deployment.environment, str(cfg.vercelTarget))
        ? { target: vercelTargetFor(ctx.deployment.environment, str(cfg.vercelTarget)) }
        : {}),
    }
    if (repoId !== undefined && repoId !== null) {
      // deploy the exact commit this release was built from, not "whatever HEAD
      // is now" — a redeploy of release #12 must be release #12
      body.gitSource = {
        type: str(cfg.gitType) ?? 'github',
        repoId,
        ref: ctx.deployment.commitSha || ctx.deployment.version,
      }
    } else if (str(cfg.deploymentId)) {
      body.deploymentId = str(cfg.deploymentId)
    } else {
      throw new Error('vercel deployConfig requires { gitRepoId } to build from a commit, or { deploymentId } to redeploy one')
    }

    ctx.log('system', `vercel: creating deployment for ${project} @ ${ctx.deployment.commitSha.slice(0, 7) || ctx.deployment.version}`)
    const created = await callProvider(ctx.target.workspaceId, vercelUrl('/v13/deployments', teamId), {
      method: 'POST',
      headers: vercelHeaders(ctx.secrets),
      body: JSON.stringify(body),
    })
    if (created.status >= 300) throw providerError('vercel deployment', created.status, created.body, created.text)
    const deployment = (created.body ?? {}) as Record<string, any>
    const id = str(deployment.id)
    if (!id) throw new Error('vercel deployment: the API returned no deployment id')
    if (deployment.url) ctx.log('system', `vercel: https://${deployment.url}`)
    ctx.providerUrl = str(deployment.url) ? `https://${str(deployment.url)}` : null

    await waitForVercel(ctx, id, teamId)
    // where promote() finds it. Deliberately on the CONTEXT and not a new
    // column: the only consumer is the promote step of this same deployment,
    // and a rollback re-creates from the release's commit rather than reusing an
    // id we would then have to keep true forever.
    ctx.providerRef = id
  },

  async setTrafficWeight(ctx, weightPct) {
    return noTrafficSplit(ctx, weightPct, 'Vercel')
  },

  /**
   * Promotion is an alias move — the same immutable deployment, now answering on
   * the production hostname. Nothing is rebuilt, which is §22's rule expressed
   * in someone else's API.
   */
  async promote(ctx) {
    const cfg = deployCfg(ctx.service)
    const teamId = str(cfg.teamId) ?? str(targetCfg(ctx.target).teamId)
    const alias = str(cfg.alias)
    const id = str(ctx.providerRef)
    if (!alias) {
      ctx.log('system', 'vercel promote: no deployConfig.alias configured — nothing to switch')
      return
    }
    if (!id) {
      ctx.log('system', 'vercel promote: this deployment has no provider id to alias')
      return
    }
    ctx.log('system', `vercel: aliasing ${id} → ${alias}`)
    const res = await callProvider(ctx.target.workspaceId, vercelUrl(`/v2/deployments/${id}/aliases`, teamId), {
      method: 'POST',
      headers: vercelHeaders(ctx.secrets),
      body: JSON.stringify({ alias }),
    })
    if (res.status >= 300) throw providerError('vercel alias', res.status, res.body, res.text)
  },
}

async function waitForVercel(ctx: DeployContext, id: string, teamId: string | null): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  let last = ''
  for (;;) {
    if (ctx.isCanceled?.()) throw new Error('deployment canceled')
    const res = await callProvider(ctx.target.workspaceId, vercelUrl(`/v13/deployments/${id}`, teamId), {
      headers: vercelHeaders(ctx.secrets),
    })
    if (res.status >= 300) throw providerError('vercel deployment status', res.status, res.body, res.text)
    const state = String(((res.body ?? {}) as Record<string, any>).readyState ?? 'QUEUED')
    if (state !== last) {
      ctx.log('system', `vercel: ${state.toLowerCase()}`)
      last = state
    }
    if (VERCEL_DONE.has(state)) {
      if (state === 'READY') return
      const detail = ((res.body ?? {}) as Record<string, any>)?.errorMessage
      throw new Error(`vercel deployment ${state.toLowerCase()}${detail ? `: ${detail}` : ''}`)
    }
    if (Date.now() > deadline) throw new Error(`vercel deployment ${id} did not finish within ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms`)
    await sleep(3000)
  }
}

// ---- railway --------------------------------------------------------------------------

const railwayUrl = (): URL => new URL('/graphql/v2', config.RAILWAY_API_BASE)

/** Terminal Railway deployment statuses. */
const RAILWAY_DONE = new Set(['SUCCESS', 'FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'])

async function railwayQuery(
  workspaceId: string,
  secrets: TargetSecrets,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const res = await callProvider(workspaceId, railwayUrl(), {
    method: 'POST',
    headers: { authorization: `Bearer ${secrets.token ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  if (res.status >= 300) throw providerError('railway', res.status, res.body, res.text)
  const body = (res.body ?? {}) as Record<string, any>
  // GraphQL answers 200 with an `errors` array; treating that as success is the
  // classic way to report a failed deploy as a healthy one
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    throw new Error(`railway: ${body.errors[0]?.message ?? 'request failed'}`)
  }
  return body.data ?? {}
}

export const railwayDriver: DeployDriver = {
  async test(target, secrets) {
    if (!secrets.token) return { ok: false, message: 'railway token missing from vault' }
    try {
      const data = await railwayQuery(target.workspaceId, secrets, '{ me { id email } }')
      const email = data?.me?.email ?? data?.me?.id ?? 'unknown'
      return { ok: true, message: `connected as ${email}` }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  },

  async probeTrafficRouting() {
    return 'none'
  },

  async deploy(ctx) {
    const cfg = deployCfg(ctx.service)
    const serviceId = str(cfg.serviceId)
    const environmentId = str(cfg.environmentId)
    if (!serviceId || !environmentId) {
      throw new Error('railway deployConfig requires { serviceId, environmentId }')
    }

    // an image-backed service gets the exact reference this release published;
    // a repo-backed one redeploys whatever the service is already pointed at
    const image = str(cfg.image)?.replaceAll('{version}', ctx.deployment.version) ?? null
    if (image) {
      ctx.log('system', `railway: pointing service at ${image}`)
      await railwayQuery(
        ctx.target.workspaceId,
        ctx.secrets,
        `mutation($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
           serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
         }`,
        { serviceId, environmentId, input: { source: { image } } },
      )
    }

    ctx.log('system', `railway: deploying service ${serviceId}`)
    await railwayQuery(
      ctx.target.workspaceId,
      ctx.secrets,
      `mutation($serviceId: String!, $environmentId: String!) {
         serviceInstanceDeploy(serviceId: $serviceId, environmentId: $environmentId)
       }`,
      { serviceId, environmentId },
    )

    await waitForRailway(ctx, serviceId, environmentId)
  },

  async setTrafficWeight(ctx, weightPct) {
    return noTrafficSplit(ctx, weightPct, 'Railway')
  },

  async promote(ctx) {
    // Railway has no alias/pointer to move: `serviceInstanceDeploy` above IS the
    // switch. Saying so is better than a promote() that quietly does nothing and
    // leaves a blue/green service looking like it switched.
    ctx.log('system', 'railway: the deploy is the switch — there is no separate promotion step')
  },
}

async function waitForRailway(ctx: DeployContext, serviceId: string, environmentId: string): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  let last = ''
  for (;;) {
    if (ctx.isCanceled?.()) throw new Error('deployment canceled')
    const data = await railwayQuery(
      ctx.target.workspaceId,
      ctx.secrets,
      `query($input: DeploymentListInput!) {
         deployments(first: 1, input: $input) { edges { node { id status } } }
       }`,
      { input: { serviceId, environmentId } },
    )
    const node = data?.deployments?.edges?.[0]?.node
    const status = String(node?.status ?? 'QUEUED').toUpperCase()
    if (status !== last) {
      ctx.log('system', `railway: ${status.toLowerCase()}`)
      last = status
    }
    if (RAILWAY_DONE.has(status)) {
      if (status === 'SUCCESS') {
        if (node?.id) ctx.providerRef = String(node.id)
        return
      }
      throw new Error(`railway deployment ${status.toLowerCase()}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`railway deployment did not finish within ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms`)
    }
    await sleep(3000)
  }
}
