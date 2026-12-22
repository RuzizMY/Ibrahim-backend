import { createHash } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema/infra.js'
import { pipelinePlacementApprovals } from '../../db/schema/pipelines.js'
import { stableStringify } from '../../lib/cache.js'
import { effectiveStatus } from '../infra/service.js'
import type { JobPlacement, PipelineJob } from './schemas.js'

/**
 * docs/CI_GAPS.md G10 — a pipeline job on the workspace's own Fleet Agent host.
 *
 * The whole job runs as ONE `run-script` command through the signed command
 * channel — the path workflow tasks already use (WORKFLOW_DAG W5), so there is
 * no second way to execute on a customer's machine: the node's allowlist, the
 * kill-switch, the Ed25519 envelope and the command audit row all apply, and a
 * node that does not allow `run-script` cannot run a pipeline job either.
 *
 * What never goes into the command row (which is stored): secrets, the OIDC
 * token, the source archive. The script fetches them from short-lived presigned
 * URLs and the objects are deleted when the job ends.
 *
 * `run-script` is dual control, and a build has nobody to ask at 3am, so an
 * admin approves the JOB ahead of time — pinned to a hash of what it runs.
 * Editing its steps, image or placement revokes the approval; the next build
 * fails closed and says what to approve.
 */

/** The parts of a job that decide what runs on the host — what an approval is pinned to. */
export function placementHash(job: Pick<PipelineJob, 'runsOn' | 'placement' | 'steps' | 'oidc'>): string {
  return createHash('sha256')
    .update(stableStringify({ runsOn: job.runsOn, placement: job.placement, steps: job.steps, oidc: job.oidc ?? null }))
    .digest('hex')
    .slice(0, 32)
}

export type ApprovalRow = typeof pipelinePlacementApprovals.$inferSelect

export async function placementApproval(projectId: string, jobId: string): Promise<ApprovalRow | null> {
  const [row] = await db
    .select()
    .from(pipelinePlacementApprovals)
    .where(and(eq(pipelinePlacementApprovals.projectId, projectId), eq(pipelinePlacementApprovals.jobId, jobId)))
    .limit(1)
  return row ?? null
}

export async function approvePlacement(input: { workspaceId: string; projectId: string; jobId: string; jobHash: string; approvedBy: string }): Promise<ApprovalRow> {
  const [row] = await db
    .insert(pipelinePlacementApprovals)
    .values(input)
    .onConflictDoUpdate({
      target: [pipelinePlacementApprovals.projectId, pipelinePlacementApprovals.jobId],
      set: { jobHash: input.jobHash, approvedBy: input.approvedBy, approvedAt: new Date().toISOString() },
    })
    .returning()
  return row!
}

export async function revokePlacement(projectId: string, jobId: string): Promise<void> {
  await db
    .delete(pipelinePlacementApprovals)
    .where(and(eq(pipelinePlacementApprovals.projectId, projectId), eq(pipelinePlacementApprovals.jobId, jobId)))
}

/**
 * The host. By `node` (id or name) exactly, or by `label` over role tags; copies
 * of a matrix / parallel job spread round-robin so four nodes of a split do not
 * all land on whichever host sorted first.
 */
export async function resolvePlacementNode(
  workspaceId: string,
  placement: JobPlacement,
  spread: number,
): Promise<{ id: string; name: string } | { error: string }> {
  const rows = await db.select().from(infraNodes).where(eq(infraNodes.workspaceId, workspaceId)).orderBy(desc(infraNodes.createdAt))
  const matching = rows.filter((row) =>
    placement.node
      ? row.id === placement.node || row.name === placement.node
      : (Array.isArray(row.roleTags) ? (row.roleTags as string[]) : []).includes(placement.label!),
  )
  const usable = matching.filter((row) => row.agentTokenHash && effectiveStatus(row) !== 'offline')
  if (usable.length === 0) {
    const what = placement.node ? `node "${placement.node}"` : `a node with the role tag "${placement.label}"`
    return {
      error:
        matching.length === 0
          ? `no ${what} in this workspace — add the tag on Fleet Agents, or enroll the host`
          : `${what} exists but is not enrolled and online`,
    }
  }
  const picked = [...usable].sort((a, b) => a.name.localeCompare(b.name))[spread % usable.length]!
  return { id: picked.id, name: picked.name }
}

// ---- the program ----------------------------------------------------------------------

export interface PlacedStep {
  index: number
  name: string
  kind: 'checkout' | 'shell'
  /** for a shell step: what runs, watchdog already wrapped */
  script: string
  env: Record<string, string>
  /** decided platform-side, both ways — see `buildPlacedProgram` */
  runIfOk: boolean
  runIfFailed: boolean
  tolerate: boolean
  attempts: number
  backoffSeconds: number
}

export interface PlacedProgramInput {
  runId: string
  jobId: string
  /** null = run on the host itself */
  image: string | null
  gpus?: 'all' | number
  sourceUrl: string
  envUrl: string
  /** names only — the values arrive through the env file */
  envNames: string[]
  steps: PlacedStep[]
}

/** POSIX single-quoting — a value inside '…' is never re-read by the shell. */
export const shQuote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`

export const MARK = '::ibrahim::'

/** The env file the script sources: `export K='v'` lines. Never stored in the command. */
export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}=${shQuote(v)}`)
    .join('\n')
    .concat('\n')
}

/**
 * One bash program for the whole job. Whether each step runs was decided on the
 * platform for BOTH outcomes of "has anything failed yet" (conditions, `always`),
 * so the host only picks between two booleans — no expression language there.
 * Markers on stdout say where each step starts and ends; step stderr is folded
 * into stdout so every line stays attributed to its step.
 */
export function buildPlacedProgram(input: PlacedProgramInput): string {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
  const container = `ibrahim-${input.runId.slice(0, 8)}-${input.jobId}`.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 63)
  const lines: string[] = [
    'set -u',
    '__W=$(mktemp -d "${TMPDIR:-/tmp}/ibrahim-job.XXXXXX") || exit 70',
    '__C=""',
    '__cleanup() { if [ -n "$__C" ]; then docker rm -f "$__C" >/dev/null 2>&1; fi; rm -rf "$__W"; }',
    'trap __cleanup EXIT',
    '__fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"; elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"; else echo "neither curl nor wget is installed on this host" >&2; return 127; fi; }',
    '__b64d() { base64 -d 2>/dev/null || base64 --decode; }',
    'mkdir -p "$__W/workspace/.ibrahim" "$__W/steps"',
    `__fetch ${shQuote(input.envUrl)} > "$__W/env" || { echo "${MARK} fatal could not fetch the job environment"; exit 70; }`,
    '. "$__W/env"; rm -f "$__W/env"',
    // the token file lives in the checkout; on the bare host its path is this temp dir
    'if [ -n "${IBRAHIM_OIDC_TOKEN:-}" ]; then printf %s "$IBRAHIM_OIDC_TOKEN" > "$__W/workspace/.ibrahim/oidc-token"; fi',
  ]
  if (input.image === null) {
    lines.push(
      'export IBRAHIM_WORKSPACE="$__W/workspace"',
      'if [ -n "${IBRAHIM_OIDC_TOKEN_FILE:-}" ]; then export IBRAHIM_OIDC_TOKEN_FILE="$__W/workspace/.ibrahim/oidc-token"; fi',
      'if [ -n "${AWS_WEB_IDENTITY_TOKEN_FILE:-}" ]; then export AWS_WEB_IDENTITY_TOKEN_FILE="$__W/workspace/.ibrahim/oidc-token"; fi',
    )
  }
  for (const step of input.steps) {
    if (step.kind !== 'shell') continue
    const exports = Object.entries(step.env).map(([k, v]) => `export ${k}=${shQuote(v)}`).join('\n')
    lines.push(`printf %s ${shQuote(b64(`${exports}\n${step.script}\n`))} | __b64d > "$__W/steps/${step.index}.sh"`)
  }
  if (input.image !== null) {
    const envFlags = input.envNames.filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map((k) => `-e ${k}`).join(' ')
    const gpus = input.gpus === undefined ? '' : ` --gpus ${input.gpus === 'all' ? 'all' : String(input.gpus)}`
    lines.push(
      'command -v docker >/dev/null 2>&1 || { echo "' + MARK + ' fatal this job runs in a container, and docker is not installed on this host"; exit 70; }',
      `docker pull -q ${shQuote(input.image)} >/dev/null || { echo "${MARK} fatal could not pull ${input.image}"; exit 70; }`,
      `__C=${shQuote(container)}`,
      `docker run -d --name "$__C" -v "$__W/workspace:/workspace" -v "$__W/steps:/ibrahim-steps:ro" -w /workspace ${envFlags} -e CI=true${gpus} ${shQuote(input.image)} tail -f /dev/null >/dev/null || { echo "${MARK} fatal could not start the job container"; exit 70; }`,
      '__step() { docker exec "$__C" sh "/ibrahim-steps/$1.sh"; }',
    )
  } else {
    lines.push('__step() { ( cd "$__W/workspace" && bash "$__W/steps/$1.sh" ); }')
  }
  lines.push('__failed=0')
  for (const step of input.steps) {
    const invoke =
      step.kind === 'checkout'
        ? `__fetch ${shQuote(input.sourceUrl)} | tar -xz --strip-components=1 -C "$__W/workspace"`
        : `__step ${step.index}`
    lines.push(
      `if [ $__failed -eq 0 ]; then __run=${step.runIfOk ? 1 : 0}; else __run=${step.runIfFailed ? 1 : 0}; fi`,
      'if [ $__run -eq 1 ]; then',
      `  echo "${MARK} start ${step.index}"`,
      '  __a=0; __rc=1',
      `  while [ $__a -lt ${step.attempts} ]; do`,
      '    __a=$((__a+1))',
      `    ${invoke} 2>&1`,
      '    __rc=$?',
      '    [ $__rc -eq 0 ] && break',
      `    if [ $__a -lt ${step.attempts} ]; then echo "attempt $__a of ${step.attempts} failed — retrying"; ${step.backoffSeconds > 0 ? `sleep ${step.backoffSeconds}; ` : ''}fi`,
      '  done',
      `  echo "${MARK} end ${step.index} $__rc $__a"`,
      `  if [ $__rc -ne 0 ] && [ ${step.tolerate ? 1 : 0} -eq 0 ]; then __failed=1; fi`,
      'else',
      `  echo "${MARK} skip ${step.index}"`,
      'fi',
    )
  }
  lines.push('exit $__failed')
  return lines.join('\n')
}

export interface PlacedOutcome {
  steps: Map<number, { status: 'success' | 'error' | 'skipped'; exitCode?: number; attempts?: number }>
  /** every non-marker line, with the step it belongs to (-1 = before any step) */
  lines: { step: number; text: string }[]
  fatal: string | null
}

/** The script's stdout → what each step did. A step that started and never ended was killed: error. */
export function parsePlacedOutput(stdout: string): PlacedOutcome {
  const steps: PlacedOutcome['steps'] = new Map()
  const lines: PlacedOutcome['lines'] = []
  let current = -1
  let fatal: string | null = null
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(MARK)) {
      if (line.length > 0) lines.push({ step: current, text: line })
      continue
    }
    const [verb, a, b, c] = line.slice(MARK.length).trim().split(' ')
    if (verb === 'fatal') {
      fatal = line.slice(MARK.length).trim().slice('fatal '.length)
      continue
    }
    const index = Number(a)
    if (!Number.isInteger(index)) continue
    if (verb === 'start') {
      current = index
      steps.set(index, { status: 'error' })
    } else if (verb === 'end') {
      const rc = Number(b)
      steps.set(index, { status: rc === 0 ? 'success' : 'error', exitCode: rc, attempts: Number(c) })
    } else if (verb === 'skip') {
      steps.set(index, { status: 'skipped' })
    }
  }
  return { steps, lines, fatal }
}

/** The run-script ceiling (protocol.ts) — a program over it cannot be placed. */
export const MAX_PROGRAM_BYTES = 64_000
