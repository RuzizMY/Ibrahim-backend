import { errors } from '../../lib/errors.js'

/**
 * §10.2 variable interpolation — strict per source kind, never string concat:
 * SQL `$var` tokens become bound params ($N / ?), ES `"$var"` string values are
 * replaced structurally inside the parsed DSL (a value can never escape its
 * JSON position). Unknown variables are rejected.
 */

export type VariableValue = string | number | boolean | Array<string | number>
export type Variables = Record<string, VariableValue>

// $name — must start with a letter/_ so pg positional params ($1) never match
const SQL_VAR_RE = /\$([a-zA-Z_][a-zA-Z0-9_]*)/g
const EXACT_VAR_RE = /^\$([a-zA-Z_][a-zA-Z0-9_]*)$/

/** Dashboard variable names are written "$host" (§10.1) — store lookups without the $. */
export const canonicalName = (name: string): string => (name.startsWith('$') ? name.slice(1) : name)

export function normalizeVariables(variables: Record<string, VariableValue>): Variables {
  const out: Variables = {}
  for (const [key, value] of Object.entries(variables)) out[canonicalName(key)] = value
  return out
}

const unknownVariable = (name: string): never => {
  throw errors.badRequest('unknown_variable', `Query references $${name} but no such variable was provided`)
}

export interface BoundSql {
  query: string
  params: unknown[]
}

/**
 * Bind every `$var` occurrence through a caller-supplied binder, which returns
 * the placeholder text. The analytics compiler (PLAN_12 D0) wraps a dataset
 * query inside a larger statement and owns one shared parameter list, so it
 * cannot use a helper that numbers from $1 — it passes its own binder here
 * instead of re-implementing the scan.
 */
export function bindSqlVariables(query: string, variables: Variables, bind: (value: VariableValue) => string): string {
  return query.replace(SQL_VAR_RE, (_match, name: string) => {
    if (!(name in variables)) unknownVariable(name)
    return bind(variables[name]!)
  })
}

/** SQL kind: every `$var` occurrence becomes a driver-bound param — postgres `$N`, mysql `?`. */
export function interpolateSql(query: string, variables: Variables, dialect: 'postgresql' | 'mysql'): BoundSql {
  const params: unknown[] = []
  const bound = bindSqlVariables(query, variables, (value) => {
    params.push(value)
    return dialect === 'postgresql' ? `$${params.length}` : '?'
  })
  return { query: bound, params }
}

/**
 * ES kind: walk the parsed DSL and replace string values that are exactly
 * `"$var"` with the variable's value (string, number, boolean, or array for
 * terms clauses). Keys are never interpolated.
 */
export function interpolateEs(node: unknown, variables: Variables): unknown {
  if (typeof node === 'string') {
    const match = EXACT_VAR_RE.exec(node)
    if (!match) return node
    const name = match[1]!
    if (!(name in variables)) unknownVariable(name)
    return variables[name]
  }
  if (Array.isArray(node)) return node.map((item) => interpolateEs(item, variables))
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, interpolateEs(value, variables)]))
  }
  return node
}
