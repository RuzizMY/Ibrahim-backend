import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { gitConnections, pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { matchesPattern, type BranchRule } from './schemas.js'
import { enqueuePipelineRun, PIPELINE_CANCEL_SUPERSEDED, pipelineCancelKey } from './scheduling.js'
import type { CommitRef, ProjectRow } from './service.js'
import { loadGithubApp, verifyGithubAppSignature } from './github-app.js'

/**
 * Git webhook ingress (§12.2, §22.8): `POST /hooks/git/:provider/:projectToken`.
 * HMAC-verified against the project's webhook token (github/bitbucket
 * `X-Hub-Signature-256`; gitlab constant-time `X-Gitlab-Token` compare).
 * push/PR/tag events match project branchRules → run enqueued; superseded PR
 * runs — and pushes to a branch that deploys nowhere — auto-cancel when the
 * project opts in.
 */

export interface ParsedGitEvent {
  trigger: 'push' | 'pr' | 'tag'
  /** branch name — or tag name for tag events */
  ref: string
  commit: CommitRef
}

const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** github + bitbucket: `sha256=<hex hmac>` over the raw body. */
function verifyHubSignature(rawBody: Buffer, secret: string, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex')
  return safeEqual(header, expected)
}

export function verifyGitWebhook(provider: string, req: FastifyRequest, rawBody: Buffer, secret: string): boolean {
  switch (provider) {
    case 'github':
      return verifyHubSignature(rawBody, secret, req.headers['x-hub-signature-256'] as string | undefined)
    case 'bitbucket':
      return verifyHubSignature(rawBody, secret, req.headers['x-hub-signature-256'] as string | undefined)
    case 'gitlab': {
      const token = req.headers['x-gitlab-token']
      return typeof token === 'string' && safeEqual(token, secret)
    }
    default:
      return false
  }
}

/**
 * docs/CI_GAPS.md B6 — a pull request that closed or merged. Not a run-worthy
 * event (nothing builds), but the one moment its preview should go away.
 */
export function parsePrClosed(
  provider: string,
  req: FastifyRequest,
  body: Record<string, any>,
): { number: number; reason: 'closed' | 'merged' } | null {
  const num = (n: unknown) => (Number.isInteger(n) && (n as number) > 0 ? (n as number) : null)
  switch (provider) {
    case 'github': {
      if (req.headers['x-github-event'] !== 'pull_request' || body.action !== 'closed') return null
      const n = num(body.pull_request?.number)
      return n ? { number: n, reason: body.pull_request?.merged ? 'merged' : 'closed' } : null
    }
    case 'gitlab': {
      const attrs = body.object_attributes
      if (req.headers['x-gitlab-event'] !== 'Merge Request Hook' || !['close', 'merge'].includes(attrs?.action ?? '')) return null
      const n = num(attrs?.iid)
      return n ? { number: n, reason: attrs.action === 'merge' ? 'merged' : 'closed' } : null
    }
    case 'bitbucket': {
      const event = req.headers['x-event-key']
      if (event !== 'pullrequest:fulfilled' && event !== 'pullrequest:rejected') return null
      const n = num(body.pullrequest?.id)
      return n ? { number: n, reason: event === 'pullrequest:fulfilled' ? 'merged' : 'closed' } : null
    }
    default:
      return null
  }
}

export type PrClosedHandler = (projectId: string, prNumber: number, reason: 'closed' | 'merged') => Promise<number>
let prClosedHandler: PrClosedHandler | null = null
/** Applications registers its preview teardown here; pipelines never imports it. */
export function registerPrClosedHandler(handler: PrClosedHandler): void {
  prClosedHandler = handler
}

/** A pull request number the provider sent, or nothing — never a guessed one. */
const prRef = (n: unknown, url: unknown): Pick<CommitRef, 'pr'> =>
  Number.isInteger(n) && (n as number) > 0 ? { pr: { number: n as number, url: typeof url === 'string' && url ? url : null } } : {}

/** A push's starting sha — absent for a branch that did not exist before (all zeros). */
const pushBase = (sha: unknown): Pick<CommitRef, 'compareBase'> =>
  typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha) && !/^0+$/.test(sha) ? { compareBase: sha } : {}

/** The branch a pull request merges into. */
const prBase = (branch: unknown): Pick<CommitRef, 'compareBase'> =>
  typeof branch === 'string' && branch ? { compareBase: branch } : {}

/**
 * docs/CI_GAPS.md G7 — whether a pull request comes from another repository.
 * Unknown (a provider that omitted either side) is NOT a fork claim, it is
 * absent, and everything that cares refuses on absent.
 */
const forkOf = (head: unknown, base: unknown): Pick<CommitRef, 'fork'> =>
  head === undefined || head === null || base === undefined || base === null ? {} : { fork: String(head) !== String(base) }

/** Provider payload → normalized event; null = event kind we don't run on. */
export function parseGitEvent(provider: string, req: FastifyRequest, body: Record<string, any>): ParsedGitEvent | null {
  switch (provider) {
    case 'github': {
      const event = req.headers['x-github-event']
      if (event === 'push') {
        const ref: string = body.ref ?? ''
        const head = body.head_commit
        if (!head?.id) return null // branch deletion pushes carry no head
        const commit: CommitRef = {
          sha: head.id,
          shortSha: String(head.id).slice(0, 7),
          message: (head.message ?? '').split('\n')[0],
          author: head.author?.name ?? body.pusher?.name ?? 'unknown',
          authorAvatar: body.sender?.avatar_url ?? null,
          branch: null,
          ...pushBase(body.before),
        }
        if (ref.startsWith('refs/tags/')) {
          const tag = ref.slice('refs/tags/'.length)
          return { trigger: 'tag', ref: tag, commit: { ...commit, branch: tag } }
        }
        const branch = ref.replace(/^refs\/heads\//, '')
        return { trigger: 'push', ref: branch, commit: { ...commit, branch } }
      }
      if (event === 'pull_request') {
        if (!['opened', 'synchronize', 'reopened'].includes(body.action)) return null
        const pr = body.pull_request
        if (!pr?.head?.sha) return null
        const branch = pr.head.ref
        return {
          trigger: 'pr',
          ref: branch,
          commit: {
            sha: pr.head.sha,
            shortSha: String(pr.head.sha).slice(0, 7),
            message: pr.title ?? '',
            author: pr.user?.login ?? 'unknown',
            authorAvatar: pr.user?.avatar_url ?? null,
            branch,
            ...prRef(pr.number, pr.html_url),
            ...prBase(pr.base?.ref),
            // a deleted fork arrives as `head.repo: null` — still not ours
            ...forkOf(pr.head?.repo === null ? '(deleted fork)' : pr.head?.repo?.full_name, pr.base?.repo?.full_name),
          },
        }
      }
      return null
    }
    case 'gitlab': {
      const event = req.headers['x-gitlab-event']
      if (event === 'Push Hook' || event === 'Tag Push Hook') {
        const isTag = event === 'Tag Push Hook'
        const ref = String(body.ref ?? '').replace(isTag ? /^refs\/tags\// : /^refs\/heads\//, '')
        const sha: string | null = body.checkout_sha ?? null
        if (!sha) return null
        const last = Array.isArray(body.commits) ? body.commits[body.commits.length - 1] : null
        return {
          trigger: isTag ? 'tag' : 'push',
          ref,
          commit: {
            sha,
            shortSha: sha.slice(0, 7),
            message: (last?.message ?? '').split('\n')[0],
            author: last?.author?.name ?? body.user_name ?? 'unknown',
            authorAvatar: body.user_avatar ?? null,
            branch: ref,
            ...pushBase(body.before),
          },
        }
      }
      if (event === 'Merge Request Hook') {
        const attrs = body.object_attributes
        if (!attrs || !['open', 'update', 'reopen'].includes(attrs.action ?? '')) return null
        const sha = attrs.last_commit?.id
        if (!sha) return null
        return {
          trigger: 'pr',
          ref: attrs.source_branch,
          commit: {
            sha,
            shortSha: String(sha).slice(0, 7),
            message: attrs.title ?? '',
            author: body.user?.name ?? 'unknown',
            authorAvatar: body.user?.avatar_url ?? null,
            branch: attrs.source_branch,
            // GitLab's API addresses a merge request by its per-project `iid`, not its global `id`
            ...prRef(attrs.iid, attrs.url),
            ...prBase(attrs.target_branch),
            ...forkOf(attrs.source_project_id, attrs.target_project_id),
          },
        }
      }
      return null
    }
    case 'bitbucket': {
      const event = req.headers['x-event-key']
      if (event === 'repo:push') {
        const change = body.push?.changes?.[0]?.new
        const previous = body.push?.changes?.[0]?.old
        if (!change?.target?.hash) return null
        const isTag = change.type === 'tag'
        return {
          trigger: isTag ? 'tag' : 'push',
          ref: change.name,
          commit: {
            sha: change.target.hash,
            shortSha: String(change.target.hash).slice(0, 7),
            message: (change.target.message ?? '').split('\n')[0],
            author: change.target.author?.user?.display_name ?? 'unknown',
            authorAvatar: null,
            branch: change.name,
            ...pushBase(previous?.target?.hash),
          },
        }
      }
      if (event === 'pullrequest:created' || event === 'pullrequest:updated') {
        const pr = body.pullrequest
        const sha = pr?.source?.commit?.hash
        if (!sha) return null
        return {
          trigger: 'pr',
          ref: pr.source?.branch?.name ?? '',
          commit: {
            sha,
            shortSha: String(sha).slice(0, 7),
            message: pr.title ?? '',
            author: pr.author?.display_name ?? 'unknown',
            authorAvatar: null,
            branch: pr.source?.branch?.name ?? null,
            ...prRef(pr.id, pr.links?.html?.href),
            ...prBase(pr.destination?.branch?.name),
            ...forkOf(pr.source?.repository?.full_name, pr.destination?.repository?.full_name),
          },
        }
      }
      return null
    }
    default:
      return null
  }
}

/**
 * §12.3 auto-cancel: a newer run supersedes queued/building ones of the same
 * trigger on the same branch.
 *
 * docs/CI_GAPS.md G3 widened it from pull requests to pushes — but only to a
 * branch that deploys NOWHERE (not the default branch, no branch rule). A build
 * of a branch that ships is a release somebody may roll back to, so each one is
 * kept. A building run is flagged rather than killed outright, so the runner can
 * refuse once a deploy has started (see PIPELINE_CANCEL_SUPERSEDED).
 */
export function supersedes(
  trigger: ParsedGitEvent['trigger'],
  branch: string,
  project: Pick<ProjectRow, 'autoCancelSuperseded' | 'defaultBranch'>,
  matchedRule: BranchRule | undefined,
): boolean {
  if (!project.autoCancelSuperseded) return false
  if (trigger === 'pr') return true
  if (trigger === 'push') return !matchedRule && branch !== project.defaultBranch
  return false
}

async function cancelSuperseded(
  app: FastifyInstance,
  project: ProjectRow,
  trigger: ParsedGitEvent['trigger'],
  branch: string,
): Promise<void> {
  const stale = await db
    .select({ id: pipelineRuns.id, status: pipelineRuns.status })
    .from(pipelineRuns)
    .where(
      and(
        eq(pipelineRuns.projectId, project.id),
        inArray(pipelineRuns.status, ['queued', 'building']),
        eq(pipelineRuns.trigger, trigger),
        sql`${pipelineRuns.commit}->>'branch' = ${branch}`,
      ),
    )
    .orderBy(desc(pipelineRuns.createdAt))
  for (const run of stale) {
    // never overwrite a person's cancel with the weaker superseded flag
    await app.redis.set(pipelineCancelKey(run.id), PIPELINE_CANCEL_SUPERSEDED, 'EX', 3600, 'NX')
    if (run.status === 'queued') {
      await db
        .update(pipelineRuns)
        .set({ status: 'canceled', error: 'superseded by a newer run', finishedAt: new Date().toISOString() })
        .where(and(eq(pipelineRuns.id, run.id), eq(pipelineRuns.status, 'queued')))
    }
  }
}

export async function gitWebhookRoutes(app: FastifyInstance): Promise<void> {
  // HMAC needs the exact bytes — parse to buffer in this scope only, JSON.parse after verify
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, payload, done) => done(null, payload))

  app.post(
    '/hooks/git/:provider/:projectToken',
    {
      config: {
        rateLimit: {
          max: 120,
          timeWindow: '1 minute',
          keyGenerator: (req: { params?: unknown }) =>
            `ghk:${(req.params as { projectToken?: string })?.projectToken ?? 'none'}`,
        },
      },
    },
    async (req, reply) => {
      const { provider, projectToken } = req.params as { provider: string; projectToken: string }

      const [found] = await db
        .select({ project: projects, connProvider: gitConnections.provider })
        .from(projects)
        .leftJoin(gitConnections, eq(gitConnections.id, projects.gitConnectionId))
        .where(eq(projects.webhookToken, projectToken))
        .limit(1)
      if (!found || found.connProvider !== provider) throw errors.notFound('webhook')
      const project = found.project

      const rawBody = req.body as Buffer
      if (!Buffer.isBuffer(rawBody) || !verifyGitWebhook(provider, req, rawBody, project.webhookToken)) {
        throw errors.unauthorized('Webhook signature verification failed')
      }

      let body: Record<string, unknown>
      try {
        body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>
      } catch {
        throw errors.badRequest('invalid_payload', 'Webhook body is not valid JSON')
      }

      return reply.status(202).send(await processGitEvent(app, provider, req, project, body))
    },
  )

  // docs/CONNECT_APPS.md §3.6 — the deployment GitHub App's single webhook
  await githubAppWebhookRoute(app)
}

export type GitEventOutcome =
  | { ignored: true; reason: string; previewsRemoving?: number }
  | { runId: string; number: number; status: string }

/**
 * One verified event for one project → what happened. Shared by the per-project
 * hook and the GitHub App hook, so a push builds the same way whichever delivered it.
 */
export async function processGitEvent(
  app: FastifyInstance,
  provider: string,
  req: FastifyRequest,
  project: ProjectRow,
  body: Record<string, unknown>,
): Promise<GitEventOutcome> {
  const closed = parsePrClosed(provider, req, body)
  if (closed) {
    const removing = prClosedHandler ? await prClosedHandler(project.id, closed.number, closed.reason).catch(() => 0) : 0
    return { ignored: true, reason: `pull request ${closed.reason}`, previewsRemoving: removing }
  }

  const event = parseGitEvent(provider, req, body)
  if (!event) return { ignored: true, reason: 'event kind not run-worthy' }

  // §12.2: push events must match a branch rule (when any are configured)
  const rules = (project.branchRules as BranchRule[] | null) ?? []
  const matched = event.trigger === 'push' ? rules.find((r) => matchesPattern(r.pattern, event.ref)) : undefined
  if (event.trigger === 'push' && rules.length > 0 && !matched) {
    return { ignored: true, reason: `no branch rule matches ${event.ref}` }
  }
  // An application's rules are its environments, and "Deploy automatically
  // on push" off means a push does nothing there — deploying it is a button.
  // A bare project keeps the shipped meaning (autoDeploy only gates the
  // post-run deploy; schema default false), so its pushes are unchanged.
  if (matched && !matched.autoDeploy && (await backsAnApplication(project))) {
    return { ignored: true, reason: `automatic deploys are off for ${matched.environment} (${event.ref})` }
  }

  if (supersedes(event.trigger, event.ref, project, matched)) {
    await cancelSuperseded(app, project, event.trigger, event.ref)
  }

  // the matched rule says where this branch deploys — a push to `staging`
  // must not ride a generated deploy step that names production
  const run = await enqueuePipelineRun(project, event.trigger, event.commit, matched?.environment ?? null)
  return { runId: run.id, number: run.number, status: run.status }
}

/**
 * docs/CONNECT_APPS.md §3.6 — `POST /hooks/github-app`. One URL for every
 * repository every installation covers: verified with the App's webhook secret,
 * deduplicated on the delivery id, then routed installation → connection →
 * projects on that repository, each handled by `processGitEvent`.
 */
async function githubAppWebhookRoute(app: FastifyInstance): Promise<void> {
  app.post('/hooks/github-app', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
    const reg = await loadGithubApp()
    if (!reg) throw errors.notFound('webhook')
    const rawBody = req.body as Buffer
    const signature = req.headers['x-hub-signature-256'] as string | undefined
    if (!Buffer.isBuffer(rawBody) || !verifyGithubAppSignature(rawBody, reg.webhookSecret, signature)) {
      throw errors.unauthorized('Webhook signature verification failed')
    }
    let body: Record<string, any>
    try {
      body = JSON.parse(rawBody.toString('utf8')) as Record<string, any>
    } catch {
      throw errors.badRequest('invalid_payload', 'Webhook body is not valid JSON')
    }

    const event = String(req.headers['x-github-event'] ?? '')
    if (event === 'ping') return reply.status(202).send({ ignored: true, reason: 'ping' })
    if (event === 'installation' || event === 'installation_repositories') {
      // nothing to store: an installation token covers whatever is selected right now,
      // and an uninstalled App surfaces as `github_app_installation_gone` on the next call
      req.log.info({ event, action: body.action, installation: body.installation?.id }, 'github app installation event')
      return reply.status(202).send({ ignored: true, reason: `${event} ${body.action ?? ''}`.trim() })
    }

    const installationId = Number(body.installation?.id)
    const repo = typeof body.repository?.full_name === 'string' ? body.repository.full_name : null
    if (!Number.isSafeInteger(installationId) || installationId <= 0 || !repo) {
      return reply.status(202).send({ ignored: true, reason: 'event names no installation or repository' })
    }

    // a redelivery of something already handled must not build twice
    const delivery = req.headers['x-github-delivery']
    const dedupKey = typeof delivery === 'string' && delivery ? `ghapp:delivery:${delivery.slice(0, 100)}` : null
    if (dedupKey && !(await app.redis.set(dedupKey, '1', 'EX', 86_400, 'NX'))) {
      return reply.status(202).send({ ignored: true, reason: 'duplicate delivery' })
    }

    try {
      const [conn] = await db
        .select({ id: gitConnections.id })
        .from(gitConnections)
        .where(and(eq(gitConnections.installationId, installationId), eq(gitConnections.authType, 'app')))
        .limit(1)
      if (!conn) return reply.status(202).send({ ignored: true, reason: 'installation is not connected to a workspace' })
      const rows = await db
        .select()
        .from(projects)
        .where(and(eq(projects.gitConnectionId, conn.id), sql`lower(${projects.repo}) = lower(${repo})`))
      if (rows.length === 0) return reply.status(202).send({ ignored: true, reason: `no project builds ${repo}` })
      const results = []
      for (const project of rows) {
        results.push({ projectId: project.id, ...(await processGitEvent(app, 'github', req, project, body)) })
      }
      return reply.status(202).send({ results })
    } catch (err) {
      // let GitHub's retry through: the delivery was not handled
      if (dedupKey) await app.redis.del(dedupKey).catch(() => {})
      throw err
    }
  })
}

async function backsAnApplication(project: ProjectRow): Promise<boolean> {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, project.id), eq(applications.workspaceId, project.workspaceId)))
    .limit(1)
  return !!row
}
