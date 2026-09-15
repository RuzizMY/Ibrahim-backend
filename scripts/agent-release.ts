import path from 'node:path'
import { closeDb } from '../src/db/index.js'
import { closeStorage } from '../src/lib/storage.js'
import { publishAgentRelease } from '../src/modules/infra/releases.js'

/**
 * DATADOG_IMPLT_2 O5 — publish `agent-go/build.sh` output as a signed agent release.
 *
 *   npm run agent:release -- ../agent-go/dist            # version read from dist/VERSION
 *   npm run agent:release -- ../agent-go/dist 2.5.0-go   # explicit
 *
 * Runs with the plane's own environment: the manifest is signed with the release key in the
 * vault, so the machine that BUILT the binaries never holds it.
 */

const [dir, version] = process.argv.slice(2)
if (!dir) {
  console.error('usage: npm run agent:release -- <dist dir> [version]')
  process.exit(2)
}

try {
  const res = await publishAgentRelease(path.resolve(dir), { version })
  console.log(`published agent release ${res.version}`)
  for (const a of res.manifest.artifacts) console.log(`  ${a.os}/${a.arch}  ${a.file}  ${a.size} bytes  sha256 ${a.sha256}`)
  console.log(`  signature ${res.signature}`)
} catch (err) {
  console.error(`agent release failed: ${(err as Error).message}`)
  process.exitCode = 1
} finally {
  closeStorage()
  await closeDb()
}
