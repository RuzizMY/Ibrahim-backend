import type { LogFormat } from './schemas.js'

/**
 * PLAN_7 T0 — line parsers. Each turns one raw line into `{ timestamp, severity,
 * body, fields }`; everything a parser extracts but cannot map lands in `fields`
 * and from there in the document's `attributes` (§4 "unknown fields survive").
 *
 * A parser NEVER throws and never drops a line: the worst outcome is
 * `{ body: raw }`, which is still searchable. Silently losing a user's log line is
 * the one failure mode that is not recoverable downstream.
 */

export interface ParsedLine {
  timestamp?: string | number
  severity?: string
  body: string
  fields: Record<string, unknown>
}

const bare = (raw: string): ParsedLine => ({ body: raw, fields: {} })

/** syslog numeric priority → the OTel-ish name the severity normalizer understands. */
const SYSLOG_SEVERITY = ['FATAL', 'FATAL', 'FATAL', 'ERROR', 'WARN', 'INFO', 'INFO', 'DEBUG'] as const

/** Level word embedded in a plain line: `... ERROR ...` / `[warn]` / `level=info`. */
const LEVEL_RE = /(?:^|[\s[(|=])(trace|debug|info|notice|warn(?:ing)?|error|err|fatal|critical|crit|alert|emerg|panic)(?:[\s\])|:,]|$)/i

/** Leading timestamp of a plain line: ISO-8601, or `2026-08-18 04:11:02[,.]481`. */
const LEAD_TS_RE = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\]?/

// ---- individual formats ---------------------------------------------------------------

/** Docker json-file driver: {"log":"…\n","stream":"stdout","time":"…"} */
function parseDocker(raw: string): ParsedLine | null {
  const obj = asObject(raw)
  if (!obj || typeof obj.log !== 'string') return null
  const { log, time, stream, ...rest } = obj
  const inner = parsePlain(log.replace(/\n$/, ''))
  return {
    timestamp: typeof time === 'string' ? time : inner.timestamp,
    severity: inner.severity ?? (stream === 'stderr' ? 'ERROR' : undefined),
    body: inner.body,
    fields: { ...rest, ...inner.fields, ...(stream ? { stream } : {}) },
  }
}

/**
 * journald JSON export: MESSAGE / PRIORITY / _SYSTEMD_UNIT / __REALTIME_TIMESTAMP.
 * The underscore-prefixed keys are journald's trusted fields — kept verbatim in
 * `attributes` rather than renamed, so a journalctl user recognises them.
 */
function parseJournald(raw: string): ParsedLine | null {
  const obj = asObject(raw)
  if (!obj || typeof obj.MESSAGE !== 'string') return null
  const priority = Number(obj.PRIORITY)
  const micros = Number(obj.__REALTIME_TIMESTAMP)
  return {
    timestamp: Number.isFinite(micros) ? Math.round(micros / 1000) : undefined,
    severity: Number.isFinite(priority) ? SYSLOG_SEVERITY[Math.min(7, Math.max(0, priority))] : undefined,
    body: obj.MESSAGE,
    fields: obj,
  }
}

/** RFC5424: `<34>1 2026-08-18T04:11:02.481Z host app 1234 ID47 [sd] message` */
function parseSyslog(raw: string): ParsedLine | null {
  const m = /^<(\d{1,3})>1 (\S+) (\S+) (\S+) (\S+) (\S+) (?:(-|\[.*?\])) ?([\s\S]*)$/.exec(raw)
  if (!m) return null
  const [, pri, ts, host, app, procid, msgid, sd, msg] = m
  const priority = Number(pri)
  return {
    timestamp: ts === '-' ? undefined : ts,
    severity: SYSLOG_SEVERITY[priority % 8],
    body: msg ?? '',
    fields: {
      facility: Math.floor(priority / 8),
      'host.name': host === '-' ? undefined : host,
      appname: app === '-' ? undefined : app,
      procid: procid === '-' ? undefined : procid,
      msgid: msgid === '-' ? undefined : msgid,
      structuredData: sd === '-' ? undefined : sd,
    },
  }
}

/** nginx/apache combined: `ip - user [date] "GET /x HTTP/1.1" 200 123 "ref" "ua"` */
function parseNginx(raw: string): ParsedLine | null {
  const m =
    /^(\S+) (\S+) (\S+) \[([^\]]+)\] "(\S+) (\S+) ([^"]*)" (\d{3}) (\d+|-)(?: "([^"]*)" "([^"]*)")?/.exec(raw)
  if (!m) return null
  const [, ip, , user, date, method, path, proto, statusText, bytes, referer, agent] = m
  const status = Number(statusText)
  const timestamp = clfDate(date ?? '')
  return {
    timestamp,
    // an access log has no level: the status code IS the level
    severity: status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO',
    body: raw,
    fields: {
      'client.ip': ip,
      'user.name': user === '-' ? undefined : user,
      'http.request.method': method,
      'url.path': path,
      'http.version': proto,
      'http.response.status_code': status,
      'http.response.body.size': bytes === '-' ? 0 : Number(bytes),
      'http.request.referrer': referer || undefined,
      'user_agent.original': agent || undefined,
    },
  }
}

/** JSON application log — the common keys are mapped, the rest survive as fields. */
function parseJson(raw: string): ParsedLine | null {
  const obj = asObject(raw)
  if (!obj) return null
  const body =
    firstString(obj, ['message', 'msg', 'body', 'log', 'event', 'text']) ?? JSON.stringify(obj)
  return {
    timestamp: firstScalar(obj, ['@timestamp', 'timestamp', 'time', 'ts', 'date']),
    severity: firstString(obj, ['severity', 'level', 'levelname', 'log.level', 'lvl', 'severityText']),
    body,
    fields: obj,
  }
}

/**
 * CRI (containerd / CRI-O), the format every non-Docker Kubernetes node writes into
 * `/var/log/containers`:
 *
 *   2026-08-18T04:11:02.481Z stdout F the message
 *
 * The `F`/`P` flag marks a full or partial line. A partial is kept as a line of its
 * own rather than dropped — Fluent Bit's `cri` multiline parser is what stitches
 * them, and this parser must still be correct when nobody configured one.
 */
function parseCri(raw: string): ParsedLine | null {
  const m = /^(\S+) (stdout|stderr) ([FP]) ([\s\S]*)$/.exec(raw)
  if (!m) return null
  const [, ts, stream, flag, message] = m
  const inner = parsePlain(message!)
  return {
    timestamp: ts,
    severity: inner.severity ?? (stream === 'stderr' ? 'ERROR' : undefined),
    body: inner.body,
    fields: { ...inner.fields, stream, ...(flag === 'P' ? { partial: true } : {}) },
  }
}

/** Anything else: sniff a leading timestamp and an embedded level word. */
function parsePlain(raw: string): ParsedLine {
  const ts = LEAD_TS_RE.exec(raw)
  const level = LEVEL_RE.exec(raw)
  return {
    timestamp: ts?.[1],
    severity: level?.[1],
    body: raw,
    fields: {},
  }
}

// ---- dispatcher -------------------------------------------------------------------------

const PARSERS: Record<Exclude<LogFormat, 'auto' | 'plain'>, (raw: string) => ParsedLine | null> = {
  docker: parseDocker,
  journald: parseJournald,
  syslog: parseSyslog,
  nginx: parseNginx,
  json: parseJson,
  cri: parseCri,
}

/**
 * `auto` tries the shape-specific parsers in cost order and falls back to plain.
 * A named format that does not match still falls back rather than failing: a
 * mislabelled source should cost field extraction, not the line.
 */
export function parseLine(raw: string, format: LogFormat = 'auto'): ParsedLine {
  if (!raw) return bare('')
  if (format !== 'auto' && format !== 'plain') {
    return PARSERS[format](raw) ?? parsePlain(raw)
  }
  if (format === 'plain') return parsePlain(raw)
  if (raw.startsWith('<')) {
    const syslog = parseSyslog(raw)
    if (syslog) return syslog
  }
  if (raw.startsWith('{')) {
    return parseDocker(raw) ?? parseJournald(raw) ?? parseJson(raw) ?? parsePlain(raw)
  }
  // CRI is cheap to rule out (timestamp, stream, flag) and is what every containerd
  // node writes, so it is tried before the nginx access-log shape
  return parseCri(raw) ?? parseNginx(raw) ?? parsePlain(raw)
}

// ---- helpers ------------------------------------------------------------------------------

function asObject(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith('{')) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) if (typeof obj[k] === 'string' && obj[k]) return obj[k] as string
  return undefined
}

function firstScalar(obj: Record<string, unknown>, keys: string[]): string | number | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' || typeof v === 'number') return v
  }
  return undefined
}

const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
}

/** `18/Aug/2026:04:11:02 +0000` → ISO. Returns undefined when it is not CLF. */
function clfDate(value: string): string | undefined {
  const m = /^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{4})$/.exec(value)
  if (!m) return undefined
  const [, day = '', monthName = '', year = '', clock = '', zone = ''] = m
  const month = MONTHS[monthName]
  if (!month) return undefined
  return `${year}-${month}-${day}T${clock}${zone.slice(0, 3)}:${zone.slice(3)}`
}
