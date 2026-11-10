import { describe, expect, it } from 'vitest'
import {
  auditQuery,
  checkIql,
  compileIqlToEs,
  IqlError,
  parseIql,
  stripModifiers,
  type IqlSignal,
} from '../src/telemetry-store/iql/index.js'

/**
 * docs/CLICKHOUSE.md §5 — IQL. Pure: parser, field table, ES compiler, audit. The live half
 * (a compiled query answering against real documents) is the shipped alerts / query-guard
 * suites, which now run through this compiler instead of `query_string`.
 */

const es = (q: string, signal: IqlSignal = 'logs', tolerant = false) => {
  const node = parseIql(q)
  checkIql(node, signal)
  return compileIqlToEs(node, signal, { tolerant })
}

const refusal = (q: string, signal: IqlSignal = 'logs'): IqlError => {
  try {
    checkIql(parseIql(q), signal)
  } catch (err) {
    if (err instanceof IqlError) return err
    throw err
  }
  throw new Error(`expected "${q}" to be refused`)
}

describe('parse', () => {
  it('reads free text as AND of tokens, and says the AND was implicit', () => {
    expect(parseIql('connection refused')).toEqual({
      type: 'and',
      implicit: true,
      children: [
        { type: 'text', match: 'term', value: 'connection', pos: 0 },
        { type: 'text', match: 'term', value: 'refused', pos: 11 },
      ],
    })
  })

  it('NOT binds tighter than AND, AND tighter than OR', () => {
    const n = parseIql('a OR b AND NOT c')
    expect(n).toMatchObject({
      type: 'or',
      children: [
        { type: 'text', value: 'a' },
        { type: 'and', implicit: false, children: [{ value: 'b' }, { type: 'not', child: { value: 'c' } }] },
      ],
    })
  })

  it('field forms: eq, group, prefix, contains, phrase, range, comparison, exists', () => {
    expect(parseIql('service.name:payments')).toMatchObject({ type: 'field', field: 'service.name', match: 'term', value: 'payments' })
    expect(parseIql('service.name:(payments OR billing)')).toMatchObject({
      type: 'or',
      children: [
        { type: 'field', field: 'service.name', value: 'payments' },
        { type: 'field', field: 'service.name', value: 'billing' },
      ],
    })
    expect(parseIql('service.name:pay*')).toMatchObject({ match: 'prefix', value: 'pay' })
    expect(parseIql('body:*timeout*')).toMatchObject({ match: 'contains', value: 'timeout' })
    expect(parseIql('body:"connection refused"')).toMatchObject({ match: 'phrase', value: 'connection refused' })
    expect(parseIql('durationMs:[100 TO 500}')).toMatchObject({ type: 'range', gte: '100', lt: '500' })
    expect(parseIql('durationMs:[100 TO *]')).toEqual({ type: 'range', field: 'durationMs', gte: '100', pos: 0 })
    expect(parseIql('durationMs:>=500')).toMatchObject({ type: 'range', gte: '500' })
    expect(parseIql('durationMs:<-5')).toMatchObject({ type: 'range', lt: '-5' })
    expect(parseIql('_exists_:attributes.user_id')).toMatchObject({ type: 'exists', field: 'attributes.user_id' })
    expect(parseIql('attributes.user_id:*')).toMatchObject({ type: 'exists', field: 'attributes.user_id' })
    expect(parseIql('*')).toEqual({ type: 'all' })
  })

  it('prefix operators and symbols', () => {
    expect(parseIql('-severity:debug')).toMatchObject({ type: 'not', child: { field: 'severity' } })
    expect(parseIql('!a && b || c')).toMatchObject({ type: 'or', children: [{ type: 'and' }, { value: 'c' }] })
    expect(parseIql('+a')).toMatchObject({ type: 'text', value: 'a' })
    // a dash inside a term is part of it
    expect(parseIql('host.name:node-1')).toMatchObject({ value: 'node-1' })
  })

  it('escapes make reserved characters literal', () => {
    expect(parseIql('attributes.url:http\\://x')).toMatchObject({ field: 'attributes.url', value: 'http://x', match: 'term' })
    expect(parseIql('a\\*b')).toMatchObject({ type: 'text', match: 'term', value: 'a*b' })
    expect(parseIql('"say \\"hi\\""')).toMatchObject({ match: 'phrase', value: 'say "hi"' })
  })

  it('lower-case and/or/not are search terms, as in Lucene', () => {
    expect(parseIql('a and b')).toMatchObject({ type: 'and', children: [{ value: 'a' }, { value: 'and' }, { value: 'b' }] })
  })

  it('a path is a term, a /…/ is a regex', () => {
    expect(parseIql('attributes.path:/api/users')).toMatchObject({ value: '/api/users' })
  })
})

describe('refusals, by name (§5.4)', () => {
  const cases: Array<[string, string, IqlSignal?]> = [
    ['connection~', 'fuzzy_unsupported'],
    ['connection~2', 'fuzzy_unsupported'],
    ['"a b"~3', 'fuzzy_unsupported'],
    ['/err.*/', 'regex_unsupported'],
    ['body:/a+b/', 'regex_unsupported'],
    ['error^2', 'boost_unsupported'],
    ['(a b)^2', 'boost_unsupported'],
    ['trace_id:*abc', 'wildcard_unsupported'],
    ['trace_id:*abc*', 'leading_wildcard_on_id'],
    ['a*b', 'wildcard_unsupported'],
    ['*abc', 'wildcard_unsupported'],
    ['te?t', 'wildcard_unsupported'],
    ['durationMs:5*', 'operator_unsupported', 'traces'],
    ['body:[a TO b]', 'operator_unsupported'],
    ['nope:1', 'unknown_field'],
    ['durationMs:5', 'unknown_field', 'logs'],
    ['body:x', 'unknown_field', 'events'],
    ['attr*:x', 'unknown_field'],
    ['', 'syntax'],
    ['severity:(((', 'syntax'],
    ['a)', 'syntax'],
    ['"open', 'syntax'],
    ['a AND', 'syntax'],
    ['NOT', 'syntax'],
    ['durationMs:[1 2]', 'syntax', 'traces'],
    ['[1 TO 2]', 'syntax'],
    ['a\\', 'syntax'],
    ['service.name:(a:b)', 'syntax'],
  ]
  it.each(cases)('%s → %s', (q, reason, signal) => {
    expect(refusal(q, signal).reason).toBe(reason)
  })

  it('carries a position at the offending character', () => {
    expect(refusal('severity:error AND body:conn~').position).toBe(28)
    expect(refusal('ok "unterminated').position).toBe(3)
  })

  it('unknown_field lists what the signal knows', () => {
    const err = refusal('nope:1')
    expect(err.fields).toContain('service.name')
    expect(err.fields).toContain('attributes.*')
    expect(err.details).toMatchObject({ reason: 'unknown_field', position: 0 })
  })
})

describe('field table (§5.2)', () => {
  it('knows the doc fields per signal, maps and aliases', () => {
    expect(() => checkIql(parseIql('severity:error host.name:a k8s.pod.name:p trace_id:t'), 'logs')).not.toThrow()
    expect(() => checkIql(parseIql('durationMs:>500 status:error kind:server name:"GET /"'), 'traces')).not.toThrow()
    expect(() => checkIql(parseIql('kind:node.* payload.reason:x'), 'events')).not.toThrow()
    expect(() => checkIql(parseIql('attributes.http.status_code:500'), 'logs')).not.toThrow()
  })

  it('k8s.pod.label.* is first-class and stored under attributes', () => {
    expect(es('k8s.pod.label.app:web')).toEqual({
      match: { 'attributes.k8s.pod.label.app': { query: 'web', operator: 'and', lenient: true } },
    })
  })

  it('contains is a warning, never a refusal', () => {
    expect(checkIql(parseIql('host.name:*web*'), 'logs')).toEqual(['contains_unindexed:host.name'])
    expect(checkIql(parseIql('*timeout*'), 'logs')).toEqual(['contains_unindexed:body'])
    expect(checkIql(parseIql('host.name:web*'), 'logs')).toEqual([])
  })
})

describe('IQL → Elasticsearch', () => {
  it('free text on logs is every token, in body', () => {
    expect(es('connection refused')).toEqual({
      bool: {
        filter: [
          { match: { body: { query: 'connection', operator: 'and', lenient: true } } },
          { match: { body: { query: 'refused', operator: 'and', lenient: true } } },
        ],
      },
    })
    expect(es('"connection refused"')).toEqual({ match_phrase: { body: { query: 'connection refused' } } })
  })

  it('free text on traces searches span names and status messages', () => {
    expect(es('checkout', 'traces')).toEqual({
      multi_match: { query: 'checkout', fields: ['name', 'statusMessage'], operator: 'and', lenient: true },
    })
    expect(es('"card declined"', 'traces')).toMatchObject({ multi_match: { type: 'phrase' } })
  })

  it('ids are terms; prefix and contains are case-insensitive', () => {
    expect(es('trace_id:abc')).toEqual({ term: { trace_id: 'abc' } })
    expect(es('trace_id:abc*')).toEqual({ prefix: { trace_id: { value: 'abc', case_insensitive: true } } })
    expect(es('host.name:*we*')).toEqual({
      wildcard: { 'host.name': { value: '*we*', case_insensitive: true } },
    })
  })

  it('a contains value is escaped for the wildcard pattern', () => {
    expect(es('attributes.q:*a\\*b*')).toEqual({ wildcard: { 'attributes.q': { value: '*a\\*b*', case_insensitive: true } } })
  })

  it('ranges coerce numbers, keep dates as written', () => {
    expect(es('durationMs:[100 TO 500}', 'traces')).toEqual({ range: { durationMs: { gte: 100, lt: 500 } } })
    expect(es('@timestamp:>now-1h')).toEqual({ range: { '@timestamp': { gt: 'now-1h' } } })
  })

  it('booleans', () => {
    expect(es('NOT severity:debug')).toEqual({
      bool: { must_not: [{ match: { severity: { query: 'debug', operator: 'and', lenient: true } } }] },
    })
    expect(es('a OR b')).toMatchObject({ bool: { minimum_should_match: 1 } })
    expect(es('_exists_:attributes.user_id')).toEqual({ exists: { field: 'attributes.user_id' } })
    expect(es('*')).toEqual({ match_all: {} })
  })

  it('the event store tolerates its legacy .keyword spelling on wildcards', () => {
    expect(es('kind:node.*', 'events', true)).toEqual({
      bool: {
        should: [
          { prefix: { kind: { value: 'node.', case_insensitive: true } } },
          { prefix: { 'kind.keyword': { value: 'node.', case_insensitive: true } } },
        ],
        minimum_should_match: 1,
      },
    })
  })
})

describe('stored-query audit (§5.5)', () => {
  it('accepts a supported query and names a changed meaning', () => {
    expect(auditQuery('"connection refused"', 'logs')).toEqual({ ok: true, notes: [] })
    expect(auditQuery('connection refused', 'logs')).toEqual({ ok: true, notes: ['implicit_and'] })
    expect(auditQuery('checkout', 'traces')).toEqual({ ok: true, notes: ['trace_free_text'] })
  })

  it('offers a same-tree rewrite for fuzzy, proximity and boost only', () => {
    expect(auditQuery('severity:error AND body:timeot~1', 'logs')).toMatchObject({
      ok: false,
      reason: 'fuzzy_unsupported',
      rewrite: 'severity:error AND body:timeot',
    })
    expect(auditQuery('"a b"~3 OR c^2', 'logs')).toMatchObject({ ok: false, rewrite: '"a b" OR c' })
    expect(auditQuery('/err.*/', 'logs')).toMatchObject({ ok: false, reason: 'regex_unsupported' })
    expect(auditQuery('/err.*/', 'logs').rewrite).toBeUndefined()
    // fuzzy AND an unknown field: stripping the ~ is not enough, so nothing is offered
    expect(auditQuery('nope:x~', 'logs').rewrite).toBeUndefined()
  })

  it('stripModifiers leaves quoted and escaped text alone', () => {
    expect(stripModifiers('"a~b" c\\~d e~2')).toBe('"a~b" c\\~d e')
  })
})

describe('fuzz', () => {
  const ALPHABET = ['a', 'b', ' ', ':', '(', ')', '"', '*', '?', '~', '^', '[', ']', '{', '}', '-', '+', '!', '\\', '/', '>', '<', '=', 'AND ', 'OR ', 'NOT ', 'TO ', 'body', 'durationMs', '.', '1', '&&', '||']
  let seed = 42
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }

  it('random input never throws anything but an IqlError, and what parses compiles', () => {
    for (let n = 0; n < 5000; n++) {
      let q = ''
      const len = Math.floor(rand() * 24)
      for (let k = 0; k < len; k++) q += ALPHABET[Math.floor(rand() * ALPHABET.length)]
      for (const signal of ['logs', 'traces', 'events'] as const) {
        try {
          es(q, signal)
        } catch (err) {
          if (!(err instanceof IqlError)) throw new Error(`"${q}" (${signal}) threw ${(err as Error).stack}`)
          expect(err.position).toBeGreaterThanOrEqual(0)
          expect(err.position).toBeLessThanOrEqual(q.length)
        }
      }
    }
  })

  it('deep nesting is a refusal, not a stack overflow', () => {
    expect(refusal(`${'('.repeat(500)}a${')'.repeat(500)}`).reason).toBe('syntax')
    expect(refusal(`${'NOT '.repeat(500)}a`).reason).toBe('syntax')
  })
})
