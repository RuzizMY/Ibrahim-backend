#!/usr/bin/env node
// Ibrahim infra agent (plan 16, §14.1) — dependency-free single file.
//
// Collects host metrics from /proc and container stats from the docker socket,
// pushes JSON to the ingest endpoint every INTERVAL seconds, and services
// commands issued from the platform.
//
// Command handling is agent protocol v2 (PLAN_2 §3): every envelope is ed25519-
// signed by the control plane and verified here against GET /infra/agent/pubkey
// before anything runs — a stolen agent token alone must not be able to actuate.
// Expired envelopes are refused, already-seen command ids are not re-executed,
// and every non-streaming command posts a result back. The §3.4 action set is
// implemented, including `run-powershell` on Windows hosts (PLAN_7 T5).
//
// Two actions are additionally gated by host-local env, not just by the plane's
// per-node allowlist: `run-script` needs IBRAHIM_ALLOW_SCRIPT=1, and every file-*
// action needs its target under IBRAHIM_ALLOWED_PATHS. The redundancy is the point —
// a compromised plane must not be able to hand this root process an arbitrary path
// or shell body.
//
// Transport is a persistent WSS socket (PLAN_2 P1) with the HTTP poll retained as a
// fallback for restricted networks. On the socket, command dispatch is sub-second; on
// the poll it is up to INTERVAL seconds. The agent proves possession of a host-local
// Ed25519 private key at every handshake, so the bearer agent token alone cannot open
// the channel.
//
// Enrollment (one-time):  set CONFIG.joinToken, then `node ibrahim-agent.mjs`
//   → generates the node keypair, mints a long-lived agent token, persists both to
//     CONFIG.stateFile (0600), then runs. Subsequent runs reuse them and ignore the
//     join token, so it can be cleared from the file afterwards.
//
// Configuration lives in the CONFIG block below — edit the file, run it, done. Each
// field also accepts an environment override (the IBRAHIM_* name in its comment) for
// hosts that would rather not have secrets sitting in a script; a non-null CONFIG value
// always wins over the environment.

import { chmod, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { spawn } from 'node:child_process'
import { arch, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from 'node:os'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const AGENT_VERSION = '2.4.0'

// ---- CONFIG — edit this block ---------------------------------------------------------
//
// Set a field to null to fall back to its environment variable (named on the right),
// or to the stated default when that is unset too.

const CONFIG = {
  /** IBRAHIM_URL — base url of the api, including the /api/v1 prefix. */
  url: 'https://2a95-2001-f40-960-14b0-8509-f0aa-e3f6-4be0.ngrok-free.app/api/v1',

  /** IBRAHIM_JOIN_TOKEN — one-time enrolment token. Only read on the very first run. */
  joinToken: 'ibrjoin_GG0xr4p0BTR-TiQaLnIe8vnyyo3-7_0GOzV060DhOxg',

  /** IBRAHIM_WS_URL — agent socket url. Same host as `url`, but `wss://` and no prefix:
   *  https://example.com/api/v1  →  wss://example.com/ws/agent
   *  Overrides whatever the server advertised at enrolment, and is written back to the
   *  state file — set this whenever the server moves. null = keep the enrolled value. */
  wsUrl: 'wss://2a95-2001-f40-960-14b0-8509-f0aa-e3f6-4be0.ngrok-free.app/ws/agent',

  /** IBRAHIM_STATE_FILE — where the agent token + private key are persisted (0600). */
  stateFile: '/etc/ibrahim/agent.json',

  /** IBRAHIM_NO_WS — true forces the HTTP poll fallback (no terminal, ~15s actuation). */
  disableWs: false,

  /** IBRAHIM_ALLOW_TERMINAL — true permits the browser pty. A pty is a root shell by
   *  another name: the plane's per-node allowlist is not the only thing in the way. */
  allowTerminal: true,

  /** IBRAHIM_ALLOW_SCRIPT — true permits run-script / run-powershell on this host. */
  allowScript: true,

  /** IBRAHIM_ALLOWED_PATHS — absolute prefixes the file-* actions may touch.
   *  Empty list = every file action is refused agent-side. e.g. ['/srv/app', '/var/log'] */
  allowedPaths: [],

  /** IBRAHIM_DOCKER_SOCK — docker socket path. */
  dockerSock: '/var/run/docker.sock',

  /** IBRAHIM_FILE_MAX_BYTES — hard cap on a single file-read. */
  fileMaxBytes: 10_000_000,

  /** IBRAHIM_FETCH_RETRIES — resume attempts for a file-fetch after a network drop. */
  fetchRetries: 5,

  // ---- PLAN_7 T1: supervised telemetry collectors --------------------------------------
  //
  // The agent stays the control plane. Fluent Bit and the OpenTelemetry Collector are
  // CHILD PROCESSES it renders config for, starts, watches and reports on — they never
  // replace enrollment, signed commands, the terminal or file transfer. If they will not
  // start, this agent still heartbeats and still takes commands.

  /** IBRAHIM_COLLECTORS — false disables the data plane entirely on this host. */
  collectorsEnabled: null,

  /** IBRAHIM_COLLECTOR_DIR — directory holding the `fluent-bit` / `otelcol` binaries.
   *  null = look them up on PATH. No package manager is assumed either way. */
  collectorDir: null,

  /** IBRAHIM_FLUENTBIT_BIN / IBRAHIM_OTELCOL_BIN — explicit binary paths, if they are
   *  not named `fluent-bit` / `otelcol`. */
  fluentbitBin: '/opt/fluent-bit/bin/fluent-bit',
  otelcolBin: null,

  // ---- PLAN_7 T5: where this agent is running ------------------------------------------
  //
  // One binary, four packagings. The platform is reported ONCE, at enrollment, and the
  // plane renders the collector config for it — a DaemonSet gets `/var/log/containers`
  // plus pod enrichment, a Docker host gets the json-file driver, Windows gets the Event
  // Log. Detection is automatic; set it explicitly when running somewhere unusual.

  /** IBRAHIM_PLATFORM — linux | kubernetes | docker | windows. null = detect. */
  platform: null,

  /** IBRAHIM_CLUSTER_NAME — kubernetes only. Must match the cluster's name in Ibrahim
   *  (PLAN_5 K0) or its logs will not join to the cluster page. The Helm chart sets it. */
  clusterName: null,

  /** IBRAHIM_ENVIRONMENT — environment stamped on the auto-created log source. */
  environment: null,

  /** IBRAHIM_PROC_ROOT — where the host's /proc is mounted. In a container the agent
   *  reads the HOST's procfs (`-v /proc:/host/proc:ro`), not its own. */
  procRoot: null,
}

// ---- end CONFIG -----------------------------------------------------------------------

/** CONFIG wins when set; the env var is the fallback, then the built-in default. */
const pick = (value, envName, fallback) => value ?? process.env[envName] ?? fallback
/** Same, for the on/off knobs: a `true` in CONFIG cannot be switched off by the env. */
const pickFlag = (value, envName) => value === true || process.env[envName] === '1'

const BASE = String(pick(CONFIG.url, 'IBRAHIM_URL', 'http://localhost:3000/api/v1')).replace(/\/$/, '')
const STATE_FILE = pick(CONFIG.stateFile, 'IBRAHIM_STATE_FILE', './ibrahim-agent.json')
const DOCKER_SOCK = pick(CONFIG.dockerSock, 'IBRAHIM_DOCKER_SOCK', '/var/run/docker.sock')
const WS_URL = CONFIG.wsUrl ?? process.env.IBRAHIM_WS_URL ?? null
const JOIN_TOKEN = CONFIG.joinToken ?? process.env.IBRAHIM_JOIN_TOKEN ?? null
const WS_DISABLED = pickFlag(CONFIG.disableWs, 'IBRAHIM_NO_WS')

// ---- platform (PLAN_7 T5) -------------------------------------------------------------

const PROC = String(pick(CONFIG.procRoot, 'IBRAHIM_PROC_ROOT', '/proc')).replace(/\/$/, '')
const IS_WINDOWS = process.platform === 'win32'

/**
 * What this host is, in the plane's terms. Detection order matters: a DaemonSet pod is
 * also a container, so Kubernetes has to be ruled in before Docker or every cluster node
 * would enroll as a plain Docker host and be rendered the wrong inputs.
 */
function detectPlatform() {
  const explicit = pick(CONFIG.platform, 'IBRAHIM_PLATFORM', null)
  if (explicit) return String(explicit)
  if (IS_WINDOWS) return 'windows'
  if (process.env.KUBERNETES_SERVICE_HOST || existsSync('/var/run/secrets/kubernetes.io/serviceaccount')) return 'kubernetes'
  if (existsSync('/.dockerenv')) return 'docker'
  return 'linux'
}

const PLATFORM = detectPlatform()
const CLUSTER_NAME = pick(CONFIG.clusterName, 'IBRAHIM_CLUSTER_NAME', null)
const ENVIRONMENT = pick(CONFIG.environment, 'IBRAHIM_ENVIRONMENT', null)

/**
 * Static resource attributes this host knows about itself, stamped by the plane onto
 * every signal it ships. `KUBE_NODE_NAME` comes from the chart's downward API block —
 * without it the collector's own `k8sattributes` filter cannot scope to this node.
 */
function selfResource() {
  const attrs = { 'host.name': process.env.IBRAHIM_HOST_NAME || hostname() }
  if (process.env.KUBE_NODE_NAME) attrs['k8s.node.name'] = process.env.KUBE_NODE_NAME
  if (CLUSTER_NAME) attrs['k8s.cluster.name'] = String(CLUSTER_NAME)
  return attrs
}

// ---- tiny http helpers --------------------------------------------------------------

/**
 * Pick the transport from the scheme. A plane behind TLS is the normal case once it is
 * off localhost, and an https URL sent over `node:http` connects in plaintext to the
 * wrong default port rather than failing loudly — so the scheme decides both.
 */
function requestOpts(u) {
  const secure = u.protocol === 'https:'
  return { request: secure ? httpsRequest : httpRequest, port: u.port || (secure ? 443 : 80) }
}

/**
 * One JSON round-trip. Follows 307/308 (both preserve method and body) and 301/302/303
 * as a GET, because a plane behind a proxy or a tunnel routinely answers on a slightly
 * different URL than the one configured — an unfollowed redirect otherwise surfaces as a
 * bare status code with no body and nothing to debug from. The failure text names the
 * method, the full URL and the Location, for the same reason.
 */
function jsonRequest(method, path, body, token, redirectsLeft = 3, absoluteUrl = null) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const u = new URL(absoluteUrl ?? BASE + path)
    const { request, port } = requestOpts(u)
    const req = request(
      {
        hostname: u.hostname,
        port,
        path: u.pathname + u.search,
        method,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode
          if (status >= 200 && status < 300) {
            try {
              resolve(text ? JSON.parse(text) : {})
            } catch {
              reject(new Error(`${method} ${u.href} → ${status} but body is not json: ${clipHead(text)}`))
            }
            return
          }
          const location = res.headers.location
          if (status >= 300 && status < 400 && location) {
            if (redirectsLeft <= 0) {
              reject(new Error(`${method} ${u.href} → ${status} too many redirects (last: ${location})`))
              return
            }
            const next = new URL(location, u).href
            // 303, and the legacy 301/302 behaviour, drop the body and become a GET
            const keepMethod = status === 307 || status === 308
            resolve(
              jsonRequest(
                keepMethod ? method : 'GET',
                path,
                keepMethod ? body : undefined,
                token,
                redirectsLeft - 1,
                next,
              ),
            )
            return
          }
          reject(new Error(`${method} ${u.href} → ${status}${location ? ` (location: ${location})` : ''} ${clipHead(text)}`))
        })
      },
    )
    req.on('error', (err) => reject(new Error(`${method} ${u.href} → ${err.message}`)))
    req.end(data ?? undefined)
  })
}

/** Keep an HTML error page (ngrok, a proxy) from burying the line it is printed on. */
const clipHead = (text) => (text.length > 300 ? `${text.slice(0, 300)}…` : text)

function postJson(path, body, token) {
  return jsonRequest('POST', path, body, token)
}

function getJson(path, token) {
  return jsonRequest('GET', path, undefined, token)
}

// docker Engine API: POST with no body — /restart, /stop, /start
function dockerPost(path) {
  return new Promise((resolve) => {
    const req = httpRequest({ socketPath: DOCKER_SOCK, path, method: 'POST', headers: { 'content-length': 0 } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (err) => resolve({ status: 0, body: err.message }))
    req.end()
  })
}

// docker Engine API over the unix socket
function dockerGet(path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: DOCKER_SOCK, path, method: 'GET' }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve(JSON.parse(text))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('error', () => resolve(null)) // no docker → empty container view
    req.end()
  })
}

// ---- host metrics (/proc) -----------------------------------------------------------

let prevCpu = null
async function cpuPct() {
  if (IS_WINDOWS) return windowsCpuPct()
  const line = (await readFile(`${PROC}/stat`, 'utf8').catch(() => '')).split('\n')[0] ?? ''
  const parts = line.split(/\s+/).slice(1).map(Number).filter((n) => !Number.isNaN(n))
  if (parts.length < 4) return 0
  const idle = parts[3] + (parts[4] ?? 0)
  const total = parts.reduce((a, b) => a + b, 0)
  const cur = { idle, total }
  let pct = 0
  if (prevCpu) {
    const dt = cur.total - prevCpu.total
    const di = cur.idle - prevCpu.idle
    pct = dt > 0 ? ((dt - di) / dt) * 100 : 0
  }
  prevCpu = cur
  return Math.max(0, Math.min(100, pct))
}

async function memoryPct() {
  // os.totalmem/freemem are the same numbers on every platform and need no procfs —
  // used as the Windows path rather than shelling out to wmic for a percentage
  if (IS_WINDOWS) return totalmem() > 0 ? ((totalmem() - freemem()) / totalmem()) * 100 : 0
  const text = await readFile(`${PROC}/meminfo`, 'utf8').catch(() => '')
  const m = {}
  for (const l of text.split('\n')) {
    const mm = l.match(/^(\w+):\s+(\d+)/)
    if (mm) m[mm[1]] = Number(mm[2])
  }
  if (!m.MemTotal) return 0
  const avail = m.MemAvailable ?? m.MemFree ?? 0
  return ((m.MemTotal - avail) / m.MemTotal) * 100
}

let prevNet = null
async function networkKbps() {
  // no cheap counter without a procfs; the host metric is simply not reported there
  if (IS_WINDOWS) return 0
  const text = await readFile(`${PROC}/net/dev`, 'utf8').catch(() => '')
  let bytes = 0
  for (const l of text.split('\n').slice(2)) {
    const cols = l.trim().split(/\s+/)
    if (cols.length >= 10 && !l.includes('lo:')) bytes += Number(cols[1]) + Number(cols[9])
  }
  const now = Date.now()
  let kbps = 0
  if (prevNet) {
    const dt = (now - prevNet.t) / 1000
    if (dt > 0) kbps = ((bytes - prevNet.bytes) / 1024) / dt
  }
  prevNet = { bytes, t: now }
  return Math.max(0, kbps)
}

/**
 * Windows has no /proc/stat. `os.cpus()` carries the same cumulative tick counters, so
 * the delta between two heartbeats is the same measurement by another route.
 */
let prevWinCpu = null
function windowsCpuPct() {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    idle += cpu.times.idle
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq
  }
  const cur = { idle, total }
  let pct = 0
  if (prevWinCpu) {
    const dt = cur.total - prevWinCpu.total
    const di = cur.idle - prevWinCpu.idle
    pct = dt > 0 ? ((dt - di) / dt) * 100 : 0
  }
  prevWinCpu = cur
  return Math.max(0, Math.min(100, pct))
}

/** System drive usage on Windows, via the one PowerShell call that reports it. */
function windowsDiskPct() {
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$d = Get-PSDrive -Name ((Get-Location).Drive.Name); if ($d.Used + $d.Free -gt 0) { [math]::Round(100 * $d.Used / ($d.Used + $d.Free), 2) } else { 0 }",
    ])
    let out = ''
    ps.stdout.on('data', (c) => (out += c))
    ps.on('error', () => resolve(0))
    ps.on('close', () => {
      const pct = Number(out.trim())
      resolve(Number.isFinite(pct) ? pct : 0)
    })
  })
}

// Total size of "/" in GB, learned from the same df call that yields the percentage.
// Kept in a module variable rather than spawned twice: the host report wants the
// denominator the percentage was computed against, and a second df could disagree.
let lastDiskTotalGb = null

async function diskPct() {
  if (IS_WINDOWS) return windowsDiskPct()
  // best-effort: statfs of "/" via df is not available without a binary; use /proc/mounts + statvfs shim
  return new Promise((resolve) => {
    const df = spawn('df', ['-kP', '/'])
    let out = ''
    df.stdout.on('data', (c) => (out += c))
    df.on('error', () => resolve(0))
    df.on('close', () => {
      const line = out.trim().split('\n').pop() ?? ''
      const cols = line.split(/\s+/)
      const totalKb = Number(cols[1])
      if (Number.isFinite(totalKb) && totalKb > 0) lastDiskTotalGb = totalKb / 1024 / 1024
      const pct = Number((cols[4] ?? '0').replace('%', ''))
      resolve(Number.isNaN(pct) ? 0 : pct)
    })
  })
}

/**
 * What the machine IS: cores, memory, disk, load. The four percentages the agent
 * already reports say how busy the host is and never how much host there is, and
 * "80% CPU" is a different decision on two cores than on sixty-four.
 *
 * Load average is the honest capacity signal on Linux and has no Windows equivalent,
 * so it is simply omitted there rather than faked from the CPU percentage — every
 * field degrades on its own and the plane stores what arrives.
 */
function hostReport() {
  const cores = cpus().length
  const report = {
    cpuCores: cores > 0 ? cores : undefined,
    memTotalMb: totalmem() > 0 ? Math.round(totalmem() / 1024 / 1024) : undefined,
    diskTotalGb: lastDiskTotalGb != null ? Number(lastDiskTotalGb.toFixed(1)) : undefined,
    uptimeSeconds: Math.round(uptime()),
    os: `${platform()} ${release()}`.slice(0, 120),
    arch: arch(),
  }
  if (!IS_WINDOWS) {
    const load = loadavg()
    if (load.some((n) => Number.isFinite(n) && n > 0)) report.loadAvg = load.map((n) => Number(n.toFixed(2)))
  }
  for (const key of Object.keys(report)) if (report[key] === undefined) delete report[key]
  return report
}

/**
 * Per-container CPU is a RATE, and a rate needs two samples. `stats?stream=false`
 * makes the daemon hold the request open for a second to take the second sample
 * itself — once per container, serialized behind the heartbeat, on a host running
 * thirty of them that is thirty seconds. So we ask for `one-shot=true` (cumulative
 * counters, returns immediately) and keep the previous sample here, differencing
 * across heartbeats exactly the way `cpuPct()` already differences /proc/stat.
 *
 * The first heartbeat after a start therefore reports 0% for every container, same
 * as the host series does, and the second reports the true average over the interval.
 */
const prevContainerCpu = new Map()

/** How many container reads are in flight at once against the docker socket. */
const DOCKER_STAT_CONCURRENCY = 8
/** Stats are only collected for this many containers; the rest still get listed. */
const DOCKER_STAT_MAX = 100

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * cgroup v1 and v2 shape `memory_stats` differently and both over-report: `usage`
 * includes the page cache, which is reclaimable and is not what the container needs.
 * Subtracting inactive file-backed pages is what `docker stats` itself does.
 */
function containerMemMb(memory) {
  const usage = Number(memory?.usage ?? 0)
  if (!Number.isFinite(usage) || usage <= 0) return 0
  const stats = memory?.stats ?? {}
  const cache = Number(stats.inactive_file ?? stats.total_inactive_file ?? 0)
  const used = Math.max(0, usage - (Number.isFinite(cache) ? cache : 0))
  return Math.round((used / 1024 / 1024) * 10) / 10
}

function containerCpuPct(id, cpu, hostCores) {
  const total = Number(cpu?.cpu_usage?.total_usage ?? NaN)
  const system = Number(cpu?.system_cpu_usage ?? NaN)
  // Windows containers report neither counter in this shape; report nothing rather
  // than a number derived from a field that does not mean what it is named
  if (!Number.isFinite(total) || !Number.isFinite(system)) return 0
  const prev = prevContainerCpu.get(id)
  prevContainerCpu.set(id, { total, system })
  if (!prev) return 0
  const dTotal = total - prev.total
  const dSystem = system - prev.system
  // a counter that went backwards means the container was recreated under the same
  // id or the daemon restarted; drop the sample instead of reporting a negative
  if (!(dTotal > 0) || !(dSystem > 0)) return 0
  const cores = Number(cpu?.online_cpus) || cpu?.cpu_usage?.percpu_usage?.length || hostCores || 1
  const pct = (dTotal / dSystem) * cores * 100
  if (!Number.isFinite(pct) || pct < 0) return 0
  // one container can legitimately exceed 100% (it is percent of ONE core, summed),
  // but never more than the machine has
  return Math.round(Math.min(pct, cores * 100) * 10) / 10
}

/**
 * Top processes by CPU, read straight out of /proc rather than shelling out to `ps`.
 *
 * `ps -eo pcpu` reports CPU averaged over the whole LIFETIME of the process, which
 * for a server started three weeks ago is a number that cannot move and answers a
 * question nobody asked. This differences the per-process tick counters between
 * heartbeats — the same thing `cpuPct()` does for the host — so the figure means
 * "over the last interval", which is what a capacity question is about.
 *
 * Only `comm` (the executable name) is reported, never the command line: an argv is
 * where credentials passed as flags live, and this document is stored on the node row.
 */
const CLOCK_TICKS = 100 // USER_HZ — 100 on every Linux kernel this agent supports
const PAGE_SIZE = 4096
const PROCESS_REPORT_MAX = 12
/** Below this a process is noise: no CPU since the last sample and under 16 MB resident. */
const PROCESS_MIN_MEM_KB = 16 * 1024

let prevProcCpu = new Map()
let prevProcAt = 0

async function collectProcesses() {
  if (IS_WINDOWS) return undefined
  const entries = await readdir(PROC).catch(() => null)
  if (!entries) return undefined

  const now = Date.now()
  const elapsedSec = prevProcAt ? (now - prevProcAt) / 1000 : 0
  const next = new Map()
  const rows = []

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    // a process can exit between the readdir and the read; that is normal and not an error
    const text = await readFile(`${PROC}/${entry}/stat`, 'utf8').catch(() => null)
    if (!text) continue
    // comm is parenthesised and may itself contain spaces or brackets, so split on the
    // LAST ")" rather than on whitespace
    const close = text.lastIndexOf(')')
    const open = text.indexOf('(')
    if (open < 0 || close < open) continue
    const name = text.slice(open + 1, close)
    const fields = text.slice(close + 2).split(' ')
    // fields[] is offset by 3 against the procfs numbering (pid, comm and state are gone):
    // utime is field 14 → index 11, stime 15 → 12, rss 24 → 21
    const ticks = Number(fields[11]) + Number(fields[12])
    const rssKb = (Number(fields[21]) * PAGE_SIZE) / 1024
    if (!Number.isFinite(ticks) || !Number.isFinite(rssKb)) continue
    const pid = Number(entry)
    next.set(pid, ticks)
    const prev = prevProcCpu.get(pid)
    // a pid reused by a new process reads as a counter going backwards; drop the sample
    const cpuPct =
      prev != null && elapsedSec > 0 && ticks >= prev
        ? ((ticks - prev) / CLOCK_TICKS / elapsedSec) * 100
        : 0
    if (cpuPct <= 0 && rssKb < PROCESS_MIN_MEM_KB) continue
    rows.push({
      pid,
      name: name.slice(0, 200),
      cpuPct: Math.round(cpuPct * 10) / 10,
      memPct: totalmem() > 0 ? Math.round((rssKb / (totalmem() / 1024)) * 1000) / 10 : 0,
      memMb: Math.round((rssKb / 1024) * 10) / 10,
    })
  }

  prevProcCpu = next
  prevProcAt = now
  // busiest first, memory breaking the tie — on an idle host every CPU figure is 0 and
  // "the twelve biggest resident processes" is still the useful answer
  rows.sort((a, b) => b.cpuPct - a.cpuPct || b.memMb - a.memMb)
  const top = rows.slice(0, PROCESS_REPORT_MAX)
  return top.length > 0 ? top : undefined
}

async function collectContainers() {
  const list = await dockerGet('/containers/json?all=1')
  if (!Array.isArray(list)) return []
  // The DAEMON's machine, not ours. On Docker Desktop (and any daemon in a VM) they
  // differ — the agent sees 16 GB of macOS while the daemon has 7.75 GB of Linux —
  // and an unconstrained container's `memory_stats.limit` is the daemon's number.
  // Comparing it against ours would report that VM size as a limit somebody chose.
  const info = await dockerGet('/info')
  const hostCores = Number(info?.NCPU) || cpus().length
  const hostMemBytes = Number(info?.MemTotal) || totalmem()
  const rows = list.slice(0, 200)

  // forget containers that are gone, so a long-lived agent does not accumulate a
  // sample per container it has ever seen
  const live = new Set(rows.map((c) => c.Id))
  for (const id of prevContainerCpu.keys()) if (!live.has(id)) prevContainerCpu.delete(id)

  return mapLimit(rows, DOCKER_STAT_CONCURRENCY, async (c, index) => {
    const base = {
      id: (c.Id ?? '').slice(0, 12),
      name: (c.Names?.[0] ?? '').replace(/^\//, ''),
      image: c.Image ?? '',
      status: c.State ?? c.Status ?? '',
      cpuPct: 0,
      memMb: 0,
      restarts: 0,
    }
    // a stopped container consumes nothing and inspecting every one of them on a host
    // with a long history of exited jobs is the cost this cap avoids
    if (base.status !== 'running' || index >= DOCKER_STAT_MAX) return base

    const [stats, detail] = await Promise.all([
      dockerGet(`/containers/${encodeURIComponent(c.Id)}/stats?stream=false&one-shot=true`).catch(() => null),
      dockerGet(`/containers/${encodeURIComponent(c.Id)}/json`).catch(() => null),
    ])

    if (stats) {
      base.cpuPct = containerCpuPct(c.Id, stats.cpu_stats, hostCores)
      base.memMb = containerMemMb(stats.memory_stats)
      const limit = Number(stats.memory_stats?.limit ?? 0)
      // docker reports the DAEMON's memory as the limit of an unconstrained container;
      // passing that on would draw every container as comfortably under a limit
      // nobody set
      if (Number.isFinite(limit) && limit > 0 && limit < hostMemBytes * 0.95) {
        base.memLimitMb = Math.round(limit / 1024 / 1024)
      }
    }
    if (detail) {
      const restarts = Number(detail.RestartCount ?? 0)
      if (Number.isFinite(restarts) && restarts > 0) base.restarts = restarts
      const startedAt = detail.State?.StartedAt
      // docker writes the zero time for a container that has never run
      if (typeof startedAt === 'string' && !startedAt.startsWith('0001-')) base.startedAt = startedAt
      const health = detail.State?.Health?.Status
      if (typeof health === 'string' && health) base.health = health
    }
    return base
  })
}

// ---- agent-side guards (PLAN_2 P6 acceptance) ---------------------------------------
//
// The plane already enforces a per-node allowlist. These re-check it HERE because a
// compromised or buggy plane must not be able to hand this process an arbitrary path
// or a shell body: "refused server-side *and* agent-side" is the acceptance criterion,
// and one of the two checks being redundant is the point.

const ALLOWED_PATHS = (CONFIG.allowedPaths?.length ? CONFIG.allowedPaths : (process.env.IBRAHIM_ALLOWED_PATHS ?? '').split(':'))
  .map((p) => String(p).trim().replace(/\/+$/, ''))
  .filter(Boolean)
const SCRIPTS_ENABLED = pickFlag(CONFIG.allowScript, 'IBRAHIM_ALLOW_SCRIPT')
// A browser pty is a root shell by another name, so it carries the same host-local
// opt-in as run-script — the plane's allowlist is not the only thing in the way.
const TERMINAL_ENABLED = pickFlag(CONFIG.allowTerminal, 'IBRAHIM_ALLOW_TERMINAL')
const FILE_READ_CAP = Number(pick(CONFIG.fileMaxBytes, 'IBRAHIM_FILE_MAX_BYTES', 10_000_000))
const FETCH_RETRIES = Number(pick(CONFIG.fetchRetries, 'IBRAHIM_FETCH_RETRIES', 5))

/** `/srv/app` allows `/srv/app` and `/srv/app/...`, never `/srv/apples`. */
function pathAllowed(target) {
  if (typeof target !== 'string' || !target.startsWith('/')) return false
  if (target.split('/').includes('..')) return false
  return ALLOWED_PATHS.some((prefix) => target === prefix || target.startsWith(`${prefix}/`))
}

// ---- log-stream commands ------------------------------------------------------------

async function streamLogs(cmd, token) {
  const buf = []
  let bin, args
  if (cmd.container) {
    bin = 'docker'
    args = ['logs', '--tail', '200', '-f', cmd.container]
  } else if (cmd.unit) {
    bin = 'journalctl'
    args = ['-u', cmd.unit, '-n', '200', '-f', '--no-pager']
  } else {
    return
  }
  const child = spawn(bin, args)
  const flush = async (eof) => {
    if (buf.length === 0 && !eof) return
    const lines = buf.splice(0, buf.length)
    await postJson('/infra/agent/logs', { requestId: cmd.requestId, lines, eof: Boolean(eof) }, token).catch(() => {})
  }
  const onData = (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) if (line) buf.push(line)
    if (buf.length >= 50) void flush(false)
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const ticker = setInterval(() => void flush(false), 1000)
  // cap a single log stream so a "-f" follow can't run forever
  const cap = setTimeout(() => child.kill(), 60_000)
  child.on('error', () => void flush(true))
  child.on('close', () => {
    clearInterval(ticker)
    clearTimeout(cap)
    void flush(true)
  })
}

// ---- command protocol v2 (PLAN_2 §3) ------------------------------------------------

// Byte-identical mirror of canonicalJson() in src/modules/infra/protocol.ts. If the two
// ever diverge every signature fails closed — which is the safe direction, but it also
// bricks actuation, so change both sides together.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

let publicKeyPem = null

async function loadPublicKey(token, force = false) {
  if (publicKeyPem && !force) return publicKeyPem
  const res = await getJson('/infra/agent/pubkey', token)
  publicKeyPem = res.publicKey ?? null
  return publicKeyPem
}

function verifyEnvelope(cmd, pem) {
  if (!pem || typeof cmd.signature !== 'string' || !cmd.signature.startsWith('ed25519:')) return false
  // strip the signature and the v1 compatibility fields the plane adds for old agents —
  // they are not part of what was signed
  const { signature, type, requestId, container, unit, ...payload } = cmd
  try {
    return edVerify(
      null,
      Buffer.from(canonicalJson(payload), 'utf8'),
      createPublicKey(pem),
      Buffer.from(signature.slice('ed25519:'.length), 'base64url'),
    )
  } catch {
    return false
  }
}

/** Bounded id cache: a re-delivered command must not run twice (at-least-once transport). */
const seen = new Set()
function alreadyHandled(id) {
  if (seen.has(id)) return true
  seen.add(id)
  if (seen.size > 5000) for (const old of seen) { seen.delete(old); if (seen.size <= 4000) break }
  return false
}

/** Result over the socket when it is up, HTTP otherwise. Both paths are idempotent. */
function postResult(commandId, token, result, socket) {
  const body = { agentVersion: AGENT_VERSION, ...result }
  if (socket?.ready) {
    try {
      socket.ws.send(JSON.stringify({ type: 'result', commandId, result: body }))
      return Promise.resolve()
    } catch {
      /* socket died between the check and the write — fall through to HTTP */
    }
  }
  return postJson(`/infra/agent/commands/${commandId}/result`, body, token).catch((err) =>
    console.error(`result post failed for ${commandId}:`, err.message),
  )
}

/** Run a binary with a wall-clock cap; never throws. */
function run(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(bin, args)
    } catch (err) {
      resolve({ exitCode: null, stdout: '', stderr: err.message, durationMs: 0, spawnFailed: true })
      return
    }
    const kill = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (err) => {
      clearTimeout(kill)
      resolve({ exitCode: null, stdout, stderr: err.message, durationMs: Date.now() - started, spawnFailed: true })
    })
    child.on('close', (code) => {
      clearTimeout(kill)
      resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started, spawnFailed: false })
    })
  })
}

async function handleCommand(cmd, token, socket) {
  const action = cmd.action ?? (cmd.type === 'logs' ? 'logs' : null)
  if (!action) return

  // signature → expiry → idempotency, in that order: an unsigned command is not
  // trusted enough to be worth reporting a detailed reason for
  const pem = await loadPublicKey(token).catch(() => null)
  let ok = verifyEnvelope(cmd, pem)
  if (!ok && pem) {
    // key rotation on the plane: refetch once before refusing
    ok = verifyEnvelope(cmd, await loadPublicKey(token, true).catch(() => null))
  }
  if (!ok) {
    console.error(`refusing unsigned/invalid command ${cmd.id ?? '<no id>'}`)
    if (cmd.id) await postResult(cmd.id, token, { status: 'rejected', stderr: 'signature verification failed' }, socket)
    return
  }
  if (cmd.expiresAt && Date.parse(cmd.expiresAt) < Date.now()) {
    await postResult(cmd.id, token, { status: 'rejected', stderr: 'command expired' }, socket)
    return
  }
  if (alreadyHandled(cmd.id)) return

  const timeoutMs = Number(cmd.timeoutMs) > 0 ? Number(cmd.timeoutMs) : 30_000

  if (action === 'logs') {
    // streaming: lines go to /infra/agent/logs, and the plane settles the command
    // at dispatch — no result POST here
    await streamLogs({ requestId: cmd.requestId ?? cmd.params?.requestId, container: cmd.container ?? cmd.params?.container, unit: cmd.unit ?? cmd.params?.unit }, token)
    return
  }

  if (action === 'telemetry-apply') {
    // PLAN_7 T1: the command is a nudge, not a payload — the agent re-fetches the
    // config over its OWN authenticated channel rather than trusting a config that
    // arrived inside a command
    const result = await reconcileCollectors(token, { force: true })
      .then(() => ({ status: 'ok', stdout: `collector config reconciled (requested v${cmd.params?.version ?? '?'})` }))
      .catch((err) => ({ status: 'failed', stderr: clip(err.message) }))
    await postResult(cmd.id, token, result, socket)
    return
  }

  const result =
    action === 'terminal-open'
      ? await openTerminal(cmd, socket)
      : await executeAction(action, cmd.params ?? {}, timeoutMs)
  await postResult(cmd.id, token, result, socket)
}

// ---- action set (PLAN_2 §3.4) --------------------------------------------------------

const CAP = 200_000
const clip = (s) => (typeof s === 'string' ? s.slice(0, CAP) : '')

/** Spawn outcome → command result. A non-zero exit is a failure unless told otherwise. */
function fromRun(res, { okOnNonZero = false } = {}) {
  if (res.spawnFailed) {
    return { status: 'failed', exitCode: res.exitCode, stderr: clip(res.stderr), durationMs: res.durationMs }
  }
  return {
    status: okOnNonZero || res.exitCode === 0 ? 'ok' : 'failed',
    exitCode: res.exitCode,
    stdout: clip(res.stdout.trim()),
    stderr: clip(res.stderr.trim()),
    durationMs: res.durationMs,
  }
}

const rejected = (why) => ({ status: 'rejected', stderr: why })

/** Run a script body by piping it to the shell's stdin — never as an argv fragment. */
/**
 * PowerShell script body over stdin rather than `-Command "<body>"`: an argument-quoted
 * script has to survive two levels of escaping, and every quoting bug there is a
 * silently different script than the one the operator wrote.
 */
function runPowerShell(body, cwd, timeoutMs) {
  return runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
    body,
    cwd,
    timeoutMs,
  )
}

/** A service name reaching a PowerShell string — quotes closed, nothing else allowed. */
const winService = (value) => String(value ?? '').replace(/[^A-Za-z0-9._ -]/g, '')

/** Spawn `bin`, feed `body` on stdin, capture both streams. The shape `fromRun` expects. */
function runProcess(bin, args, body, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(bin, args, { cwd: cwd || undefined })
    } catch (err) {
      resolve({ exitCode: null, stdout: '', stderr: err.message, durationMs: 0, spawnFailed: true })
      return
    }
    const kill = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (err) => {
      clearTimeout(kill)
      resolve({ exitCode: null, stdout, stderr: err.message, durationMs: Date.now() - started, spawnFailed: true })
    })
    child.on('close', (code) => {
      clearTimeout(kill)
      resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started, spawnFailed: false })
    })
    child.stdin.end(body)
  })
}

const runScript = (shell, body, cwd, timeoutMs) => runProcess(shell, ['-s'], body, cwd, timeoutMs)

async function dockerAction(container, verb, timeoutMs) {
  const started = Date.now()
  const res = await dockerPost(`/containers/${encodeURIComponent(container)}/${verb}?t=${Math.ceil(timeoutMs / 1000)}`)
  const ok = res.status >= 200 && res.status < 300
  return {
    status: ok ? 'ok' : 'failed',
    exitCode: ok ? 0 : 1,
    stdout: ok ? `${verb} ${container}` : '',
    stderr: ok ? '' : clip(res.body || `docker returned ${res.status}`),
    durationMs: Date.now() - started,
  }
}

/**
 * One-off collectors (§3.5). Output is a JSON document in stdout — the plane stores
 * it on the command result and summarises it onto the node row, so a collector that
 * is missing on this host reports `{ error }` rather than failing the whole command.
 */
async function collect(names, timeoutMs) {
  const started = Date.now()
  const out = {}
  const budget = Math.max(2000, Math.floor(timeoutMs / Math.max(1, names.length)))
  const tryRun = async (bin, args) => {
    const res = await run(bin, args, budget)
    if (res.spawnFailed) return { error: res.stderr }
    // stderr is kept: a collector that ran but produced nothing must be able to
    // say why, or "no output" is indistinguishable from "no such flag on this host"
    return { exitCode: res.exitCode, stdout: clip(res.stdout), stderr: clip(res.stderr.trim()) }
  }
  for (const name of names) {
    switch (name) {
      case 'services':
        out.services = await tryRun('systemctl', ['list-units', '--type=service', '--all', '--no-pager', '--plain', '--no-legend'])
        break
      case 'processes':
        out.processes = await tryRun('ps', ['-eo', 'pid,comm,pcpu,pmem,rss', '--sort=-pcpu'])
        break
      case 'pm2':
        out.pm2 = await tryRun('pm2', ['jlist'])
        break
      case 'updates':
        // apt first, then the rpm world; neither present is a fact, not an error
        out.updates = await tryRun('sh', ['-c', 'apt-get -s upgrade 2>/dev/null || dnf check-update 2>/dev/null || yum check-update 2>/dev/null'])
        break
      case 'temps':
        out.temps = await tryRun('sh', ['-c', 'for f in /sys/class/thermal/thermal_zone*/temp; do [ -r "$f" ] && echo "$f $(cat "$f")"; done'])
        break
      case 'ssl': {
        // certificate expiry for whatever the operator allowlisted — no network probing
        const certs = ALLOWED_PATHS.filter((p) => /\.(pem|crt|cer)$/.test(p))
        out.ssl = certs.length
          ? await tryRun('sh', ['-c', certs.map((p) => `echo "${p}"; openssl x509 -enddate -noout -in "${p}" 2>&1`).join('; ')])
          : { error: 'no certificate paths in IBRAHIM_ALLOWED_PATHS' }
        break
      }
      default:
        out[name] = { error: 'unknown collector' }
    }
  }
  return { status: 'ok', exitCode: 0, stdout: clip(JSON.stringify(out)), durationMs: Date.now() - started }
}

async function executeAction(action, params, timeoutMs) {
  switch (action) {
    // systemd. `is-active` exits non-zero for an inactive unit — that is a valid
    // answer, not a command failure, so the status stays `ok` and the caller reads stdout.
    case 'service-status':
      return IS_WINDOWS
        ? fromRun(await run('sc.exe', ['query', String(params.service ?? '')], timeoutMs), { okOnNonZero: true })
        : fromRun(await run('systemctl', ['is-active', String(params.service ?? '')], timeoutMs), { okOnNonZero: true })
    case 'restart-service':
      return IS_WINDOWS
        ? fromRun(await runPowerShell(`Restart-Service -Name '${winService(params.service)}' -Force`, '', timeoutMs))
        : fromRun(await run('systemctl', ['restart', String(params.service ?? '')], timeoutMs))
    case 'stop-service':
      return IS_WINDOWS
        ? fromRun(await run('sc.exe', ['stop', String(params.service ?? '')], timeoutMs))
        : fromRun(await run('systemctl', ['stop', String(params.service ?? '')], timeoutMs))
    case 'start-service':
      return IS_WINDOWS
        ? fromRun(await run('sc.exe', ['start', String(params.service ?? '')], timeoutMs))
        : fromRun(await run('systemctl', ['start', String(params.service ?? '')], timeoutMs))

    case 'docker-restart':
      return dockerAction(String(params.container ?? ''), 'restart', timeoutMs)
    case 'docker-stop':
      return dockerAction(String(params.container ?? ''), 'stop', timeoutMs)
    case 'docker-start':
      return dockerAction(String(params.container ?? ''), 'start', timeoutMs)

    case 'pm2-restart':
      return fromRun(await run('pm2', ['restart', String(params.process ?? '')], timeoutMs))
    case 'pm2-stop':
      return fromRun(await run('pm2', ['stop', String(params.process ?? '')], timeoutMs))

    case 'run-script': {
      // RCE, off unless the host operator opted in — the plane's allowlist is not
      // the only thing standing between a signed envelope and a root shell (§6.6)
      if (!SCRIPTS_ENABLED) return rejected('run-script disabled on this host (set IBRAHIM_ALLOW_SCRIPT=1)')
      const cwd = params.cwd ? String(params.cwd) : ''
      if (cwd && !pathAllowed(cwd)) return rejected(`cwd "${cwd}" is not in the agent path allowlist`)
      const shell = params.shell === 'sh' ? 'sh' : 'bash'
      return fromRun(await runScript(shell, String(params.script ?? ''), cwd, timeoutMs))
    }
    case 'run-powershell': {
      // PLAN_7 T5. Same double gate as run-script: signed envelope from the plane AND
      // a host-local opt-in, because either alone reaching a SYSTEM shell is one
      // compromise away from the whole host.
      if (!IS_WINDOWS) return rejected(`run-powershell needs Windows; this host is ${process.platform}`)
      if (!SCRIPTS_ENABLED) return rejected('run-powershell disabled on this host (set IBRAHIM_ALLOW_SCRIPT=1)')
      const cwd = params.cwd ? String(params.cwd) : ''
      if (cwd && !pathAllowed(cwd)) return rejected(`cwd "${cwd}" is not in the agent path allowlist`)
      return fromRun(await runPowerShell(String(params.script ?? ''), cwd, timeoutMs))
    }

    case 'file-list': {
      const dir = String(params.path ?? '')
      if (!pathAllowed(dir)) return rejected(`path "${dir}" is not in the agent path allowlist`)
      const started = Date.now()
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        const items = []
        for (const entry of entries.slice(0, 2000)) {
          const info = await stat(`${dir}/${entry.name}`).catch(() => null)
          items.push({
            name: entry.name,
            type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file',
            size: info?.size ?? null,
            modifiedAt: info ? new Date(info.mtimeMs).toISOString() : null,
            mode: info ? (info.mode & 0o777).toString(8) : null,
          })
        }
        return {
          status: 'ok',
          exitCode: 0,
          stdout: clip(JSON.stringify({ path: dir, truncated: entries.length > items.length, items })),
          durationMs: Date.now() - started,
        }
      } catch (err) {
        return { status: 'failed', exitCode: 1, stderr: clip(err.message), durationMs: Date.now() - started }
      }
    }
    case 'file-read': {
      const target = String(params.path ?? '')
      if (!pathAllowed(target)) return rejected(`path "${target}" is not in the agent path allowlist`)
      const started = Date.now()
      const max = Math.min(Number(params.maxBytes ?? 1_000_000), FILE_READ_CAP)
      try {
        const buf = await readFile(target)
        // text, not base64: this path serves configs and logs, and a base64 body would
        // defeat every `verify` expectation. Binary transfer is P6's presigned-S3 path.
        return {
          status: 'ok',
          exitCode: 0,
          stdout: clip(buf.subarray(0, max).toString('utf8')),
          stderr: buf.length > max ? `truncated at ${max} of ${buf.length} bytes` : '',
          durationMs: Date.now() - started,
        }
      } catch (err) {
        return { status: 'failed', exitCode: 1, stderr: clip(err.message), durationMs: Date.now() - started }
      }
    }
    case 'file-write': {
      const target = String(params.path ?? '')
      if (!pathAllowed(target)) return rejected(`path "${target}" is not in the agent path allowlist`)
      const started = Date.now()
      try {
        const buf = Buffer.from(String(params.contentBase64 ?? ''), 'base64')
        await writeFile(target, buf)
        if (params.mode) await chmod(target, parseInt(String(params.mode), 8))
        return { status: 'ok', exitCode: 0, stdout: `wrote ${buf.length} bytes`, durationMs: Date.now() - started }
      } catch (err) {
        return { status: 'failed', exitCode: 1, stderr: clip(err.message), durationMs: Date.now() - started }
      }
    }
    case 'file-delete': {
      const target = String(params.path ?? '')
      if (!pathAllowed(target)) return rejected(`path "${target}" is not in the agent path allowlist`)
      const started = Date.now()
      try {
        await unlink(target)
        return { status: 'ok', exitCode: 0, stdout: `deleted ${target}`, durationMs: Date.now() - started }
      } catch (err) {
        return { status: 'failed', exitCode: 1, stderr: clip(err.message), durationMs: Date.now() - started }
      }
    }

    case 'file-fetch': {
      const target = String(params.path ?? '')
      if (!pathAllowed(target)) return rejected(`path "${target}" is not in the agent path allowlist`)
      return fileFetch(target, params)
    }
    case 'file-push': {
      const target = String(params.path ?? '')
      if (!pathAllowed(target)) return rejected(`path "${target}" is not in the agent path allowlist`)
      return filePush(target, params)
    }

    case 'terminal-open':
      // handled in handleCommand: a pty needs the live socket to stream on, and
      // executeAction has no socket handle by design (it is the testable surface)
      return rejected('terminal-open requires the agent socket')

    case 'reboot': {
      const delay = Math.max(0, Number(params.delaySeconds ?? 0))
      if (IS_WINDOWS) {
        // `shutdown /t` takes seconds directly and returns immediately, same as the
        // POSIX path: answer before the host goes down or the command ages into timeout
        return fromRun(await run('shutdown.exe', ['/r', '/t', String(delay)], Math.min(timeoutMs, 10_000)))
      }
      // Answer BEFORE the host goes down: `shutdown` returns immediately and the
      // reboot lands `delay` later, so the plane records `ok` instead of aging the
      // command into `timeout` when the socket dies mid-flight.
      const res = await run('shutdown', ['-r', delay === 0 ? 'now' : `+${Math.ceil(delay / 60)}`], Math.min(timeoutMs, 10_000))
      return fromRun(res)
    }

    case 'collect': {
      const names = Array.isArray(params.collectors) ? params.collectors : []
      return names.length ? collect(names, timeoutMs) : rejected('collect requires a non-empty collectors list')
    }

    default:
      return rejected(`action "${action}" not implemented by agent ${AGENT_VERSION}`)
  }
}

// ---- bulk transfer (PLAN_2 P6) -------------------------------------------------------
//
// The plane hands over a presigned URL and the bytes go straight between this host
// and object storage — a 1 GB artefact never sits in a control-plane request buffer.
//
// A fetch resumes: partial bytes land in `<path>.ibrahim-part`, and a retry asks for
// `Range: bytes=<have>-`. That is what makes "resumes after a network drop" true at
// the host leg; the browser leg resumes by re-PUTting the S3 parts it lost.

const partPath = (target) => `${target}.ibrahim-part`

async function sizeOf(file) {
  const info = await stat(file).catch(() => null)
  return info ? info.size : 0
}

function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (c) => hash.update(c))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function fileFetch(target, params) {
  const started = Date.now()
  const url = String(params.url ?? '')
  const max = Number(params.maxBytes ?? 0)
  const tmp = partPath(target)
  let attempt = 0
  let lastError = ''

  for (; attempt <= FETCH_RETRIES; attempt += 1) {
    const have = await sizeOf(tmp)
    try {
      const res = await fetch(url, have > 0 ? { headers: { range: `bytes=${have}-` } } : {})
      // a server that ignores Range restarts the object: drop what we have rather
      // than appending a second copy of the first byte onward
      const resuming = have > 0 && res.status === 206
      if (have > 0 && !resuming) await unlink(tmp).catch(() => {})
      if (!res.ok || !res.body) {
        lastError = `storage returned ${res.status}`
        continue
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp, { flags: resuming ? 'a' : 'w' }))
      const size = await sizeOf(tmp)
      if (max && size > max) {
        await unlink(tmp).catch(() => {})
        return { status: 'failed', exitCode: 1, stderr: `object is ${size} bytes, over the ${max} byte cap`, durationMs: Date.now() - started }
      }
      if (params.sha256) {
        const digest = await sha256Of(tmp)
        if (digest !== String(params.sha256)) {
          // a resumed download that interleaved two objects must fail loudly here,
          // not become a quietly corrupt artefact in the deploy path
          await unlink(tmp).catch(() => {})
          return { status: 'failed', exitCode: 1, stderr: `checksum mismatch: got ${digest}`, durationMs: Date.now() - started }
        }
      }
      // rename last: the target path is either the old file or the complete new one,
      // never a half-written file another process could pick up
      await rename(tmp, target)
      if (params.mode) await chmod(target, parseInt(String(params.mode), 8))
      return {
        status: 'ok',
        exitCode: 0,
        stdout: `fetched ${size} bytes to ${target}${attempt > 0 ? ` (resumed ${attempt}x)` : ''}`,
        durationMs: Date.now() - started,
      }
    } catch (err) {
      lastError = err.message
    }
  }
  return { status: 'failed', exitCode: 1, stderr: clip(`fetch failed after ${attempt} attempts: ${lastError}`), durationMs: Date.now() - started }
}

async function filePush(target, params) {
  const started = Date.now()
  const url = String(params.url ?? '')
  const max = Number(params.maxBytes ?? 0)
  try {
    const size = await sizeOf(target)
    if (size === 0) return { status: 'failed', exitCode: 1, stderr: `${target} is missing or empty`, durationMs: Date.now() - started }
    if (max && size > max) {
      return { status: 'failed', exitCode: 1, stderr: `file is ${size} bytes, over the ${max} byte cap`, durationMs: Date.now() - started }
    }
    const res = await fetch(url, {
      method: 'PUT',
      // stream it: buffering the file to send it would put the whole artefact in
      // this process's heap, on a host that is often the one under pressure
      body: Readable.toWeb(createReadStream(target)),
      duplex: 'half',
      headers: { 'content-length': String(size) },
    })
    if (!res.ok) {
      return { status: 'failed', exitCode: 1, stderr: clip(`storage returned ${res.status}`), durationMs: Date.now() - started }
    }
    return { status: 'ok', exitCode: 0, stdout: `pushed ${size} bytes from ${target}`, durationMs: Date.now() - started }
  } catch (err) {
    return { status: 'failed', exitCode: 1, stderr: clip(err.message), durationMs: Date.now() - started }
  }
}

// ---- browser pty (PLAN_2 P6) ---------------------------------------------------------
//
// Two back-ends, best first:
//
//   node-pty  used when the host happens to have it installed. A genuine pty with
//             TIOCSWINSZ, so a browser resize reflows the running program.
//   script    util-linux `script -qfc <shell> /dev/null` — a real pty with no native
//             dependency, which is why the agent can still ship as one file. What it
//             costs, stated plainly: no TIOCSWINSZ, so a resize is applied to the
//             environment for the next process and does not reflow the running one.
//
// The browser is a terminal emulator (xterm.js), so TERM advertises 256 colour and
// full-screen programs work over either back-end.
//
// Authorisation happens ONCE, on the signed `terminal-open` envelope. The keystrokes
// after it are session-scoped frames, not individually signed — see terminal.ts for
// why signing each one would buy nothing.

const terminals = new Map()

/** node-pty if the host has it, else null. Resolved once, never installed by us. */
let ptyModule
async function loadPty() {
  if (ptyModule !== undefined) return ptyModule
  try {
    ptyModule = (await import('node-pty')).default ?? (await import('node-pty'))
  } catch {
    ptyModule = null // absent is the normal case — `script` covers it
  }
  return ptyModule
}
// warm the probe so the first terminal-open does not pay for it
void loadPty()

async function openTerminal(cmd, socket) {
  const params = cmd.params ?? {}
  const sessionId = String(params.sessionId ?? '')
  if (!TERMINAL_ENABLED) return rejected('terminal disabled on this host (set IBRAHIM_ALLOW_TERMINAL=1)')
  if (!sessionId) return rejected('terminal-open requires a sessionId')
  if (!socket?.ready) return rejected('terminal needs the agent socket; this agent is on the HTTP poll fallback')
  if (terminals.has(sessionId)) return rejected('session already open')

  const shell = params.shell === 'sh' ? 'sh' : 'bash'
  const send = (frame) => {
    try {
      socket.ws.send(JSON.stringify({ type: 'terminal', sessionId, ...frame }))
    } catch {
      /* socket died — the close handler below cleans the pty up */
    }
  }
  const cols = Number(params.cols) > 0 ? Math.floor(Number(params.cols)) : 80
  const rows = Number(params.rows) > 0 ? Math.floor(Number(params.rows)) : 24
  const env = { ...process.env, TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) }
  const pty = await loadPty()

  let session
  try {
    if (pty) {
      const proc = pty.spawn(shell, [], { name: 'xterm-256color', cols, rows, env, cwd: process.env.HOME })
      session = { kind: 'pty', proc }
      proc.onData((data) => send({ op: 'data', data }))
      proc.onExit(({ exitCode }) => {
        terminals.delete(sessionId)
        send({ op: 'exit', code: exitCode })
      })
    } else {
      const proc = spawn('script', ['-qfc', shell, '/dev/null'], { env })
      session = { kind: 'script', proc }
      proc.stdout.on('data', (c) => send({ op: 'data', data: c.toString('utf8') }))
      proc.stderr.on('data', (c) => send({ op: 'data', data: c.toString('utf8') }))
      proc.on('error', (err) => send({ op: 'data', data: `\r\n[agent] ${err.message}\r\n` }))
      proc.on('close', (code) => {
        terminals.delete(sessionId)
        send({ op: 'exit', code })
      })
    }
  } catch (err) {
    return { status: 'failed', exitCode: 1, stderr: `pty spawn failed: ${err.message}` }
  }
  terminals.set(sessionId, session)
  // the command settles as soon as the pty is up: its lifetime is the session's,
  // not the command's, and leaving it `dispatched` would age it into `timeout`
  return { status: 'ok', exitCode: 0, stdout: `pty open for ${sessionId} (${session.kind})` }
}

/** Plane → pty: stdin, resize (real on node-pty, ignored on `script`), close. */
function handleTerminalFrame(frame) {
  const session = terminals.get(String(frame.sessionId ?? ''))
  if (!session) return
  if (frame.op === 'stdin' && typeof frame.data === 'string') {
    if (session.kind === 'pty') session.proc.write(frame.data)
    else session.proc.stdin.write(frame.data)
    return
  }
  if (frame.op === 'resize' && session.kind === 'pty') {
    const cols = Number(frame.cols)
    const rows = Number(frame.rows)
    if (cols > 0 && rows > 0) {
      try {
        session.proc.resize(Math.floor(cols), Math.floor(rows))
      } catch {
        /* pty already gone — the exit handler cleans up */
      }
    }
    return
  }
  if (frame.op === 'close') {
    try {
      session.proc.kill('SIGHUP')
    } catch {
      /* already dead */
    }
    terminals.delete(String(frame.sessionId))
  }
}

// ---- collector supervisor (PLAN_7 T1) -------------------------------------------------
//
// Division of labour, and the reason this file does not grow a log tailer:
//   this agent           enrollment, identity, signed commands, terminal, files, metrics
//   fluent-bit / otelcol tailing, journald, docker logs, OTLP receive, batching, retry,
//                        disk buffering — years of other people's bug fixes
//   this section         render-fetch, validate, start, restart, roll back, report
//
// Every failure here is contained: a collector that will not validate leaves the
// last-good config running, a collector that will not start is reported as
// `running: false` with its error, and neither costs the control plane anything.

const COLLECTORS_ENABLED = CONFIG.collectorsEnabled ?? process.env.IBRAHIM_COLLECTORS !== '0'
const COLLECTOR_DIR = CONFIG.collectorDir ?? process.env.IBRAHIM_COLLECTOR_DIR ?? null

/** Where a rendered file goes, how it is checked, and how it is run. */
const COLLECTOR_SPECS = {
  fluentbit: {
    file: 'fluent-bit.conf',
    bin: () => resolveBinary(CONFIG.fluentbitBin ?? process.env.IBRAHIM_FLUENTBIT_BIN, 'fluent-bit'),
    validateArgs: (path) => ['--dry-run', '-c', path],
    runArgs: (path) => ['-c', path],
    /** built-in HTTP monitoring endpoint enabled by the rendered [SERVICE] block */
    metricsPort: 2020,
  },
  otelcol: {
    file: 'otelcol.yaml',
    bin: () => resolveBinary(CONFIG.otelcolBin ?? process.env.IBRAHIM_OTELCOL_BIN, 'otelcol'),
    validateArgs: (path) => ['validate', '--config', path],
    runArgs: (path) => ['--config', path],
    metricsPort: 8888,
  },
}

/** name → { child, pid, running, restarts, configVersion, configHash, lastError, stopping } */
const collectorState = new Map()

const stateOf = (name) => {
  let s = collectorState.get(name)
  if (!s) {
    s = { child: null, pid: null, running: false, restarts: 0, configVersion: null, configHash: null, lastError: null, stopping: false, tail: '' }
    collectorState.set(name, s)
  }
  return s
}

/**
 * An explicit path wins; otherwise COLLECTOR_DIR, otherwise the bare name so PATH
 * resolves it. Returning the bare name rather than probing the filesystem keeps the
 * "not installed" failure where it belongs — in the spawn, with a real error message.
 */
function resolveBinary(explicit, name) {
  if (explicit) return explicit
  if (COLLECTOR_DIR) return `${COLLECTOR_DIR.replace(/\/$/, '')}/${name}`
  return name
}

/** Localhost text GET for the collectors' own metrics endpoints. Never throws. */
function localGet(port, path, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve(res.statusCode === 200 ? body : null))
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.end()
  })
}

/** Recursive byte count under a directory, bounded so a runaway buffer cannot hang the heartbeat. */
async function dirBytes(dir, budget = 5000) {
  let total = 0
  let seen = 0
  const walk = async (current) => {
    if (seen >= budget) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (seen++ >= budget) return
      const full = `${current}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full)
      } else {
        const info = await stat(full).catch(() => null)
        if (info) total += info.size
      }
    }
  }
  await walk(dir)
  return total
}

// ---- process supervision ------------------------------------------------------------------

function stopCollector(name) {
  const st = stateOf(name)
  if (!st.child) return
  st.stopping = true
  try {
    st.child.kill('SIGTERM')
  } catch {
    /* already gone */
  }
  st.child = null
  st.pid = null
  st.running = false
}

/**
 * Start (or restart) one collector. Exit handling deliberately does NOT retry in a
 * tight loop: a config that crashes on start would otherwise burn the host's CPU
 * forever. The restart is delayed and capped, and every attempt is counted so the
 * node drawer shows a flapping collector for what it is.
 */
function startCollector(name, configPath, version, hash) {
  const spec = COLLECTOR_SPECS[name]
  const st = stateOf(name)
  stopCollector(name)
  st.stopping = false

  let child
  try {
    child = spawn(spec.bin(), spec.runArgs(configPath), {
      stdio: ['ignore', 'pipe', 'pipe'],
      // the agent token reaches the collector ONLY through the environment; the
      // rendered config references ${IBRAHIM_AGENT_TOKEN} and never holds the value
      env: { ...process.env, IBRAHIM_AGENT_TOKEN: AGENT_TOKEN_FOR_COLLECTORS ?? '' },
    })
  } catch (err) {
    st.lastError = `spawn failed: ${err.message}`
    st.running = false
    return
  }

  st.child = child
  st.pid = child.pid ?? null
  st.running = true
  st.configVersion = version
  st.configHash = hash
  st.lastError = null

  const remember = (chunk) => {
    // keep only the tail: a collector's stderr is unbounded and the report field is not
    st.tail = (st.tail + chunk).slice(-2000)
  }
  child.stdout.on('data', remember)
  child.stderr.on('data', remember)
  child.on('error', (err) => {
    st.lastError = err.message
    st.running = false
  })
  child.on('exit', (code, signal) => {
    st.running = false
    st.child = null
    st.pid = null
    if (st.stopping) return
    st.lastError = `exited (${signal ?? code})${st.tail ? `: ${st.tail.trim().slice(-500)}` : ''}`
    st.restarts += 1
    const delay = Math.min(60_000, 2000 * 2 ** Math.min(st.restarts, 5))
    console.error(`collector ${name} ${st.lastError} — restarting in ${Math.round(delay / 1000)}s`)
    setTimeout(() => {
      if (!st.stopping) startCollector(name, configPath, version, hash)
    }, delay)
  })
  console.log(`collector ${name} started (pid ${st.pid}, config v${version})`)
}

// ---- reconcile ------------------------------------------------------------------------------

/** Agent token handed to the collectors' environment; set once the state file is loaded. */
let AGENT_TOKEN_FOR_COLLECTORS = null

/** hash of the bundle currently on disk and running — the "do I need to act?" test */
let appliedBundleHash = null

/** buffer root, taken from the plane's config so both sides agree on where chunks live */
let collectorStateDir = '/var/lib/ibrahim/collectors'

/**
 * Write, validate, apply. A file that fails validation is discarded and the previously
 * applied one keeps running (PLAN_7 §36): the config is staged as `<name>.new`,
 * checked there, and only promoted on success — so a bad push costs a reported error,
 * never a dead data plane.
 */
async function applyCollectorConfig(desired) {
  const dir = String(desired.configDir ?? '/etc/ibrahim/collectors').replace(/\/$/, '')
  collectorStateDir = String(desired.stateDir ?? collectorStateDir).replace(/\/$/, '')
  await mkdir(dir, { recursive: true, mode: 0o750 })
  await mkdir(collectorStateDir, { recursive: true, mode: 0o750 })

  const files = desired.files ?? {}
  const wanted = new Map()
  for (const [name, spec] of Object.entries(COLLECTOR_SPECS)) {
    if (typeof files[spec.file] === 'string') wanted.set(name, files[spec.file])
  }

  // a source removed from the config removes its collector, rather than leaving an
  // orphan shipping from a file nobody asked for any more
  for (const name of Object.keys(COLLECTOR_SPECS)) {
    if (!wanted.has(name) && stateOf(name).child) {
      console.log(`collector ${name} no longer configured — stopping`)
      stopCollector(name)
      stateOf(name).configVersion = null
    }
  }

  for (const [name, contents] of wanted) {
    const spec = COLLECTOR_SPECS[name]
    const st = stateOf(name)
    const target = `${dir}/${spec.file}`
    const staged = `${target}.new`
    await writeFile(staged, contents, { mode: 0o640 })

    const check = await run(spec.bin(), spec.validateArgs(staged), 20_000)
    const output = `${check.stdout}${check.stderr}`
    // an older binary without a `validate` subcommand must not be read as "invalid
    // config" — skip the check and let the start attempt be the verdict
    const unsupported = /unknown (command|flag)|invalid argument/i.test(output)
    if (check.spawnFailed) {
      st.lastError = `binary not found or not executable: ${spec.bin()} (${check.stderr.trim()})`
      st.running = false
      await unlink(staged).catch(() => {})
      continue
    }
    if (check.exitCode !== 0 && !unsupported) {
      st.lastError = `config v${desired.version} rejected: ${output.trim().slice(-500)}`
      console.error(`collector ${name} ${st.lastError} — keeping last-good config`)
      await unlink(staged).catch(() => {})
      continue
    }

    await rename(staged, target)
    startCollector(name, target, desired.version, desired.hash)
  }
}

/**
 * One reconcile pass: fetch desired state, act only if the hash moved. Called on every
 * heartbeat (cheap: one GET, one string compare) and immediately on a `telemetry-apply`
 * command, which is a latency optimisation rather than the delivery mechanism.
 */
async function reconcileCollectors(token, { force = false } = {}) {
  if (!COLLECTORS_ENABLED) return
  AGENT_TOKEN_FOR_COLLECTORS = token
  const desired = await getJson('/infra/agent/telemetry-config', token)
  if (!desired || typeof desired.hash !== 'string') return
  const nothingConfigured = !desired.files || Object.keys(desired.files).length === 0

  if (!force && desired.hash === appliedBundleHash) {
    // config is current; make sure a collector that died while we were not looking
    // (OOM killer, an operator's `pkill`) is not silently left down
    for (const [name, spec] of Object.entries(COLLECTOR_SPECS)) {
      const st = stateOf(name)
      if (!nothingConfigured && st.configVersion !== null && !st.running && !st.child) {
        startCollector(name, `${desired.configDir}/${spec.file}`, desired.version, desired.hash)
      }
    }
    return
  }

  console.log(`collector config v${desired.version} (${desired.hash.slice(0, 12)}) — applying`)
  await applyCollectorConfig(desired)
  appliedBundleHash = desired.hash
}

// ---- report ---------------------------------------------------------------------------------

/** Fluent Bit's monitoring API: sum the output plugin counters. */
async function fluentbitCounters(port) {
  const raw = await localGet(port, '/api/v1/metrics/')
  if (!raw) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  let shipped = 0
  let dropped = 0
  for (const out of Object.values(parsed.output ?? {})) {
    shipped += Number(out.proc_records ?? 0)
    dropped += Number(out.dropped_records ?? 0) + Number(out.retries_failed ?? 0)
  }
  return { recordsShipped: shipped, recordsDropped: dropped }
}

/** The collector's own Prometheus endpoint: sum sent / send-failed across all signals. */
async function otelcolCounters(port) {
  const raw = await localGet(port, '/metrics')
  if (!raw) return {}
  let shipped = 0
  let dropped = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('#')) continue
    const match = /^(otelcol_exporter_(?:sent|send_failed)_(?:spans|log_records|metric_points))(?:\{[^}]*\})?\s+([0-9.e+-]+)/.exec(line)
    if (!match) continue
    const value = Number(match[2])
    if (!Number.isFinite(value)) continue
    if (match[1].includes('send_failed')) dropped += value
    else shipped += value
  }
  return { recordsShipped: shipped, recordsDropped: dropped }
}

/**
 * The `collectors` block of the heartbeat (PLAN_7 §31). Everything is best-effort:
 * a collector whose metrics endpoint is unreachable reports null counters rather than
 * failing the heartbeat that carries the host's CPU and memory.
 */
async function collectorReports(stateDir) {
  if (!COLLECTORS_ENABLED) return undefined
  const reports = []
  for (const [name, spec] of Object.entries(COLLECTOR_SPECS)) {
    const st = stateOf(name)
    // never configured and never started — nothing to say about it
    if (st.configVersion === null && !st.lastError) continue
    const counters =
      st.running && spec.metricsPort
        ? await (name === 'fluentbit' ? fluentbitCounters(spec.metricsPort) : otelcolCounters(spec.metricsPort)).catch(() => ({}))
        : {}
    reports.push({
      name,
      running: Boolean(st.running),
      pid: st.pid,
      restarts: st.restarts,
      configVersion: st.configVersion,
      configHash: st.configHash,
      bufferBytes: await dirBytes(`${stateDir}/${name}`).catch(() => null),
      recordsShipped: counters.recordsShipped ?? null,
      recordsDropped: counters.recordsDropped ?? null,
      lastError: st.lastError,
    })
  }
  return reports.length ? reports : undefined
}

// ---- main loop ----------------------------------------------------------------------

async function loadState() {
  try {
    const state = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    if (state.agentToken) return state
    console.error(`state file ${STATE_FILE} has no agentToken — treating this as a first run`)
  } catch (err) {
    // An unreadable-but-present state file is NOT a first run: enrolling would consume
    // the join token and mint a token this process cannot persist, leaving the node
    // permanently unauthenticated. Only a genuinely absent file may fall through.
    if (err.code !== 'ENOENT') {
      throw new Error(
        `cannot read state file ${STATE_FILE}: ${err.message}. Refusing to re-enrol — ` +
          `fix the permissions (the file is 0600, so run as its owner) rather than burning the join token.`,
      )
    }
  }
  return null
}

const saveState = (state) => writeFile(STATE_FILE, JSON.stringify(state), { mode: 0o600 })

/**
 * Prove the state file is writable BEFORE the join token is spent. A join token is
 * single-use server-side: register, fail to persist, and the node's agent token is
 * rotated to a value that exists nowhere — recoverable only by minting a new join
 * token from the UI. Cheap check, expensive failure.
 */
async function assertStateWritable() {
  const probe = `${STATE_FILE}.probe`
  try {
    await writeFile(probe, '', { mode: 0o600 })
    await unlink(probe)
  } catch (err) {
    throw new Error(
      `state file ${STATE_FILE} is not writable (${err.message}). Not enrolling: the join ` +
        `token would be consumed and the agent token lost. Create the directory and run as a user that can write it.`,
    )
  }
}

/** Node client credential for the WSS channel — private half never leaves this host. */
function generateCredential() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

async function enroll() {
  const joinToken = JOIN_TOKEN
  if (!joinToken) throw new Error('no agent token on disk and no joinToken in CONFIG (or IBRAHIM_JOIN_TOKEN)')
  await assertStateWritable()
  const keys = generateCredential()
  const res = await postJson('/infra/agent/register', {
    joinToken,
    agentVersion: AGENT_VERSION,
    publicKey: keys.publicKey,
    // PLAN_7 T5: what this host is, reported once. The plane renders the collector
    // config for it — pod tailing + enrichment on kubernetes, the json-file driver on
    // docker, the Event Log on windows — so `helm install` ends with logs arriving
    // rather than with a form to fill in.
    platform: PLATFORM,
    ...(CLUSTER_NAME ? { clusterName: String(CLUSTER_NAME) } : {}),
    ...(ENVIRONMENT ? { environment: String(ENVIRONMENT) } : {}),
    resource: selfResource(),
  })
  if (res.clusterUnbound) {
    // logs still ship and still carry k8s.cluster.name; they just will not join to a
    // cluster page until a cluster of that name is registered (PLAN_5 K0)
    console.error(
      `cluster "${CLUSTER_NAME}" is not registered in Ibrahim — telemetry will ship, but it will not ` +
        `link to a cluster page until a cluster with exactly that name is connected`,
    )
  }
  console.log(`enrolled as ${PLATFORM}${CLUSTER_NAME ? ` in cluster ${CLUSTER_NAME}` : ''} (node ${res.nodeId})`)
  const state = {
    nodeId: res.nodeId,
    agentToken: res.agentToken,
    intervalSeconds: res.intervalSeconds ?? 15,
    privateKey: keys.privateKey,
    wsUrl: WS_URL ?? res.wsUrl ?? null,
    credentialExpiresAt: res.credential?.expiresAt ?? null,
  }
  await saveState(state)
  return state
}

/** Rotate the client credential well before expiry so the socket never fails closed. */
async function rotateCredentialIfDue(state) {
  if (!state.credentialExpiresAt) return
  const remaining = Date.parse(state.credentialExpiresAt) - Date.now()
  if (remaining > 24 * 3600_000) return
  const keys = generateCredential()
  const res = await postJson('/infra/agent/credential', { publicKey: keys.publicKey }, state.agentToken)
  state.privateKey = keys.privateKey
  state.credentialExpiresAt = res.expiresAt
  await saveState(state)
  console.log(`credential rotated, expires ${res.expiresAt}`)
}

// ---- WSS transport (PLAN_2 P1) -------------------------------------------------------

/**
 * Persistent socket. Returns a handle whose `ready` flag tells the metric loop whether
 * to publish over the socket or fall back to the HTTP ingest endpoint. Reconnects with
 * capped exponential backoff; the poll loop keeps running throughout, so a socket that
 * never comes up degrades to v1 latency instead of losing actuation.
 */
function connectSocket(state) {
  const handle = { ready: false, ws: null, close: () => {} }
  // say why, loudly: a silent fall back to poll costs the terminal and 15s actuation,
  // and the operator only finds out when a shell refuses to open
  if (WS_DISABLED) {
    console.error('agent socket disabled: IBRAHIM_NO_WS=1 — poll transport only, no terminal')
    return handle
  }
  if (!state.wsUrl) {
    console.error('agent socket unavailable: no wsUrl in state — set IBRAHIM_WS_URL, or re-enrol against a server whose PUBLIC_URL is reachable')
    return handle
  }
  if (typeof WebSocket === 'undefined') {
    console.error(`agent socket unavailable: no global WebSocket on node ${process.version} — needs node >= 22`)
    return handle
  }
  console.log(`agent socket connecting to ${state.wsUrl}`)

  let attempt = 0
  let stopped = false

  const open = () => {
    if (stopped) return
    let ws
    try {
      // undici's WebSocket accepts non-standard `headers`, so the agent token rides the
      // Authorization header and never lands in a URL or a proxy access log
      ws = new WebSocket(state.wsUrl, { headers: { authorization: `Bearer ${state.agentToken}` } })
    } catch (err) {
      console.error('ws connect failed:', err.message)
      retry()
      return
    }
    handle.ws = ws

    ws.addEventListener('message', (event) => {
      let frame
      try {
        frame = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
      } catch {
        return
      }
      if (frame.type === 'challenge') {
        const signature = edSign(null, Buffer.from(frame.nonce, 'utf8'), createPrivateKey(state.privateKey))
        ws.send(JSON.stringify({ type: 'auth', signature: signature.toString('base64url') }))
        return
      }
      if (frame.type === 'ready') {
        attempt = 0
        handle.ready = true
        if (frame.credentialExpiresAt) state.credentialExpiresAt = frame.credentialExpiresAt
        console.log('agent socket ready')
        return
      }
      if (frame.type === 'result-ack') return
      if (frame.type === 'terminal') {
        handleTerminalFrame(frame)
        return
      }
      // anything else with an action is a command envelope
      if (frame.action || frame.type === 'logs') {
        void handleCommand(frame, state.agentToken, handle).catch((err) =>
          console.error('command failed:', err.message),
        )
      }
    })
    ws.addEventListener('close', (event) => {
      handle.ready = false
      handle.ws = null
      if (!stopped) console.error(`agent socket closed (${event.code} ${event.reason || 'no reason'})`)
      retry()
    })
    ws.addEventListener('error', () => {
      /* close always follows; retry is scheduled there */
    })
  }

  const retry = () => {
    if (stopped) return
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5))
    setTimeout(open, delay)
  }

  handle.close = () => {
    stopped = true
    try {
      handle.ws?.close()
    } catch {
      /* already gone */
    }
  }
  open()
  return handle
}

async function main() {
  let state = (await loadState()) ?? (await enroll())
  // the enrol-time wsUrl is cached in the state file, so a server that moved (a new
  // tunnel, a new hostname) leaves every existing agent dialling a dead host forever.
  // An explicit env override wins over the cache, and is persisted so a restart without
  // it keeps the corrected value.
  if (WS_URL && state.wsUrl !== WS_URL) {
    state.wsUrl = WS_URL
    await saveState(state)
  }
  const interval = (state.intervalSeconds ?? 15) * 1000
  // a v1 state file has no keypair — mint one and register it so the socket can be used
  if (!state.privateKey) {
    const keys = generateCredential()
    const res = await postJson('/infra/agent/credential', { publicKey: keys.publicKey }, state.agentToken).catch(
      () => null,
    )
    if (res) {
      state.privateKey = keys.privateKey
      state.credentialExpiresAt = res.expiresAt
      await saveState(state)
    }
  }
  const socket = connectSocket(state)
  console.log(
    `ibrahim-agent ${AGENT_VERSION} node=${state.nodeId} api=${BASE} interval=${interval}ms transport=${socket.ws ? 'ws+poll' : 'poll'}`,
  )
  process.on('SIGTERM', () => {
    socket.close()
    for (const name of Object.keys(COLLECTOR_SPECS)) stopCollector(name)
    process.exit(0)
  })

  for (;;) {
    try {
      const [cpu, memory, disk, network, containers, processes] = await Promise.all([
        cpuPct(),
        memoryPct(),
        diskPct(),
        networkKbps(),
        collectContainers(),
        collectProcesses().catch(() => undefined),
      ])
      // PLAN_7 T1: reconcile the data plane, then report it. Both are wrapped — the
      // control plane's heartbeat must go out even when the collectors are broken.
      await reconcileCollectors(state.agentToken).catch((err) =>
        console.error('collector reconcile failed:', err.message),
      )
      const collectors = await collectorReports(collectorStateDir).catch(() => undefined)
      // hostReport() is read AFTER diskPct() resolves — it reuses the total that call parsed
      const payload = { agentVersion: AGENT_VERSION, status: 'online', metrics: { cpu, memory, disk, network }, containers, host: hostReport(), ...(processes ? { processes } : {}), ...(collectors ? { collectors } : {}) }
      if (socket.ready) {
        socket.ws.send(JSON.stringify({ type: 'ingest', payload }))
      } else {
        await postJson('/infra/agent/ingest', payload, state.agentToken)
      }
      // the poll runs even on a live socket: it is how a command queued during a
      // reconnect gap is picked up. Duplicates are dropped by the id cache.
      const { commands } = await getJson('/infra/agent/commands', state.agentToken).catch(() => ({ commands: [] }))
      for (const cmd of commands ?? []) {
        void handleCommand(cmd, state.agentToken, socket).catch((err) => console.error('command failed:', err.message))
      }
      await rotateCredentialIfDue(state)
    } catch (err) {
      console.error('push failed:', err.message)
    }
    await sleep(interval)
  }
}

// Exported so the action dispatcher and its guards can be tested without starting
// an agent. `main()` runs only when this file IS the entrypoint — importing it
// must never enrol a host or open a socket.
export { executeAction, pathAllowed, canonicalJson, verifyEnvelope, fileFetch, filePush, applyCollectorConfig, collectorReports, stopCollector }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('fatal:', err.message)
    process.exit(1)
  })
}
