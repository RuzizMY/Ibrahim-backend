import { createGunzip } from 'node:zlib'
import { pipeline as pump } from 'node:stream/promises'
import { Readable } from 'node:stream'
import type Docker from 'dockerode'
import type { FastifyInstance } from 'fastify'
import { pino } from 'pino'
import * as tarStream from 'tar-stream'
import { WebSocket, WebSocketServer } from 'ws'
import { v7 as newId } from 'uuid'
import { config } from '../../config.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { docker, ensureImage, execSetup, resolveImage, stripTarPrefix } from './dockerhost.js'
import { expandJobs, groupEnv, type RunJob } from './fanout.js'
import { startJobServices } from './jobservices.js'
import { builtinScript, clampJobResources, expandStepTemplates, HOST_SIDE_STEPS, loadRunSecrets } from './runner.js'
import { SHIPPING_STEPS, type PipelineStep } from './schemas.js'
import { driverForProject, resolvePipelineDef, type CommitRef, type PipelineRunRow, type ProjectRow } from './service.js'

/**
 * docs/CI_GAPS.md G7 — "Debug this job".
 *
 * Re-runs a failed job's container with the same image, checkout and (for an
 * admin) secrets, replays the steps BEFORE the one that failed, stops there,
 * and opens a browser terminal into it — no SSH keys, the same ticketed
 * WebSocket shape the node terminal and pod shell use.
 *
 * What it will not do, and why:
 *  - It never replays a step that acts outside the container. upload-artifact,
 *    docker-push, deploy, scan, http-test… are skipped with a line saying so: a
 *    debug session that publishes an image or ships is not debugging.
 *  - It refuses a job whose failing step ships (`deploy`, `docker-push`): the
 *    thing to inspect there is the target, not a container.
 *  - It refuses a pull request unless the run is known NOT to come from a fork —
 *    a fork's code in a shell holding this workspace's network is the attack.
 *  - Secrets are the REQUESTER's: an admin gets the job's secrets, anyone else
 *    gets none (and is told). A PR build never gets any, as it never would.
 *
 * The container lives `PIPELINE_DEBUG_MAX_MINUTES` at most and dies after
 * `PIPELINE_DEBUG_IDLE_MINUTES` with no keystroke; the reaper removes it and
 * its sidecars by label, so an API restart cannot leak one. Start, connect and
 * end are audited.
 */

const log = pino({ name: 'pipeline-debug', level: config.LOG_LEVEL })
const WS_PATH = '/ws/pipeline-debug'
const KEY = (id: string) => `pipeline:debug:${id}`
const LOG_KEY = (id: string) => `pipeline:debug:${id}:log`
const WS_SET = (workspaceId: string) => `pipeline:debug:ws:${workspaceId}`
const LABEL = 'ibrahim.debug-session'
const MAX_LOG_LINES = 2000
/** what a ticket to the socket lives — reconnecting asks for a new one */
const TICKET_TTL_SECONDS = 300

export type DebugStatus = 'preparing' | 'ready' | 'failed' | 'ended'

export interface DebugSession {
  id: string
  workspaceId: string
  projectId: string
  runId: string
  runNumber: number
  jobId: string
  jobName: string
  userId: string
  status: DebugStatus
  error: string | null
  failingStep: { index: number; name: string }
  withSecrets: boolean
  containerId: string | null
  createdAt: string
  expiresAt: string
  lastActivityAt: string
  endedReason?: string
}

type Redis = FastifyInstance['redis']

async function readSession(redis: Redis, id: string): Promise<DebugSession | null> {
  const raw = await redis.get(KEY(id))
  if (!raw) return null
  try {
    return JSON.parse(raw) as DebugSession
  } catch {
    return null
  }
}

async function writeSession(redis: Redis, session: DebugSession): Promise<void> {
  // outlives the container a little so the page can still say how it ended
  await redis.set(KEY(session.id), JSON.stringify(session), 'EX', config.PIPELINE_DEBUG_MAX_MINUTES * 60 + 600)
}

async function patchSession(redis: Redis, id: string, patch: Partial<DebugSession>): Promise<DebugSession | null> {
  const current = await readSession(redis, id)
  if (!current) return null
  const next = { ...current, ...patch }
  await writeSession(redis, next)
  return next
}

async function appendLog(redis: Redis, id: string, line: string): Promise<void> {
  await redis.rpush(LOG_KEY(id), line)
  await redis.ltrim(LOG_KEY(id), -MAX_LOG_LINES, -1)
  await redis.expire(LOG_KEY(id), config.PIPELINE_DEBUG_MAX_MINUTES * 60 + 600)
}

export const serializeDebugSession = (s: DebugSession) => ({
  id: s.id,
  runId: s.runId,
  runNumber: s.runNumber,
  jobId: s.jobId,
  jobName: s.jobName,
  status: s.status,
  error: s.error,
  failingStep: s.failingStep,
  withSecrets: s.withSecrets,
  createdAt: s.createdAt,
  expiresAt: s.expiresAt,
  lastActivityAt: s.lastActivityAt,
  endedReason: s.endedReason ?? null,
})

type RunJobState = { id: string; name?: string; status?: string; steps?: Array<{ name?: string; status?: string; tolerated?: boolean }> }

/** Refusals that need nothing but the run row — pure, so they are testable. */
export function debugRefusal(
  run: Pick<PipelineRunRow, 'status' | 'trigger'> & { commit: unknown; jobs: unknown },
  jobId: string,
): { code: string; message: string } | { failingIndex: number; failingName: string; jobName: string } {
  if (run.status !== 'error') return { code: 'debug_run_not_failed', message: 'Only a failed build can be debugged' }
  const job = ((run.jobs as RunJobState[] | null) ?? []).find((j) => j.id === jobId)
  if (!job) return { code: 'debug_job_unknown', message: `This build has no job "${jobId}"` }
  if (job.status !== 'error') return { code: 'debug_job_not_failed', message: `Job "${jobId}" did not fail` }
  const failingIndex = (job.steps ?? []).findIndex((s) => s.status === 'error' && !s.tolerated)
  if (failingIndex === -1) {
    return { code: 'debug_no_failing_step', message: `Job "${jobId}" failed before any step ran — read its log instead` }
  }
  const commit = run.commit as CommitRef | null
  if (run.trigger === 'pr' && commit?.fork !== false) {
    return {
      code: 'debug_fork',
      message: commit?.fork ? 'A pull request from a fork cannot be debugged here' : 'This pull request may come from a fork (the webhook did not say), so it cannot be debugged here',
    }
  }
  return { failingIndex, failingName: job.steps![failingIndex]!.name ?? `step ${failingIndex + 1}`, jobName: job.name ?? job.id }
}

const isShipping = (step: PipelineStep): boolean => step.uses !== undefined && SHIPPING_STEPS.has(step.uses)

/** What a debug session does with one step before the failing one. */
export function replayPlan(step: PipelineStep): 'checkout' | 'shell' | 'skip' {
  if (step.uses === 'checkout') return 'checkout'
  if (step.uses === undefined || !HOST_SIDE_STEPS.has(step.uses)) return 'shell'
  return 'skip'
}

export async function startDebugSession(input: {
  app: FastifyInstance
  project: ProjectRow
  run: PipelineRunRow
  jobId: string
  userId: string
  role: string
}): Promise<DebugSession> {
  const { app, project, run, jobId } = input
  if (!config.PIPELINE_DEBUG_ENABLED) throw errors.badRequest('debug_disabled', 'Debug sessions are turned off on this deployment')
  const verdict = debugRefusal(run, jobId)
  if ('code' in verdict) throw errors.badRequest(verdict.code, verdict.message)
  const commit = run.commit as CommitRef | null
  if (!commit?.sha) throw errors.badRequest('debug_no_commit', 'This build has no commit to check out')

  // the definition AS IT RUNS, then the same job the build ran
  const driver = await driverForProject(project)
  const def = expandJobs(await resolvePipelineDef(project, driver, commit.sha))
  const job = def.jobs.find((j) => j.id === jobId)
  const failing = job?.steps[verdict.failingIndex]
  const failingName = failing ? (failing.name ?? failing.uses ?? `step-${verdict.failingIndex + 1}`) : null
  if (!job || !failing || failingName !== verdict.failingName) {
    throw errors.conflict('debug_definition_changed', 'The pipeline changed since this build — the job no longer matches what failed. Run it again instead')
  }
  if (isShipping(failing)) {
    throw errors.badRequest('debug_ships', `The failing step is \`${failing.uses}\` — inspect the target it ships to, not a container`)
  }

  // one key per workspace: a set of live session ids, pruned as we read it
  const live = await app.redis.smembers(WS_SET(project.workspaceId))
  let open = 0
  for (const id of live) {
    const s = await readSession(app.redis, id)
    if (s && (s.status === 'preparing' || s.status === 'ready')) open++
    else await app.redis.srem(WS_SET(project.workspaceId), id)
  }
  if (open >= config.PIPELINE_DEBUG_MAX_PER_WORKSPACE) {
    throw errors.conflict('debug_limit', `This workspace already has ${open} debug session(s) open — end one first`)
  }

  const now = new Date()
  const session: DebugSession = {
    id: newId(),
    workspaceId: project.workspaceId,
    projectId: project.id,
    runId: run.id,
    runNumber: run.number,
    jobId,
    jobName: verdict.jobName,
    userId: input.userId,
    status: 'preparing',
    error: null,
    failingStep: { index: verdict.failingIndex, name: verdict.failingName },
    withSecrets: run.trigger !== 'pr' && (input.role === 'admin' || input.role === 'owner'),
    containerId: null,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + config.PIPELINE_DEBUG_MAX_MINUTES * 60_000).toISOString(),
    lastActivityAt: now.toISOString(),
  }
  await writeSession(app.redis, session)
  await app.redis.sadd(WS_SET(project.workspaceId), session.id)
  void prepare(app.redis, session, project, driver, commit, job).catch((err) => log.warn({ err: (err as Error).message, id: session.id }, 'debug prepare escaped'))
  return session
}

async function prepare(
  redis: Redis,
  session: DebugSession,
  project: ProjectRow,
  driver: Awaited<ReturnType<typeof driverForProject>>,
  commit: CommitRef,
  job: RunJob,
): Promise<void> {
  const say = (line: string) => appendLog(redis, session.id, line)
  const labels = { [LABEL]: session.id, 'ibrahim.debug-expires': session.expiresAt }
  let container: Docker.Container | null = null
  try {
    const image = resolveImage(job.runsOn)
    await say(`debug session for ${session.jobName} (build #${session.runNumber}) — image ${image}`)
    await ensureImage(image)
    const secrets = session.withSecrets ? await loadRunSecrets(project.workspaceId, project.id) : {}
    await say(
      session.withSecrets
        ? 'secrets: this job\'s secrets are set, as the build had them'
        : 'secrets: none — only an admin\'s debug session gets them, and a pull request never does',
    )
    const env = [
      ...Object.entries(secrets).map(([k, v]) => `${k}=${v}`),
      'CI=true',
      `IBRAHIM_RUN_ID=${session.runId}`,
      `IBRAHIM_SHA=${commit.sha}`,
      `IBRAHIM_BRANCH=${commit.branch ?? ''}`,
      'IBRAHIM_DEBUG=1',
      ...groupEnv(job.group),
    ]
    const services = await startJobServices({
      services: job.services,
      runId: session.id,
      jobId: job.id,
      labels,
      onLog: (_stream, line) => void say(line),
    })
    env.push(...services.env)
    container = await docker().createContainer({
      Image: image,
      Cmd: ['tail', '-f', '/dev/null'],
      WorkingDir: '/workspace',
      Env: env,
      Labels: labels,
      HostConfig: {
        ...(services.networkName ? { NetworkMode: services.networkName } : {}),
        ...clampJobResources(job.resources, (line) => void say(line)),
        StorageOpt: undefined,
      },
    })
    await container.start()
    await patchSession(redis, session.id, { containerId: container.id })

    for (const [index, raw] of job.steps.entries()) {
      if (index >= session.failingStep.index) break
      const step: PipelineStep = { ...raw, with: expandStepTemplates(raw.with, { sha: commit.sha, branch: commit.branch }) }
      const name = step.name ?? step.uses ?? `step-${index + 1}`
      const plan = replayPlan(step)
      if (plan === 'skip') {
        await say(`· ${name}: skipped — \`${step.uses}\` acts outside the container, and a debug session never does`)
        continue
      }
      if (plan === 'checkout') {
        await say(`· ${name}: checkout ${project.repo}@${commit.shortSha}`)
        const archive = await driver.downloadArchive(project.repo, commit.sha)
        const gunzip = createGunzip()
        await Promise.all([pump(archive, gunzip), container.putArchive(stripTarPrefix(gunzip), { path: '/workspace' })])
        continue
      }
      await say(`· ${name}: running`)
      const res = await execSetup(container, builtinScript(step), { maxOutput: 64 * 1024 })
      for (const line of res.output.split('\n').slice(-40)) if (line) await say(`  ${line}`)
      if (res.exitCode !== 0) {
        await say(`· ${name}: exited ${res.exitCode} here too — stopping before it, so you land where it broke`)
        break
      }
    }

    // the failing step, written out so it can be run (and edited) by hand
    const failing = job.steps[session.failingStep.index]!
    if (replayPlan(failing) === 'shell') {
      const pack = tarStream.pack()
      pack.entry({ name: '.ibrahim/', type: 'directory', mode: 0o755 })
      pack.entry({ name: '.ibrahim/failing-step.sh', mode: 0o755 }, `#!/bin/sh\n# ${session.failingStep.name}\n${builtinScript(failing)}\n`)
      pack.finalize()
      await container.putArchive(pack as unknown as Readable, { path: '/workspace' })
      await say(`ready — the step that failed (${session.failingStep.name}) is in .ibrahim/failing-step.sh; run it with: sh .ibrahim/failing-step.sh`)
    } else {
      await say(`ready — the step that failed (${session.failingStep.name}) is \`${failing.uses}\`, which runs on the platform rather than in this shell; everything before it has run`)
    }
    await patchSession(redis, session.id, { status: 'ready' })
  } catch (err) {
    const message = (err as Error).message
    await say(`could not prepare the session: ${message}`)
    await patchSession(redis, session.id, { status: 'failed', error: message })
    await removeSessionContainers(session.id)
  }
}

/** Every container and network a session made, by label — what survives an API restart. */
async function removeSessionContainers(id: string): Promise<void> {
  const containers = await docker()
    .listContainers({ all: true, filters: { label: [`${LABEL}=${id}`] } })
    .catch(() => [])
  // the job container first: a network cannot go while something is attached
  const ordered = [...containers].sort((a, b) => Number(Boolean(a.Labels?.['ibrahim.service'])) - Number(Boolean(b.Labels?.['ibrahim.service'])))
  for (const c of ordered) await docker().getContainer(c.Id).remove({ force: true }).catch(() => {})
  const networks = await docker()
    .listNetworks({ filters: { label: [`${LABEL}=${id}`] } })
    .catch(() => [])
  for (const n of networks) await docker().getNetwork(n.Id).remove().catch(() => {})
}

export async function loadDebugSession(redis: Redis, workspaceId: string, id: string): Promise<DebugSession> {
  const s = await readSession(redis, id)
  if (!s || s.workspaceId !== workspaceId) throw errors.notFound('Debug session', id)
  return s
}

export async function endDebugSession(redis: Redis, session: DebugSession, reason: string, actorId: string | null): Promise<void> {
  if (session.status === 'ended') return
  await patchSession(redis, session.id, { status: 'ended', endedReason: reason })
  await redis.srem(WS_SET(session.workspaceId), session.id)
  await removeSessionContainers(session.id)
  await writeAudit({
    workspaceId: session.workspaceId,
    actorId,
    action: 'pipeline_debug.end',
    resourceType: 'pipeline_run',
    resourceId: session.runId,
    metadata: { sessionId: session.id, jobId: session.jobId, reason },
  }).catch(() => {})
}

/** Pure: why a session must go now, or null. */
export function expiryReason(s: Pick<DebugSession, 'expiresAt' | 'lastActivityAt'>, now: number, attached: boolean): string | null {
  if (now >= new Date(s.expiresAt).getTime()) return `reached the ${config.PIPELINE_DEBUG_MAX_MINUTES}-minute limit`
  if (!attached && now - new Date(s.lastActivityAt).getTime() >= config.PIPELINE_DEBUG_IDLE_MINUTES * 60_000) {
    return `idle for ${config.PIPELINE_DEBUG_IDLE_MINUTES} minutes`
  }
  return null
}

export function wsUrlFor(sessionId: string, token: string): string {
  const base = config.PUBLIC_URL.replace(/^http/, 'ws').replace(/\/$/, '')
  return `${base}${WS_PATH}?session=${encodeURIComponent(sessionId)}&token=${encodeURIComponent(token)}`
}

export const debugTicket = (app: FastifyInstance, session: DebugSession) => {
  const ticket = app.realtime.createTicket(session.userId, [`pipeline-debug:${session.id}`], TICKET_TTL_SECONDS)
  return { sessionToken: ticket.token, wsUrl: wsUrlFor(session.id, ticket.token), expiresAt: ticket.expiresAt }
}

type ClientFrame = { type?: string; data?: string; cols?: number; rows?: number }
const parseFrame = (text: string): ClientFrame | null => {
  try {
    return JSON.parse(text) as ClientFrame
  } catch {
    return null
  }
}

/** The socket, and the reaper. Called once from app setup. */
export function setupPipelineDebug(app: FastifyInstance): void {
  const wss = new WebSocketServer({ noServer: true })
  /** sessions with a socket attached on THIS process — an attached shell is never idle-reaped */
  const attached = new Map<string, number>()

  app.server.on('upgrade', (req, socket, head) => {
    let pathname: string
    try {
      pathname = new URL(req.url ?? '', 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    if (pathname !== WS_PATH) return
    wss.handleUpgrade(req, socket, head, (ws) => void handle(ws, req.url ?? ''))
  })

  async function handle(ws: WebSocket, rawUrl: string): Promise<void> {
    const url = new URL(rawUrl, 'http://localhost')
    const id = url.searchParams.get('session') ?? ''
    const ticket = app.realtime.verifyTicket(url.searchParams.get('token') ?? '')
    if (!ticket || !ticket.channels.includes(`pipeline-debug:${id}`)) return ws.close(4401, 'invalid ticket')
    const session = await readSession(app.redis, id)
    // the shell is the requester's alone — an admin ends it, but does not type into it
    if (!session || session.userId !== ticket.userId) return ws.close(4401, 'session expired')
    if (session.status === 'ended' || session.status === 'failed') return ws.close(4410, session.endedReason ?? session.error ?? 'session over')

    const send = (text: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(text)
    }
    attached.set(id, (attached.get(id) ?? 0) + 1)
    let closed = false
    let detachShell: (() => void) | null = null
    const onClose = () => {
      if (closed) return
      closed = true
      const left = (attached.get(id) ?? 1) - 1
      if (left <= 0) attached.delete(id)
      else attached.set(id, left)
      detachShell?.()
      void patchSession(app.redis, id, { lastActivityAt: new Date().toISOString() })
    }
    ws.on('close', onClose)
    ws.on('error', onClose)

    void writeAudit({
      workspaceId: session.workspaceId,
      actorId: session.userId,
      action: 'pipeline_debug.connect',
      resourceType: 'pipeline_run',
      resourceId: session.runId,
      metadata: { sessionId: id, jobId: session.jobId },
    }).catch(() => {})

    // replay what preparation said, then follow it until the container is ready
    let shown = 0
    for (;;) {
      if (closed) return
      const lines = await app.redis.lrange(LOG_KEY(id), shown, -1)
      for (const line of lines) send(`\x1b[2m${line}\x1b[0m\r\n`)
      shown += lines.length
      const current = await readSession(app.redis, id)
      if (!current || current.status === 'ended' || current.status === 'failed') {
        send(`\r\n${current?.error ?? current?.endedReason ?? 'session over'}\r\n`)
        return ws.close()
      }
      if (current.status === 'ready' && current.containerId) {
        detachShell = await openShell(ws, current, send)
        return
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  async function openShell(ws: WebSocket, session: DebugSession, send: (t: string) => void): Promise<() => void> {
    const container = docker().getContainer(session.containerId!)
    const exec = await container.exec({
      Cmd: ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      WorkingDir: '/workspace',
      Env: ['TERM=xterm-256color'],
    })
    const stream = (await exec.start({ hijack: true, stdin: true, Tty: true })) as NodeJS.ReadWriteStream
    stream.on('data', (chunk: Buffer) => send(chunk.toString('utf8')))
    stream.on('end', () => {
      send('\r\n[shell exited — reconnect for a new one; the container stays until the session ends]\r\n')
      ws.close()
    })
    let lastTouch = 0
    ws.on('message', (data: Buffer) => {
      const text = data.toString('utf8')
      const frame = parseFrame(text)
      if (frame?.type === 'resize' && frame.cols && frame.rows) {
        void exec.resize({ w: frame.cols, h: frame.rows }).catch(() => {})
        return
      }
      stream.write(frame?.type === 'stdin' && typeof frame.data === 'string' ? frame.data : text)
      // activity is written at most every 30s, not per keystroke
      if (Date.now() - lastTouch > 30_000) {
        lastTouch = Date.now()
        void patchSession(app.redis, session.id, { lastActivityAt: new Date().toISOString() })
      }
    })
    return () => {
      try {
        stream.end()
      } catch {
        /* already gone */
      }
    }
  }

  // the reaper: every minute, end what is over its time, and remove containers
  // whose session no longer exists (an API restart mid-session)
  const sweep = async () => {
    const containers = await docker()
      .listContainers({ all: true, filters: { label: [LABEL] } })
      .catch(() => null)
    if (!containers) return
    const ids = new Set(containers.map((c) => c.Labels?.[LABEL]).filter((v): v is string => Boolean(v)))
    for (const id of ids) {
      const session = await readSession(app.redis, id)
      if (!session) {
        await removeSessionContainers(id)
        continue
      }
      if (session.status === 'ended' || session.status === 'failed') {
        await removeSessionContainers(id)
        continue
      }
      const reason = expiryReason(session, Date.now(), attached.has(id))
      if (reason) await endDebugSession(app.redis, session, reason, null)
    }
  }
  const timer = setInterval(() => void sweep().catch((err) => log.warn({ err: (err as Error).message }, 'debug sweep failed')), 60_000)
  timer.unref()
  app.addHook('onClose', async () => clearInterval(timer))
}
