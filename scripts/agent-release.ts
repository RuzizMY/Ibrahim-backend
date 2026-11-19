import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { closeDb } from '../src/db/index.js'
import { closeStorage } from '../src/lib/storage.js'
import { publishAgentInstallers, publishAgentRelease } from '../src/modules/infra/releases.js'

/**
 * DATADOG_IMPLT_2 O5 — publish `agent-go/build.sh` output as a signed agent release.
 *
 *   npm run agent:release -- ../agent-go/dist            # version read from dist/VERSION
 *   npm run agent:release -- ../agent-go/dist 2.5.0-go   # explicit
 *   npm run agent:release -- ../agent-go/dist --installers-only
 *       # attach dist/install.sh + install.ps1 to an EXISTING release (dist/VERSION), so a
 *       # release published before the one-line installer existed can serve it
 *
 * Runs with the plane's own environment: the manifest is signed with the release key in the
 * vault, so the machine that BUILT the binaries never holds it.
 */

const argv = process.argv.slice(2)
const installersOnly = argv.includes('--installers-only')
const [dir, version] = argv.filter((a) => a !== '--installers-only')
if (!dir) {
  console.error('usage: npm run agent:release -- <dist dir> [version] [--installers-only]')
  process.exit(2)
}

try {
  if (installersOnly) {
    const v = (version ?? (await readFile(path.join(path.resolve(dir), 'VERSION'), 'utf8'))).trim()
    const index = await publishAgentInstallers(path.resolve(dir), v)
    if (!index) throw new Error(`no install.sh / install.ps1 in ${dir}`)
    console.log(`attached installers to agent release ${v}`)
    for (const f of index.files) console.log(`  ${f.file}  sha256 ${f.sha256}`)
    process.exit(0)
  }
  const res = await publishAgentRelease(path.resolve(dir), { version })
  console.log(`published agent release ${res.version}`)
  for (const a of res.manifest.artifacts) console.log(`  ${a.os}/${a.arch}  ${a.file}  ${a.size} bytes  sha256 ${a.sha256}`)
  console.log(`  signature ${res.signature}`)
  if (res.installers) for (const f of res.installers.files) console.log(`  ${f.file}  sha256 ${f.sha256}`)
  else console.log('  no install.sh / install.ps1 in dist — the one-line installer will not serve this release')
} catch (err) {
  console.error(`agent release failed: ${(err as Error).message}`)
  process.exitCode = 1
} finally {
  closeStorage()
  await closeDb()
}
