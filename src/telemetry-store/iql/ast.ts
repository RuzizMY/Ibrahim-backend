/**
 * docs/CLICKHOUSE.md §5 — Ibrahim Query Language, the tree.
 *
 * One parser produces this, and every backend compiles it (C2: Elasticsearch DSL; C4: ClickHouse
 * SQL). Nothing here knows a storage engine: a leaf names a LOGICAL field (`service.name`,
 * `attributes.http.status_code`) and says what kind of match it wants, and each compiler decides
 * what that means in its store. That is what lets a query keep its meaning across the cutover.
 */

/** How a value is matched. `term` is equality on a field and "every token appears" on text. */
export type MatchKind = 'term' | 'phrase' | 'prefix' | 'contains'

export type IqlNode =
  /** `implicit`: at least one operand was joined by juxtaposition (`a b`) rather than `AND` */
  | { type: 'and'; children: IqlNode[]; implicit: boolean }
  | { type: 'or'; children: IqlNode[] }
  | { type: 'not'; child: IqlNode }
  /** a bare `*` — every document in the scope */
  | { type: 'all' }
  /** free text: searched in the signal's text fields */
  | { type: 'text'; match: MatchKind; value: string; pos: number }
  | { type: 'field'; field: string; match: MatchKind; value: string; pos: number }
  | { type: 'range'; field: string; gt?: string; gte?: string; lt?: string; lte?: string; pos: number }
  /** `_exists_:f` and `f:*` */
  | { type: 'exists'; field: string; pos: number }

/**
 * §5.4 — every refusal has a name. `operator_unsupported` and `wildcard_unsupported` are the two
 * the doc's list implies without naming (a prefix on a number, `a*b`, `?`): refused rather than
 * approximated, because an approximated wildcard is a different query that looks like the same one.
 */
export const IQL_REASONS = [
  'syntax',
  'fuzzy_unsupported',
  'regex_unsupported',
  'boost_unsupported',
  'leading_wildcard_on_id',
  'wildcard_unsupported',
  'operator_unsupported',
  'unknown_field',
] as const
export type IqlReason = (typeof IQL_REASONS)[number]

export class IqlError extends Error {
  constructor(
    public readonly reason: IqlReason,
    message: string,
    /** 0-based character offset into the query text */
    public readonly position: number,
    /** `unknown_field`: the fields this signal does know, so the message can say what to type instead */
    public readonly fields?: string[],
  ) {
    super(message)
    this.name = 'IqlError'
  }

  get details(): Record<string, unknown> {
    return { reason: this.reason, position: this.position, ...(this.fields ? { fields: this.fields } : {}) }
  }
}
