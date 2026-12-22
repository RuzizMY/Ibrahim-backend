/**
 * OpenAPI coverage — how many registered routes declare a Fastify `schema`, per
 * route plugin, plus a ratchet (docs/OPENAPI.md).
 *
 *   npm run openapi:coverage                 table + total
 *   npm run openapi:coverage -- --min=42     exit 1 if fewer than 42 routes are covered
 *   npm run openapi:coverage -- --json       machine-readable
 *
 * A route is COVERED when it was deliberately converted: its schema declares at
 * least one of body / querystring / params / response / tags, and — when its URL
 * has path parameters — a `params` schema. A route that takes no input at all is
 * converted by giving it `tags`, which is also what places it in the document.
 *
 * The app is built exactly as the server builds it (every module enabled by the
 * environment), but never listens and runs no query.
 */
import type { RouteOptions } from 'fastify'
import { buildApp } from '../src/app.js'

interface Row {
  plugin: string
  routes: number
  body: number
  querystring: number
  params: number
  response: number
  covered: number
}

interface Seen {
  method: string
  url: string
  plugin: string
  schema: Record<string, unknown> | undefined
}

const args = process.argv.slice(2)
const minArg = args.find((a) => a.startsWith('--min='))
const min = minArg ? Number(minArg.slice('--min='.length)) : null
if (min !== null && !Number.isFinite(min)) {
  console.error(`--min must be a number, got ${minArg}`)
  process.exit(2)
}
const asJson = args.includes('--json')

const seen: Seen[] = []
const record = (route: RouteOptions, pluginName: string) => {
  const methods = Array.isArray(route.method) ? route.method : [route.method]
  // the chain reads "outer -> inner"; the innermost OWN plugin owns the route. A
  // fastify-plugin dependency registered inside it (`@fastify/multipart`) joins the
  // chain after it, and the root instance's chain is all `fastify` + `@fastify/*`.
  const own = (pluginName ?? '').split(' -> ').filter((n) => n && n !== 'fastify' && !n.startsWith('@'))
  const plugin = own.pop() ?? '(root)'
  for (const method of methods) {
    // Fastify adds a HEAD twin for every GET — it is not a second route to convert
    if (method === 'HEAD') continue
    seen.push({ method, url: route.url, plugin, schema: route.schema as Record<string, unknown> | undefined })
  }
}

const app = await buildApp({ onRoute: record })
await app.close()

const has = (s: Seen['schema'], key: string) => Boolean(s && s[key] !== undefined && s[key] !== null)
const isCovered = (r: Seen) => {
  const s = r.schema
  if (!s || s.hide) return false
  const declared = ['body', 'querystring', 'params', 'response', 'tags'].some((k) => has(s, k))
  const needsParams = /\/:[^/]/.test(r.url)
  return declared && (!needsParams || has(s, 'params'))
}

const byPlugin = new Map<string, Row>()
for (const r of seen) {
  const row =
    byPlugin.get(r.plugin) ??
    { plugin: r.plugin, routes: 0, body: 0, querystring: 0, params: 0, response: 0, covered: 0 }
  row.routes++
  if (has(r.schema, 'body')) row.body++
  if (has(r.schema, 'querystring')) row.querystring++
  if (has(r.schema, 'params')) row.params++
  if (has(r.schema, 'response')) row.response++
  if (isCovered(r)) row.covered++
  byPlugin.set(r.plugin, row)
}

const rows = [...byPlugin.values()].sort((a, b) => b.covered - a.covered || a.plugin.localeCompare(b.plugin))
const total: Row = rows.reduce(
  (t, r) => ({
    plugin: 'TOTAL',
    routes: t.routes + r.routes,
    body: t.body + r.body,
    querystring: t.querystring + r.querystring,
    params: t.params + r.params,
    response: t.response + r.response,
    covered: t.covered + r.covered,
  }),
  { plugin: 'TOTAL', routes: 0, body: 0, querystring: 0, params: 0, response: 0, covered: 0 },
)

if (asJson) {
  console.log(JSON.stringify({ total, plugins: rows }, null, 2))
} else {
  const cols: Array<keyof Row> = ['plugin', 'routes', 'covered', 'body', 'querystring', 'params', 'response']
  const pct = (r: Row) => (r.routes ? `${((r.covered / r.routes) * 100).toFixed(0)}%` : '-')
  const table = [...rows, total].map((r) => [...cols.map((c) => String(r[c])), pct(r)])
  const header = [...cols, '%']
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((t) => t[i]!.length)))
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ')
  console.log(line(header))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const t of table.slice(0, -1)) console.log(line(t))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  console.log(line(table[table.length - 1]!))
}

if (min !== null && total.covered < min) {
  console.error(`\nopenapi coverage: ${total.covered} covered routes is below the ratchet of ${min}.`)
  console.error('A change removed a route schema. Convert it back, or lower --min in .github/workflows/ci.yml with a reason.')
  process.exit(1)
}
if (min !== null) {
  console.error(`\nopenapi coverage: ${total.covered} covered routes (ratchet ${min}).`)
  if (total.covered > min) console.error(`Raise --min to ${total.covered} in .github/workflows/ci.yml to lock the gain in.`)
}
// open pools (db, redis subscribers) would keep the process alive
process.exit(0)
