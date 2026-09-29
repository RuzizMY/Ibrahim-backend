import type { PromSample } from './prometheus.js'

/**
 * The expression language the direct `prometheus` scrape reads — the exposition
 * page, not a Prometheus server. Kept free of schema imports so `schemas.ts` can
 * validate at write time without a cycle (the `telemetry-expr.ts` precedent).
 *
 * A bare series name is what every stored mapping already holds, and it keeps its
 * meaning exactly: one point per label set. Everything else exists because an
 * exposition page on its own is mostly unusable — `jvm_memory_used_bytes` is eight
 * pools across heap and non-heap, and read back averaged together it is a number
 * that means nothing; a request counter is a running total since the process
 * started. So the language adds what it takes to turn a page into a signal and
 * stops there:
 *
 *   name{label="v",l2=~"re"}      filter label sets (one point each)
 *   {__name__=~"a(_total)?"}      match the series NAME, the PromQL way — for an
 *                                 exporter whose counters gained `_total` in a
 *                                 later release, so one mapping reads both
 *   sum|avg|min|max|count(sel)    collapse the matched label sets into one point
 *   rate(sel)                     per-second increase since the previous scrape
 *   mean(base{sel})               Δ base_sum / Δ base_count — mean of a timer
 *   ratio(a, b)                   100 * a / b, over two of the above
 *   <any of the above> * 1000     a scalar, for seconds → ms
 *
 * `rate` and `mean` need the previous scrape's counters. That state is the
 * caller's to keep (see `drivers.ts`); this file is pure. With no previous sample
 * — the first scrape, or after a restart of the state store — they emit nothing,
 * never a zero, because "we have not measured yet" and "nothing happened" are
 * different answers. A counter that went backwards is a process restart and is
 * read as starting from zero, the way Prometheus's `rate()` reads it.
 *
 * It must never grow into PromQL: anything richer belongs on a Prometheus server
 * behind the `promql` driver.
 */

export const EXPOSITION_AGGS = ['sum', 'avg', 'min', 'max', 'count'] as const
type CollapseFn = (typeof EXPOSITION_AGGS)[number]

type MatchOp = '=' | '!=' | '=~' | '!~'

interface Matcher {
  label: string
  op: MatchOp
  value: string
  re?: RegExp
}

export interface Selector {
  name: string
  matchers: Matcher[]
}

export type ExpositionNode =
  | { kind: 'select'; sel: Selector }
  | { kind: 'collapse'; fn: CollapseFn; sel: Selector }
  | { kind: 'rate'; sel: Selector }
  | { kind: 'mean'; sel: Selector }
  | { kind: 'ratio'; num: ExpositionNode; den: ExpositionNode }

export interface ParsedExposition {
  node: ExpositionNode
  scale: number
}

/** counter value per series signature, plus when it was read */
export interface CounterSnapshot {
  t: number
  v: Record<string, number>
}

export interface ExpositionValue {
  value: number
  labels: Record<string, string>
}

// ---- parser -----------------------------------------------------------------------------

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*/
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*/
const MAX_DEPTH = 3

class Cursor {
  pos = 0
  constructor(readonly src: string) {}
  ws(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) this.pos++
  }
  peek(): string {
    this.ws()
    return this.src[this.pos] ?? ''
  }
  eat(token: string): boolean {
    this.ws()
    if (this.src.startsWith(token, this.pos)) {
      this.pos += token.length
      return true
    }
    return false
  }
  expect(token: string): void {
    if (!this.eat(token)) this.fail(`expected "${token}"`)
  }
  match(re: RegExp): string | null {
    this.ws()
    const m = re.exec(this.src.slice(this.pos))
    if (!m) return null
    this.pos += m[0].length
    return m[0]
  }
  fail(msg: string): never {
    throw new Error(`${msg} at position ${this.pos} in "${this.src}"`)
  }
}

function parseString(c: Cursor): string {
  c.ws()
  if (c.src[c.pos] !== '"') c.fail('expected a quoted label value')
  c.pos++
  let out = ''
  while (c.pos < c.src.length) {
    const ch = c.src[c.pos++]!
    if (ch === '\\') {
      const next = c.src[c.pos++]
      if (next == null) break
      out += next === 'n' ? '\n' : next
      continue
    }
    if (ch === '"') return out
    out += ch
  }
  return c.fail('unterminated label value')
}

function parseSelector(c: Cursor): Selector {
  // `{__name__=~"…"}` stands in for the name, so a selector may open on the brace
  const name = c.peek() === '{' ? '' : c.match(NAME_RE)
  if (name == null) c.fail('expected a series name')
  const matchers: Matcher[] = []
  if (c.eat('{')) {
    while (!c.eat('}')) {
      const label = c.match(LABEL_RE)
      if (!label) c.fail('expected a label name')
      const op = (['=~', '!~', '!=', '='] as const).find((o) => c.eat(o))
      if (!op) c.fail('expected =, !=, =~ or !~')
      const value = parseString(c)
      const matcher: Matcher = { label, op, value }
      if (op === '=~' || op === '!~') {
        try {
          // anchored, the way Prometheus anchors a label regex
          matcher.re = new RegExp(`^(?:${value})$`)
        } catch {
          c.fail(`invalid regex "${value}"`)
        }
      }
      matchers.push(matcher)
      if (!c.eat(',')) {
        c.expect('}')
        break
      }
    }
  }
  // a nameless selector with no positive name matcher would match every series on the page
  if (!name && !matchers.some((m) => m.label === '__name__' && (m.op === '=' || m.op === '=~'))) {
    c.fail('a selector needs a series name or a __name__="…" / __name__=~"…" matcher')
  }
  return { name, matchers }
}

function parseNode(c: Cursor, depth: number): ExpositionNode {
  if (depth > MAX_DEPTH) c.fail('expression nested too deeply')
  const start = c.pos
  if (c.peek() === '{') return { kind: 'select', sel: parseSelector(c) }
  const word = c.match(NAME_RE)
  if (!word) c.fail('expected a series name or a function')
  if (c.peek() !== '(') {
    c.pos = start
    return { kind: 'select', sel: parseSelector(c) }
  }
  c.expect('(')
  let node: ExpositionNode
  if (word === 'ratio') {
    const num = parseNode(c, depth + 1)
    c.expect(',')
    const den = parseNode(c, depth + 1)
    node = { kind: 'ratio', num, den }
  } else if (word === 'rate') {
    node = { kind: 'rate', sel: parseSelector(c) }
  } else if (word === 'mean') {
    const sel = parseSelector(c)
    // mean() reads `<name>_sum` and `<name>_count`, so it needs the literal base name
    if (!sel.name || sel.matchers.some((m) => m.label === '__name__')) {
      c.fail('mean() needs a literal timer name, not a __name__ matcher')
    }
    node = { kind: 'mean', sel }
  } else if ((EXPOSITION_AGGS as readonly string[]).includes(word)) {
    node = { kind: 'collapse', fn: word as CollapseFn, sel: parseSelector(c) }
  } else {
    c.fail(`unknown function "${word}" — use ${[...EXPOSITION_AGGS, 'rate', 'mean', 'ratio'].join(', ')}`)
  }
  c.expect(')')
  return node
}

export function parseExpositionExpr(src: string): ParsedExposition {
  const c = new Cursor(src.trim())
  const node = parseNode(c, 0)
  let scale = 1
  if (c.eat('*')) {
    const num = c.match(/^[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?/)
    if (!num) c.fail('expected a number after *')
    scale = Number(num)
  }
  c.ws()
  if (c.pos < c.src.length) c.fail('unexpected trailing input')
  return { node, scale }
}

/** Throws a readable message when `src` is not a valid direct-scrape expression. */
export function assertExpositionExpr(src: string): void {
  parseExpositionExpr(src)
}

/** Does this expression read counters (and so need the previous scrape)? */
export function needsCounterState(parsed: ParsedExposition): boolean {
  const walk = (n: ExpositionNode): boolean =>
    n.kind === 'rate' || n.kind === 'mean' || (n.kind === 'ratio' && (walk(n.num) || walk(n.den)))
  return walk(parsed.node)
}

// ---- evaluation -------------------------------------------------------------------------

function matches(sample: PromSample, sel: Selector, name = sel.name): boolean {
  if (name && sample.name !== name) return false
  for (const m of sel.matchers) {
    const v = m.label === '__name__' ? sample.name : (sample.labels[m.label] ?? '')
    switch (m.op) {
      case '=':
        if (v !== m.value) return false
        break
      case '!=':
        if (v === m.value) return false
        break
      case '=~':
        if (!m.re!.test(v)) return false
        break
      case '!~':
        if (m.re!.test(v)) return false
        break
    }
  }
  return true
}

/** stable identity of one series: name plus sorted labels */
export function seriesSignature(sample: PromSample): string {
  const labels = Object.keys(sample.labels)
    .sort()
    .map((k) => `${k}=${JSON.stringify(sample.labels[k])}`)
    .join(',')
  return `${sample.name}{${labels}}`
}

interface EvalCtx {
  samples: PromSample[]
  now: number
  prev: CounterSnapshot | null
  /** counters read this scrape — becomes the next scrape's `prev` */
  next: Record<string, number>
}

/** Σ increase of the matched counters since `prev`, or null with nothing to compare. */
function increase(ctx: EvalCtx, sel: Selector, name = sel.name): number | null {
  let total = 0
  let compared = 0
  for (const s of ctx.samples) {
    if (!matches(s, sel, name)) continue
    const sig = seriesSignature(s)
    ctx.next[sig] = s.value
    const before = ctx.prev?.v[sig]
    if (before == null) continue
    compared++
    // a counter that went backwards restarted from zero
    total += s.value >= before ? s.value - before : s.value
  }
  if (!ctx.prev || compared === 0) return null
  return total
}

function scalar(ctx: EvalCtx, node: ExpositionNode): number | null {
  switch (node.kind) {
    case 'select': {
      // a bare selector inside ratio() reads as its sum
      const hits = ctx.samples.filter((s) => matches(s, node.sel))
      return hits.length ? hits.reduce((a, s) => a + s.value, 0) : null
    }
    case 'collapse': {
      const vals = ctx.samples.filter((s) => matches(s, node.sel)).map((s) => s.value)
      if (node.fn === 'count') return vals.length
      if (vals.length === 0) return null
      if (node.fn === 'sum') return vals.reduce((a, b) => a + b, 0)
      if (node.fn === 'avg') return vals.reduce((a, b) => a + b, 0) / vals.length
      if (node.fn === 'min') return Math.min(...vals)
      return Math.max(...vals)
    }
    case 'rate': {
      const inc = increase(ctx, node.sel)
      if (inc == null || !ctx.prev) return null
      const dt = (ctx.now - ctx.prev.t) / 1000
      return dt > 0 ? inc / dt : null
    }
    case 'mean': {
      const sum = increase(ctx, node.sel, `${node.sel.name}_sum`)
      const count = increase(ctx, node.sel, `${node.sel.name}_count`)
      // nothing completed in the window: no mean, not a mean of zero
      if (sum == null || count == null || count <= 0) return null
      return sum / count
    }
    case 'ratio': {
      const num = scalar(ctx, node.num)
      const den = scalar(ctx, node.den)
      if (num == null || den == null || den === 0) return null
      return (100 * num) / den
    }
  }
}

/**
 * Evaluate one expression against a parsed exposition page. `prev` is what this
 * same expression stored last scrape; the returned `state` is what to store now
 * (null when the expression reads no counters).
 */
export function evaluateExposition(
  parsed: ParsedExposition,
  samples: PromSample[],
  now: number,
  prev: CounterSnapshot | null,
): { values: ExpositionValue[]; state: CounterSnapshot | null } {
  const ctx: EvalCtx = { samples, now, prev, next: {} }
  const stateful = needsCounterState(parsed)

  let values: ExpositionValue[]
  if (parsed.node.kind === 'select') {
    // the legacy shape: one point per matching label set
    const sel = parsed.node.sel
    values = samples.filter((s) => matches(s, sel)).map((s) => ({ value: s.value * parsed.scale, labels: s.labels }))
  } else {
    const v = scalar(ctx, parsed.node)
    values = v == null || !Number.isFinite(v) ? [] : [{ value: v * parsed.scale, labels: {} }]
  }
  return { values, state: stateful ? { t: now, v: ctx.next } : null }
}

/**
 * Does the page carry the series this expression reads, whether or not it can be
 * evaluated yet? A connection test sees one scrape, so a `rate()` has no value to
 * show — this tells "the counter is there, the rate comes on the next scrape" apart
 * from "this expression names nothing on the page". A ratio is judged by its
 * denominator: a numerator like 5xx responses is legitimately absent until the
 * first one happens.
 */
export function expositionSeriesPresent(parsed: ParsedExposition, samples: PromSample[]): boolean {
  const walk = (n: ExpositionNode): boolean => {
    switch (n.kind) {
      case 'ratio':
        return walk(n.den)
      case 'mean':
        return samples.some((s) => matches(s, n.sel, `${n.sel.name}_count`))
      default:
        return samples.some((s) => matches(s, n.sel))
    }
  }
  return walk(parsed.node)
}
