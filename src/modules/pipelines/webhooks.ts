import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { gitConnections, pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { matchesPattern, type BranchRule } from './schemas.js'
import { enqueuePipelineRun, pipelineCancelKey } from './scheduling.js'
import type { CommitRef, ProjectRow } from './service.js'

/**
 * Git webhook ingress (§12.2, §22.8): `POST /hooks/git/:provider/:projectToken`.
 * HMAC-verified against the project's webhook token (github/bitbucket
 * `X-Hub-Signature-256`; gitlab constant-time `X-Gitlab-Token` compare).
 * push/PR/tag events match project branchRules → run enqueued; superseded PR
 * runs auto-cancel when the project opts in.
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

/** A pull request number the provider sent, or nothing — never a guessed one. */
const prRef = (n: unknown, url: unknown): Pick<CommitRef, 'pr'> =>
  Number.isInteger(n) && (n as number) > 0 ? { pr: { number: n as number, url: typeof url === 'string' && url ? url : null } } : {}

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
          },
        }
      }
      return null
    }
    case 'bitbucket': {
      const event = req.headers['x-event-key']
      if (event === 'repo:push') {
        const change = body.push?.changes?.[0]?.new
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
          },
        }
      }
      return null
    }
    default:
      return null
  }
}

/** §12.3 auto-cancel: newer PR run supersedes queued/building ones on the same branch. */
async function cancelSuperseded(app: FastifyInstance, project: ProjectRow, branch: string): Promise<void> {
  const stale = await db
    .select({ id: pipelineRuns.id, status: pipelineRuns.status })
    .from(pipelineRuns)
    .where(
      and(
        eq(pipelineRuns.projectId, project.id),
        inArray(pipelineRuns.status, ['queued', 'building']),
        eq(pipelineRuns.trigger, 'pr'),
        sql`${pipelineRuns.commit}->>'branch' = ${branch}`,
      ),
    )
    .orderBy(desc(pipelineRuns.createdAt))
  for (const run of stale) {
    await app.redis.set(pipelineCancelKey(run.id), '1', 'EX', 3600)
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

      const event = parseGitEvent(provider, req, body)
      if (!event) return reply.status(202).send({ ignored: true, reason: 'event kind not run-worthy' })

      // §12.2: push events must match a branch rule (when any are configured)
      const rules = (project.branchRules as BranchRule[] | null) ?? []
      const matched = event.trigger === 'push' ? rules.find((r) => matchesPattern(r.pattern, event.ref)) : undefined
      if (event.trigger === 'push' && rules.length > 0 && !matched) {
        return reply.status(202).send({ ignored: true, reason: `no branch rule matches ${event.ref}` })
      }
      // An application's rules are its environments, and "Deploy automatically
      // on push" off means a push does nothing there — deploying it is a button.
      // A bare project keeps the shipped meaning (autoDeploy only gates the
      // post-run deploy; schema default false), so its pushes are unchanged.
      if (matched && !matched.autoDeploy && (await backsAnApplication(project))) {
        return reply
          .status(202)
          .send({ ignored: true, reason: `automatic deploys are off for ${matched.environment} (${event.ref})` })
      }

      if (event.trigger === 'pr' && project.autoCancelSuperseded) {
        await cancelSuperseded(app, project, event.ref)
      }

      // the matched rule says where this branch deploys — a push to `staging`
      // must not ride a generated deploy step that names production
      const run = await enqueuePipelineRun(project, event.trigger, event.commit, matched?.environment ?? null)
      return reply.status(202).send({ runId: run.id, number: run.number, status: run.status })
    },
  )
}

async function backsAnApplication(project: ProjectRow): Promise<boolean> {
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, project.id), eq(applications.workspaceId, project.workspaceId)))
    .limit(1)
  return !!row
}
