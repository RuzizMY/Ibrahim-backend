import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable, type Readable } from 'node:stream'
import { pipeline as pump } from 'node:stream/promises'
import type Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { and, desc, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { scanRuns } from '../../db/schema/pipelines.js'
import { docker, ensureImage, readFileFromContainer, stripTarPrefix } from './dockerhost.js'

/**
 * PLAN_11 R2 §12/§42 — the `scan` step.
 *
 * A scan runs in its OWN container, not in the job container and not on the
 * host. The job image is whatever the repo asked for and the scanner needs a
 * vulnerability database; keeping them apart means a build image never has to
 * carry a scanner, and a scanner never sees the job's secrets — its env is
 * empty on purpose.
 *
 * The docker socket is deliberately NOT mounted into it. A container image is
 * scanned by exporting it to a tar and handing the scanner that file, because
 * the alternative — giving a scanner container the daemon socket — would hand
 * root on the runner host to whatever `with.image` names.
 */

export const SCAN_KINDS = ['container', 'filesystem', 'secrets', 'dependencies'] as const
export type ScanKind = (typeof SCAN_KINDS)[number]

/** `none` is a real setting: a scan that only reports is a legitimate step. */
export const SCAN_SEVERITIES = ['critical', 'high', 'medium', 'low', 'none'] as const
export type ScanSeverity = (typeof SCAN_SEVERITIES)[number]

/** Ordered worst-first; `none` sorts last, so "at or above none" is never true. */
const SEVERITY_ORDER: ScanSeverity[] = ['critical', 'high', 'medium', 'low', 'none']
const rank = (s: ScanSeverity): number => SEVERITY_ORDER.indexOf(s)

/** Trivy severities to ask for, given the lowest one worth reporting. */
function severitiesAtOrAbove(lowest: ScanSeverity): string[] {
  if (lowest === 'none') return []
  const wanted = SEVERITY_ORDER.slice(0, rank(lowest) + 1).filter((s) => s !== 'none')
  // trivy also has UNKNOWN; ask for it whenever anything is asked for, so an
  // unclassified finding is counted rather than quietly dropped
  return [...wanted.map((s) => s.toUpperCase()), 'UNKNOWN']
}

export interface ScanConfig {
  kind: ScanKind
  /** lowest severity worth recording */
  severity: ScanSeverity
  /** fail the step at this severity or worse; `none` = report only */
  failOn: ScanSeverity
  /** scanner image — pinned by default, so a scan is reproducible */
  image: string
  /** container kind: the image reference to scan. Defaults to what this run built. */
  target: string | null
  /** filesystem / dependencies / secrets: subpath of the workspace */
  path: string
  /** drop findings with no fix available — noise for a team that cannot act on them */
  ignoreUnfixed: boolean
  timeoutSeconds: number
}

export function parseScanConfig(raw: Record<string, unknown> | undefined): ScanConfig {
  const w = raw ?? {}
  const kind = SCAN_KINDS.includes(w.kind as ScanKind) ? (w.kind as ScanKind) : 'filesystem'
  const severity = SCAN_SEVERITIES.includes(w.severity as ScanSeverity) ? (w.severity as ScanSeverity) : 'medium'
  // an unset failOn gates at `high`: a security control that is off unless
  // someone remembers to switch it on is not a control
  const failOn = SCAN_SEVERITIES.includes(w.failOn as ScanSeverity) ? (w.failOn as ScanSeverity) : 'high'
  return {
    kind,
    severity,
    failOn,
    image: typeof w.image === 'string' && w.image.trim() ? w.image.trim() : config.PIPELINE_SCANNER_IMAGE,
    target: typeof w.target === 'string' && w.target.trim() ? w.target.trim() : null,
    path: typeof w.path === 'string' && w.path.trim() ? w.path.trim().replace(/^\/+/, '') : '',
    ignoreUnfixed: w.ignoreUnfixed === true || w.ignoreUnfixed === 'true',
    timeoutSeconds:
      typeof w.timeoutSeconds === 'number' && Number.isFinite(w.timeoutSeconds)
        ? Math.max(30, Math.min(3600, Math.round(w.timeoutSeconds)))
        : config.PIPELINE_SCAN_TIMEOUT_SECONDS,
  }
}

// ---- findings ---------------------------------------------------------------------

export interface ScanFinding {
  severity: Exclude<ScanSeverity, 'none'>
  /** CVE / GHSA / scanner rule id */
  id: string
  package: string | null
  version: string | null
  fixedVersion: string | null
  title: string
  /** the file or image layer it was found in */
  target: string
  url: string | null
}

export interface ScanSummary {
  critical: number
  high: number
  medium: number
  low: number
  unknown: number
  findings: ScanFinding[]
}

export const emptyScanSummary = (): ScanSummary => ({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  unknown: 0,
  findings: [],
})

/** Findings kept per scan. The counts are complete; the list is a sample of the worst. */
const MAX_FINDINGS = 200
const MAX_REPORT_BYTES = 32 * 1024 * 1024

const normalizeSeverity = (raw: unknown): Exclude<ScanSeverity, 'none'> | 'unknown' => {
  const value = String(raw ?? '').toLowerCase()
  return value === 'critical' || value === 'high' || value === 'medium' || value === 'low' ? value : 'unknown'
}

const clampText = (value: unknown, max: number): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

/**
 * Trivy JSON to our shape. Vulnerabilities, secrets and misconfigurations all
 * live under `Results[]` with different keys; each becomes the same finding, so
 * one card renders every kind of scan.
 */
export function parseTrivyReport(text: string): ScanSummary {
  const out = emptyScanSummary()
  let doc: Record<string, any>
  try {
    doc = JSON.parse(text)
  } catch {
    return out
  }
  const results = Array.isArray(doc?.Results) ? doc.Results : []
  for (const result of results) {
    const target = clampText(result?.Target, 300)
    const rows: Array<{ kind: 'vuln' | 'secret' | 'misconfig'; row: Record<string, any> }> = [
      ...(Array.isArray(result?.Vulnerabilities) ? result.Vulnerabilities : []).map((row: Record<string, any>) => ({
        kind: 'vuln' as const,
        row,
      })),
      ...(Array.isArray(result?.Secrets) ? result.Secrets : []).map((row: Record<string, any>) => ({
        kind: 'secret' as const,
        row,
      })),
      ...(Array.isArray(result?.Misconfigurations) ? result.Misconfigurations : []).map((row: Record<string, any>) => ({
        kind: 'misconfig' as const,
        row,
      })),
    ]
    for (const { kind, row } of rows) {
      const severity = normalizeSeverity(row?.Severity)
      // counts stay complete even when the list is clamped — the number on the
      // card must not depend on how many findings we chose to keep
      if (severity === 'unknown') out.unknown += 1
      else out[severity] += 1
      if (out.findings.length >= MAX_FINDINGS) continue
      out.findings.push({
        severity: severity === 'unknown' ? 'low' : severity,
        id: clampText(row?.VulnerabilityID ?? row?.RuleID ?? row?.ID, 100) || 'unknown',
        package: kind === 'vuln' ? clampText(row?.PkgName, 200) || null : null,
        version: kind === 'vuln' ? clampText(row?.InstalledVersion, 100) || null : null,
        fixedVersion: kind === 'vuln' ? clampText(row?.FixedVersion, 100) || null : null,
        title:
          clampText(row?.Title ?? row?.Description ?? row?.Message ?? row?.Match, 300) ||
          (kind === 'secret' ? 'secret detected' : 'finding'),
        target: kind === 'secret' && row?.StartLine ? `${target}:${row.StartLine}` : target,
        url: typeof row?.PrimaryURL === 'string' ? row.PrimaryURL.slice(0, 500) : null,
      })
    }
  }
  // worst first, so a clamped list is a list of the worst rather than of the first
  out.findings.sort((a, b) => rank(a.severity) - rank(b.severity))
  return out
}

/** How many findings trip the step's gate. `none` never trips. */
export function breaches(summary: ScanSummary, failOn: ScanSeverity): number {
  if (failOn === 'none') return 0
  let count = 0
  for (const severity of SEVERITY_ORDER) {
    if (severity === 'none' || rank(severity) > rank(failOn)) continue
    count += summary[severity]
  }
  return count
}

export function describeScan(summary: ScanSummary): string {
  const parts = (['critical', 'high', 'medium', 'low'] as const)
    .filter((s) => summary[s] > 0)
    .map((s) => `${summary[s]} ${s}`)
  if (summary.unknown > 0) parts.push(`${summary.unknown} unknown`)
  return parts.length === 0 ? 'no findings' : parts.join(' · ')
}

// ---- running the scanner -----------------------------------------------------------

const REPORT_PATH = '/tmp/ibrahim-scan.json'

/** Trivy argv for one kind. `--quiet` keeps the progress bar out of the build log. */
export function trivyArgs(cfg: ScanConfig, scanTarget: string): string[] {
  const severities = severitiesAtOrAbove(cfg.severity)
  const common = ['--format', 'json', '--output', REPORT_PATH, '--quiet']
  if (severities.length > 0) common.push('--severity', severities.join(','))
  if (cfg.ignoreUnfixed) common.push('--ignore-unfixed')
  switch (cfg.kind) {
    case 'container':
      return ['trivy', 'image', ...common, '--input', scanTarget]
    case 'secrets':
      return ['trivy', 'fs', ...common, '--scanners', 'secret', scanTarget]
    case 'dependencies':
      // lockfile-driven: the same manifests `npm audit` / `pip-audit` /
      // `govulncheck` read, through one scanner and one report format
      return ['trivy', 'fs', ...common, '--scanners', 'vuln', scanTarget]
    default:
      return ['trivy', 'fs', ...common, '--scanners', 'vuln,misconfig', scanTarget]
  }
}

/**
 * docs/BUILDKIT.md B4 — one summary for an image built for several platforms,
 * each scanned on its own. The counts are the WORST platform's per severity,
 * which is what the gate needs: a high finding on any platform is a high
 * finding in what ships. Findings are the union, one per CVE + package +
 * version, worst first. Pure.
 */
export function mergeScanSummaries(parts: ScanSummary[]): ScanSummary {
  const out = emptyScanSummary()
  const seen = new Set<string>()
  for (const part of parts) {
    out.critical = Math.max(out.critical, part.critical)
    out.high = Math.max(out.high, part.high)
    out.medium = Math.max(out.medium, part.medium)
    out.low = Math.max(out.low, part.low)
    out.unknown = Math.max(out.unknown, part.unknown)
    for (const finding of part.findings) {
      const key = `${finding.id}|${finding.package ?? ''}|${finding.version ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.findings.push(finding)
    }
  }
  out.findings.sort((a, b) => rank(a.severity) - rank(b.severity))
  out.findings = out.findings.slice(0, MAX_FINDINGS)
  return out
}

export interface RunScanInput {
  cfg: ScanConfig
  /** the job container the workspace is copied out of (filesystem / secrets / dependencies) */
  jobContainer: Docker.Container
  /** registry reference of the image this run built (container kind) */
  imageRef: string | null
  /**
   * docs/BUILDKIT.md B3 — the image as a tarball on the worker, when the
   * build never loaded it into the daemon. Scanned as it is: the same bytes
   * `docker-push` sends.
   */
  imageArchivePath?: string | null
  /**
   * B4 — the archive is an image index for these platforms (an OCI archive):
   * it is unpacked to a layout and each platform scanned on its own.
   */
  imagePlatforms?: string[]
  labels: Record<string, string>
  onLog: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
}

export interface ScanResult {
  summary: ScanSummary
  /** what was actually scanned — recorded so a finding can be traced back */
  target: string
  scanner: string
  durationMs: number
}

/** Writable that splits a byte stream into lines and forwards each one. */
function lineSink(onLine: (line: string) => void): Writable {
  let buf = ''
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        onLine(buf.slice(0, nl).replace(/\r$/, ''))
        buf = buf.slice(nl + 1)
      }
      cb()
    },
    final(cb) {
      if (buf.length > 0) onLine(buf)
      cb()
    },
  })
}

/**
 * Run one scan. Throws with a human message when the scan could not be performed
 * at all — an unperformable scan is a failed step, never an empty report that
 * reads as "clean".
 */
export async function runScan(input: RunScanInput): Promise<ScanResult> {
  const { cfg, onLog } = input
  const started = Date.now()

  const imageTarget = cfg.target ?? input.imageRef
  if (cfg.kind === 'container' && !imageTarget) {
    throw new Error('scan: nothing to scan — this run built no image, and `with.target` names none')
  }

  await ensureImage(cfg.image)

  const container = await docker().createContainer({
    Image: cfg.image,
    Entrypoint: [''], // trivy images set an entrypoint; the scan is run via exec
    Cmd: ['tail', '-f', '/dev/null'],
    WorkingDir: '/scan',
    // deliberately empty: a scanner has no business holding the build's secrets
    Env: [],
    HostConfig: {
      AutoRemove: false,
      // the vulnerability database is large and changes daily; a named volume
      // makes it a download once per host instead of once per build
      Binds: [`${config.PIPELINE_SCAN_CACHE_VOLUME}:/root/.cache/trivy`],
    },
    Labels: input.labels,
  })

  let tempDir: string | null = null
  try {
    await container.start()

    if (cfg.kind === 'container') {
      let imageTar: string
      if (input.imageArchivePath) {
        imageTar = input.imageArchivePath
        onLog('system', `scanning ${imageTarget} as built — the archive docker-push will send`)
      } else {
        tempDir = await mkdtemp(join(tmpdir(), 'ibrahim-scan-'))
        imageTar = join(tempDir, 'image.tar')
        onLog('system', `exporting ${imageTarget} for scanning`)
        await pump((await docker().getImage(imageTarget!).get()) as unknown as Readable, createWriteStream(imageTar))
      }
      const { size } = await stat(imageTar)
      const maxBytes = config.PIPELINE_MAX_SCAN_IMAGE_MB * 1024 * 1024
      if (size > maxBytes) {
        throw new Error(
          `scan: ${imageTarget} exports to ${Math.round(size / 1024 / 1024)}MB, past the ${config.PIPELINE_MAX_SCAN_IMAGE_MB}MB scan limit`,
        )
      }
      await container.putArchive(singleFileTar('image.tar', size, createReadStream(imageTar)), { path: '/scan' })
    } else {
      const workspace = (await input.jobContainer.getArchive({ path: '/workspace' })) as unknown as Readable
      await container.putArchive(stripTarPrefix(workspace), { path: '/scan' })
    }

    const runTrivy = async (args: string[]): Promise<ScanSummary> => {
      const exec = await container.exec({ Cmd: args, AttachStdout: true, AttachStderr: true })
      const stream = await exec.start({})
      // trivy's own notes (db download, skipped files) belong in the build log
      const sink = lineSink((line) => {
        if (line.trim()) onLog('system', line.slice(0, 2000))
      })
      docker().modem.demuxStream(stream, sink, sink)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`scan: timed out after ${cfg.timeoutSeconds}s`)),
          cfg.timeoutSeconds * 1000,
        )
        const done = (): void => {
          clearTimeout(timer)
          resolve()
        }
        stream.on('end', done)
        stream.on('close', done)
        stream.on('error', done)
      })
      sink.end()
      const { ExitCode } = await exec.inspect()
      const report = await readFileFromContainer(container, REPORT_PATH, MAX_REPORT_BYTES)
      if (report === null) {
        // no report means the scanner never ran — a failed step, not a clean one
        throw new Error(`scan: the scanner produced no report (exit ${ExitCode ?? -1})`)
      }
      // a stale report must never stand in for the next platform's
      await container.exec({ Cmd: ['rm', '-f', REPORT_PATH] }).then((e) => e.start({})).catch(() => {})
      return parseTrivyReport(report)
    }

    const platforms = cfg.kind === 'container' && input.imageArchivePath ? (input.imagePlatforms ?? []) : []
    let summary: ScanSummary
    if (platforms.length > 1) {
      // trivy reads an OCI image only as an unpacked layout, never as a tar
      const unpack = await container.exec({
        Cmd: ['sh', '-c', 'mkdir -p /scan/layout && tar -xf /scan/image.tar -C /scan/layout && rm -f /scan/image.tar'],
        AttachStdout: true,
        AttachStderr: true,
      })
      const unpacked = await unpack.start({})
      const said: string[] = []
      docker().modem.demuxStream(unpacked, lineSink((l) => said.push(l)), lineSink((l) => said.push(l)))
      await new Promise<void>((resolve) => {
        unpacked.on('end', resolve)
        unpacked.on('close', resolve)
        unpacked.on('error', resolve)
      })
      let state = await unpack.inspect()
      for (let i = 0; state.Running && i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100))
        state = await unpack.inspect()
      }
      if (state.ExitCode !== 0) {
        throw new Error(`scan: could not unpack the multi-platform image for scanning${said.length ? ` (${said.slice(-2).join(' ')})` : ''}`)
      }
      const parts: ScanSummary[] = []
      for (const platform of platforms) {
        onLog('system', `scanning ${platform}`)
        const part = await runTrivy([...trivyArgs(cfg, '/scan/layout'), '--platform', platform])
        onLog('system', `${platform}: ${describeScan(part)}`)
        parts.push(part)
      }
      summary = mergeScanSummaries(parts)
    } else {
      summary = await runTrivy(trivyArgs(cfg, cfg.kind === 'container' ? '/scan/image.tar' : `/scan${cfg.path ? `/${cfg.path}` : ''}`))
    }

    return {
      summary,
      target:
        cfg.kind === 'container'
          ? `${imageTarget!}${platforms.length > 1 ? ` (${platforms.join(', ')} — worst platform's counts)` : ''}`
          : `workspace${cfg.path ? `/${cfg.path}` : ''}`,
      scanner: cfg.image,
      durationMs: Date.now() - started,
    }
  } finally {
    await container.remove({ force: true }).catch(() => {})
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** A tar holding exactly one file, whose size we already know. */
function singleFileTar(name: string, size: number, body: Readable): Readable {
  const pack = tarStream.pack()
  const entry = pack.entry({ name, size }, (err) => {
    if (err) pack.destroy(err)
    else pack.finalize()
  })
  body.pipe(entry)
  return pack as unknown as Readable
}

// ---- persistence -------------------------------------------------------------------

export type ScanRunRow = typeof scanRuns.$inferSelect

export async function recordScanRun(input: {
  workspaceId: string
  projectId: string
  runId: string
  jobId: string
  stepName: string
  cfg: ScanConfig
  result: ScanResult
}): Promise<void> {
  await db.insert(scanRuns).values({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    jobId: input.jobId,
    stepName: input.stepName,
    kind: input.cfg.kind,
    scanner: input.result.scanner,
    target: input.result.target,
    failOn: input.cfg.failOn,
    critical: input.result.summary.critical,
    high: input.result.summary.high,
    medium: input.result.summary.medium,
    low: input.result.summary.low,
    unknown: input.result.summary.unknown,
    durationMs: input.result.durationMs,
    findings: input.result.summary.findings,
  })
}

export async function listScanRunsForRun(workspaceId: string, runId: string): Promise<ScanRunRow[]> {
  return db
    .select()
    .from(scanRuns)
    .where(and(eq(scanRuns.workspaceId, workspaceId), eq(scanRuns.runId, runId)))
    .orderBy(desc(scanRuns.createdAt))
}

export interface ScanRollUp {
  critical: number
  high: number
  medium: number
  low: number
  unknown: number
  /** how many scan steps went into this figure — no scans is not no findings */
  scans: number
}

/** Roll every scan of one run into the single figure a release records. */
export function rollUpScans(rows: ScanRunRow[]): ScanRollUp | null {
  if (rows.length === 0) return null
  const out: ScanRollUp = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, scans: rows.length }
  for (const row of rows) {
    out.critical += row.critical
    out.high += row.high
    out.medium += row.medium
    out.low += row.low
    out.unknown += row.unknown
  }
  return out
}

export const serializeScanRun = (row: ScanRunRow) => ({
  id: row.id,
  runId: row.runId,
  jobId: row.jobId,
  stepName: row.stepName,
  kind: row.kind,
  scanner: row.scanner,
  target: row.target,
  failOn: row.failOn,
  critical: row.critical,
  high: row.high,
  medium: row.medium,
  low: row.low,
  unknown: row.unknown,
  durationMs: row.durationMs,
  findings: row.findings,
  createdAt: row.createdAt,
})
