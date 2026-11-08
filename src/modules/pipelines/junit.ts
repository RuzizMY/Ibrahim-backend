/**
 * PLAN_11 §17 — JUnit XML → counts.
 *
 * Hand-written rather than a dependency on purpose: the only XML this ever sees
 * is machine-generated report files, and a scanner that never resolves an
 * entity, never follows a DOCTYPE and never expands a reference cannot be
 * XXE'd or billion-laughs'd by a hostile repo. It reads exactly the shape
 * surefire, gradle, pytest, jest, vitest, go-junit-report and nunit emit.
 *
 * Counts come from the `<testcase>` elements themselves; the suite's own
 * `tests`/`failures` attributes are only a fallback for tools that emit a
 * summary with no cases, because the two disagree often enough that trusting
 * the attributes silently loses failures.
 */

export interface TestFailure {
  suite: string
  name: string
  classname: string | null
  /** "failure" (assertion) or "error" (crash) — JUnit distinguishes them */
  type: 'failure' | 'error'
  message: string
  durationMs: number
  /**
   * docs/CI_GAPS.md B1 — the test file as a checkout path, when the report
   * names one. Absent on rows written before it and from tools that write only a
   * classname. Rides in the `failures` jsonb, so no column.
   */
  file?: string
}

/** docs/CI_GAPS.md B3 — a case the suite skipped: what "this release skipped X" names */
export interface SkippedCase {
  name: string
  classname: string | null
  file?: string
}

export interface TestSummary {
  suites: number
  total: number
  passed: number
  failed: number
  skipped: number
  durationMs: number
  failures: TestFailure[]
  /**
   * docs/CI_GAPS.md G6 — milliseconds per test file (or per classname when the
   * tool writes no file), summed over its cases. What `test-split` balances by.
   */
  fileTimings: Record<string, number>
  /** docs/CI_GAPS.md B3 — the skipped cases, clamped to MAX_SKIPPED_CASES */
  skippedCases: SkippedCase[]
}

export const MAX_FAILURES = 50
export const MAX_SKIPPED_CASES = 100
/** files per report kept for splitting — a monorepo's worth, not a fuzzer's */
export const MAX_TIMED_FILES = 5000
const MAX_MESSAGE = 2000

export const emptySummary = (): TestSummary => ({
  suites: 0,
  total: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  durationMs: 0,
  failures: [],
  fileTimings: {},
  skippedCases: [],
})

/**
 * A report's file attribute as a checkout path: jest and vitest write absolute
 * paths inside the job container, pytest writes them relative.
 */
export function timingKey(raw: string): string {
  const path = raw.trim().replace(/\\/g, '/')
  const inWorkspace = path.indexOf('/workspace/')
  return (inWorkspace >= 0 ? path.slice(inWorkspace + '/workspace/'.length) : path).replace(/^\.?\//, '')
}

function addTiming(into: Record<string, number>, key: string, ms: number): void {
  if (!key) return
  if (into[key] === undefined && Object.keys(into).length >= MAX_TIMED_FILES) return
  into[key] = (into[key] ?? 0) + ms
}

// ---- minimal, entity-safe XML scanning -------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** The five predefined entities plus numeric refs. Anything else stays literal. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

const ATTR_RE = /([A-Za-z_:][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of raw.matchAll(ATTR_RE)) {
    out[m[1]!.toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? '')
  }
  return out
}

interface Tag {
  kind: 'open' | 'close' | 'self'
  name: string
  attrs: Record<string, string>
  /** index just past this tag in the source */
  end: number
}

/**
 * Yields element tags in document order, skipping comments, PIs, DOCTYPEs and
 * CDATA sections (their contents are returned as text by `textUntilClose`).
 */
function* scanTags(xml: string): Generator<Tag> {
  let i = 0
  while (i < xml.length) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) return
    // comment / CDATA / doctype / processing instruction — skipped wholesale,
    // and critically a DOCTYPE's internal subset is never interpreted
    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9)
      i = close === -1 ? xml.length : close + 3
      continue
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const close = xml.indexOf('>', lt + 2)
      i = close === -1 ? xml.length : close + 1
      continue
    }
    // an element: find the '>' that is not inside a quoted attribute value
    let j = lt + 1
    let quote: string | null = null
    while (j < xml.length) {
      const ch = xml[j]!
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      j++
    }
    if (j >= xml.length) return
    const body = xml.slice(lt + 1, j)
    i = j + 1
    if (body.length === 0) continue
    const isClose = body.startsWith('/')
    const isSelf = body.endsWith('/')
    const inner = body.slice(isClose ? 1 : 0, isSelf ? -1 : undefined)
    const nameMatch = /^\s*([A-Za-z_:][\w.:-]*)/.exec(inner)
    if (!nameMatch) continue
    yield {
      kind: isClose ? 'close' : isSelf ? 'self' : 'open',
      name: nameMatch[1]!.toLowerCase().replace(/^.*:/, ''), // drop any namespace prefix
      attrs: isClose ? {} : parseAttrs(inner.slice(nameMatch[0].length)),
      end: i,
    }
  }
}

/** Text between `from` and the next `</name>`, CDATA unwrapped and entities decoded. */
function textUntilClose(xml: string, from: number, name: string): string {
  const lower = xml.toLowerCase()
  const close = lower.indexOf(`</${name}`, from)
  const raw = xml.slice(from, close === -1 ? xml.length : close)
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)]]>/g, '$1')
  return decodeEntities(unwrapped).trim()
}

const toMs = (seconds: string | undefined): number => {
  const value = Number.parseFloat(seconds ?? '')
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : 0
}

const toInt = (value: string | undefined): number | null => {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}

const clamp = (text: string): string =>
  text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}… (${text.length - MAX_MESSAGE} more chars)` : text

/** Parse one JUnit XML document. Never throws — a malformed file yields zeros. */
export function parseJUnitXml(xml: string): TestSummary {
  const out = emptySummary()
  let suiteName = ''
  let suiteFile = ''
  let suiteDurationSeen = false
  let caseCountInSuite = 0
  // suite-attribute fallback, only applied when a suite reported no <testcase>
  let pendingAttrs: { tests: number | null; failures: number | null; errors: number | null; skipped: number | null } | null = null

  let current: { name: string; classname: string | null; file: string; durationMs: number; outcome: 'passed' | 'failed' | 'error' | 'skipped'; message: string } | null = null

  const flushSuiteFallback = (): void => {
    if (caseCountInSuite > 0 || !pendingAttrs) {
      pendingAttrs = null
      return
    }
    const tests = pendingAttrs.tests ?? 0
    const failed = (pendingAttrs.failures ?? 0) + (pendingAttrs.errors ?? 0)
    const skipped = pendingAttrs.skipped ?? 0
    out.total += tests
    out.failed += failed
    out.skipped += skipped
    out.passed += Math.max(0, tests - failed - skipped)
    pendingAttrs = null
  }

  const commitCase = (): void => {
    if (!current) return
    out.total++
    const file = current.file ? timingKey(current.file) : ''
    if (current.outcome === 'skipped') {
      out.skipped++
      if (out.skippedCases.length < MAX_SKIPPED_CASES) {
        out.skippedCases.push({ name: current.name, classname: current.classname, ...(file ? { file } : {}) })
      }
    } else if (current.outcome === 'passed') out.passed++
    else {
      out.failed++
      if (out.failures.length < MAX_FAILURES) {
        out.failures.push({
          suite: suiteName,
          name: current.name,
          classname: current.classname,
          type: current.outcome === 'error' ? 'error' : 'failure',
          message: clamp(current.message || `${current.name} ${current.outcome}`),
          durationMs: current.durationMs,
          ...(file ? { file } : {}),
        })
      }
    }
    if (!suiteDurationSeen) out.durationMs += current.durationMs
    addTiming(out.fileTimings, file || (current.classname ?? ''), current.durationMs)
    current = null
  }

  for (const tag of scanTags(xml)) {
    switch (tag.name) {
      case 'testsuite': {
        if (tag.kind === 'close') {
          commitCase()
          flushSuiteFallback()
          break
        }
        commitCase()
        flushSuiteFallback()
        out.suites++
        suiteName = tag.attrs.name ?? ''
        suiteFile = tag.attrs.file ?? tag.attrs.filepath ?? ''
        caseCountInSuite = 0
        pendingAttrs = {
          tests: toInt(tag.attrs.tests),
          failures: toInt(tag.attrs.failures),
          errors: toInt(tag.attrs.errors),
          skipped: toInt(tag.attrs.skipped ?? tag.attrs.disabled),
        }
        if (tag.attrs.time !== undefined) {
          out.durationMs += toMs(tag.attrs.time)
          suiteDurationSeen = true
        }
        if (tag.kind === 'self') flushSuiteFallback()
        break
      }
      case 'testcase': {
        if (tag.kind === 'close') {
          commitCase()
          break
        }
        commitCase()
        caseCountInSuite++
        pendingAttrs = null // the suite has real cases; its attributes are not needed
        current = {
          name: tag.attrs.name ?? '(unnamed)',
          classname: tag.attrs.classname ?? tag.attrs.class ?? null,
          file: tag.attrs.file ?? tag.attrs.filepath ?? suiteFile,
          durationMs: toMs(tag.attrs.time),
          outcome: 'passed',
          message: '',
        }
        if (tag.kind === 'self') commitCase()
        break
      }
      case 'failure':
      case 'error': {
        if (tag.kind === 'close' || !current) break
        current.outcome = tag.name === 'error' ? 'error' : 'failed'
        const attrMessage = [tag.attrs.message, tag.attrs.type].filter(Boolean).join(' — ')
        const bodyText = tag.kind === 'open' ? textUntilClose(xml, tag.end, tag.name) : ''
        current.message = [attrMessage, bodyText].filter(Boolean).join('\n')
        break
      }
      case 'skipped': {
        // a skip never overrides a recorded failure — some writers emit both
        if (tag.kind !== 'close' && current && current.outcome === 'passed') current.outcome = 'skipped'
        break
      }
      default:
        break
    }
  }
  commitCase()
  flushSuiteFallback()
  return out
}

/** Merge per-file summaries into the one number set a step reports. */
export function mergeSummaries(parts: TestSummary[]): TestSummary {
  const out = emptySummary()
  for (const part of parts) {
    out.suites += part.suites
    out.total += part.total
    out.passed += part.passed
    out.failed += part.failed
    out.skipped += part.skipped
    out.durationMs += part.durationMs
    for (const failure of part.failures) {
      if (out.failures.length < MAX_FAILURES) out.failures.push(failure)
    }
    for (const [file, ms] of Object.entries(part.fileTimings)) addTiming(out.fileTimings, file, ms)
    for (const skipped of part.skippedCases) {
      if (out.skippedCases.length < MAX_SKIPPED_CASES) out.skippedCases.push(skipped)
    }
  }
  return out
}

/** "248 passed, 2 failed, 4 skipped in 18.0s" */
export function describeSummary(s: TestSummary): string {
  const bits = [`${s.passed} passed`]
  if (s.failed > 0) bits.push(`${s.failed} failed`)
  if (s.skipped > 0) bits.push(`${s.skipped} skipped`)
  return `${bits.join(', ')} in ${(s.durationMs / 1000).toFixed(1)}s`
}

// ---- report file selection --------------------------------------------------------

/**
 * Glob match for report paths: `*` within a segment, `**` across segments.
 * Deliberately small — report paths are `target/surefire-reports/*.xml`, not
 * brace expansions.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  const normalize = (p: string): string => p.replace(/^\.?\//, '').replace(/\/+$/, '')
  const escaped = normalize(pattern)
    .split('/')
    .map((segment) =>
      segment === '**'
        ? ' GLOBSTAR '
        : segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '[^/]').replace(/\*/g, '[^/]*'),
    )
    .join('/')
  const source = escaped
    .split(' GLOBSTAR /')
    .join('(?:.*/)?')
    .split(' GLOBSTAR ')
    .join('.*')
  return new RegExp(`^${source}$`).test(normalize(path))
}

/** A bare directory means "every XML under it" — the shape people actually type. */
export function reportGlob(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  if (!trimmed) return '**/*.xml'
  return /\*|\.xml$/i.test(trimmed) ? trimmed : `${trimmed}/**/*.xml`
}
