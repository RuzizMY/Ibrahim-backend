import type { estypes } from '@elastic/elasticsearch'
import type { IqlNode, MatchKind } from './ast.js'
import { lookupField, TEXT_FIELDS, type FieldDef, type IqlSignal } from './fields.js'

type Q = estypes.QueryDslQueryContainer

/**
 * docs/CLICKHOUSE.md §5 — IQL → Elasticsearch DSL. From C2 on, ES never receives the query bar
 * as `query_string`: it receives what IQL says the query means, so the meaning is fixed while ES
 * is still the source of truth and the ClickHouse compiler (C4) has one thing to agree with.
 *
 * Equality is `match`, not `term`: on a keyword it IS a term, and on the legacy dynamically
 * mapped event index (`kind` as `text`) it still finds the value — the same answer
 * `query_string` gave on both. `lenient` keeps a word typed against a number field a miss
 * rather than a shard failure, exactly as before.
 *
 * Wildcards are case-insensitive everywhere, because ClickHouse's contains is
 * (`positionCaseInsensitive`, §5.3) and the two stores must answer alike.
 */

export interface EsCompileOptions {
  /** the event store: prefix/contains also try `<field>.keyword` (an index that predates its template) */
  tolerant?: boolean
}

/** escapes a value for a `wildcard` pattern — only `*` and `?` are special, and `\` itself */
const wildcardLiteral = (v: string): string => v.replace(/[\\*?]/g, (c) => `\\${c}`)

const NUMERIC = /^-?\d+(\.\d+)?$/
const coerce = (v: string): string | number => (NUMERIC.test(v.trim()) ? Number(v) : v)

export function compileIqlToEs(node: IqlNode, signal: IqlSignal, opts: EsCompileOptions = {}): Q {
  const tolerantPair = (field: string, build: (f: string) => Q): Q =>
    opts.tolerant ? { bool: { should: [build(field), build(`${field}.keyword`)], minimum_should_match: 1 } } : build(field)

  const valueOn = (def: FieldDef, match: MatchKind, value: string): Q => {
    const f = def.stored
    switch (match) {
      case 'term':
        if (def.cls === 'id') return { term: { [f]: value } }
        return { match: { [f]: { query: value, operator: 'and', lenient: true } } }
      case 'phrase':
        // a phrase on a keyword is the whole value; only text has positions to match
        if (def.cls === 'text') return { match_phrase: { [f]: { query: value } } }
        if (def.cls === 'id') return { term: { [f]: value } }
        return { match: { [f]: { query: value, operator: 'and', lenient: true } } }
      case 'prefix':
        return tolerantPair(f, (x) => ({ prefix: { [x]: { value, case_insensitive: true } } }))
      case 'contains':
        return tolerantPair(f, (x) => ({ wildcard: { [x]: { value: `*${wildcardLiteral(value)}*`, case_insensitive: true } } }))
    }
  }

  const any = (clauses: Q[]): Q => (clauses.length === 1 ? clauses[0]! : { bool: { should: clauses, minimum_should_match: 1 } })

  const visit = (n: IqlNode): Q => {
    switch (n.type) {
      case 'and':
        return { bool: { filter: n.children.map(visit) } }
      case 'or':
        return { bool: { should: n.children.map(visit), minimum_should_match: 1 } }
      case 'not':
        return { bool: { must_not: [visit(n.child)] } }
      case 'all':
        return { match_all: {} }
      case 'text': {
        const fields = TEXT_FIELDS[signal]
        if (n.match === 'term' || n.match === 'phrase') {
          const type = n.match === 'phrase' ? 'phrase' : undefined
          if (fields.length === 1) {
            return n.match === 'phrase'
              ? { match_phrase: { [fields[0]!]: { query: n.value } } }
              : { match: { [fields[0]!]: { query: n.value, operator: 'and', lenient: true } } }
          }
          return { multi_match: { query: n.value, fields, operator: 'and', lenient: true, ...(type ? { type } : {}) } }
        }
        return any(fields.map((name) => valueOn(lookupField(signal, name)!, n.match, n.value)))
      }
      case 'field':
        return valueOn(lookupField(signal, n.field)!, n.match, n.value)
      case 'range': {
        const def = lookupField(signal, n.field)!
        const bounds: Record<string, string | number> = {}
        for (const k of ['gt', 'gte', 'lt', 'lte'] as const) {
          const v = n[k]
          if (v !== undefined) bounds[k] = def.cls === 'time' ? v : coerce(v)
        }
        return { range: { [def.stored]: bounds } }
      }
      case 'exists':
        return { exists: { field: lookupField(signal, n.field)!.stored } }
    }
  }

  return visit(node)
}
