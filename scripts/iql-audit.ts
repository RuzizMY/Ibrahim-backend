import { closeDb } from '../src/db/index.js'
import { auditStoredQueries } from '../src/modules/telemetry/iql-audit.js'

/**
 * docs/CLICKHOUSE.md §5.5 — parse every stored platform query as IQL and print what fails.
 *
 *   npm run iql:audit            # report only, writes nothing
 *   npm run iql:audit -- --fix   # also apply same-tree rewrites (drop ~, ~N, ^N), audited per rule
 *   npm run iql:audit -- --json  # the full report as JSON
 *
 * `TELEMETRY_IQL_STRICT=true` waits for this to print no failures (§13.4).
 */

const fix = process.argv.includes('--fix')
const json = process.argv.includes('--json')

async function main(): Promise<void> {
  const report = await auditStoredQueries({ fix })
  if (json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`Scanned ${report.scanned} stored ${report.scanned === 1 ? 'query' : 'queries'} (log + trace alert rules).`)
  if (report.failures.length === 0) console.log('No failures — strict mode would refuse nothing stored.')
  for (const f of report.failures) {
    console.log(`\n✗ alert rule "${f.name}" (${f.id}, workspace ${f.workspaceId}, ${f.signal})`)
    console.log(`  query:   ${f.q}`)
    console.log(`  ${' '.repeat(9 + (f.position ?? 0))}^`)
    console.log(`  reason:  ${f.reason} — ${f.message}`)
    if (f.rewrite) console.log(`  rewrite: ${f.rewrite}${f.rewritten ? '  (applied)' : fix ? '' : '  (--fix applies it)'}`)
    else console.log('  rewrite: none — rewrite by hand to a supported form')
  }
  if (report.changedMeaning.length) {
    console.log(`\n${report.changedMeaning.length} accepted ${report.changedMeaning.length === 1 ? 'query reads' : 'queries read'} differently under IQL:`)
    for (const f of report.changedMeaning) {
      const why = f.notes
        .map((n) => (n === 'implicit_and' ? 'terms side by side are now AND (were OR)' : 'free text now searches span names + status messages (matched nothing before)'))
        .join('; ')
      console.log(`  • "${f.name}" (${f.id}): ${f.q}\n      ${why}`)
    }
  }
  if (Object.keys(report.byReason).length) console.log(`\nBy reason: ${JSON.stringify(report.byReason)}`)
}

try {
  await main()
} finally {
  await closeDb()
}
