import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { secrets } from '../src/db/schema/data-sources.js'

/**
 * Re-wrap every vault row onto the active VAULT_MASTER_KEY / VAULT_KEY_VERSION.
 *
 *   npm run vault:rotate            # dry run — lists what it can and cannot re-wrap
 *   npm run vault:rotate -- --apply # writes
 *
 * Unlike `rotateVaultKeys()`, which knows one previous key per version, this tries every key a
 * row could have been written with while the server ran without a real key:
 *   - VAULT_MASTER_KEY_PREVIOUS, when set
 *   - sha256("")  — vault.ts before 2026-09-11 used `active ?? fallback`, so `VAULT_MASTER_KEY=`
 *                   (an empty string, not undefined) derived the key from ""
 *   - sha256("dev-vault-master-key-change-me") — the `||` fallback since then
 * Only the wrapped data key changes; secret ciphertext is untouched and no plaintext is printed.
 */

const WRAP_IV = 12
const WRAP_TAG = 16
const WRAPPED_KEY = 32

const apply = process.argv.includes('--apply')
const deriveKey = (material: string): Buffer => createHash('sha256').update(material).digest()

if (!config.VAULT_MASTER_KEY) {
  console.error('VAULT_MASTER_KEY is not set — refusing to rotate onto the dev fallback')
  process.exit(2)
}
const target = { version: config.VAULT_KEY_VERSION, key: deriveKey(config.VAULT_MASTER_KEY) }

const candidates: Array<{ name: string; key: Buffer }> = [
  ...(config.VAULT_MASTER_KEY_PREVIOUS ? [{ name: 'VAULT_MASTER_KEY_PREVIOUS', key: deriveKey(config.VAULT_MASTER_KEY_PREVIOUS) }] : []),
  { name: 'legacy empty-string key', key: deriveKey('') },
  { name: 'dev fallback key', key: deriveKey('dev-vault-master-key-change-me') },
]

function unwrap(blob: Buffer, key: Buffer): Buffer | null {
  try {
    const d = createDecipheriv('aes-256-gcm', key, blob.subarray(0, WRAP_IV))
    d.setAuthTag(blob.subarray(WRAP_IV, WRAP_IV + WRAP_TAG))
    return Buffer.concat([d.update(blob.subarray(WRAP_IV + WRAP_TAG, WRAP_IV + WRAP_TAG + WRAPPED_KEY)), d.final()])
  } catch {
    return null
  }
}

function rewrap(blob: Buffer, dataKey: Buffer): Buffer {
  const wrapIv = randomBytes(WRAP_IV)
  const wrapper = createCipheriv('aes-256-gcm', target.key, wrapIv)
  const wrappedKey = Buffer.concat([wrapper.update(dataKey), wrapper.final()])
  return Buffer.concat([wrapIv, wrapper.getAuthTag(), wrappedKey, blob.subarray(WRAP_IV + WRAP_TAG + WRAPPED_KEY)])
}

let current = 0
let rotated = 0
let unrecoverable = 0
try {
  const rows = await db.select().from(secrets)
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — target key version ${target.version}, ${rows.length} rows`)
  for (const row of rows) {
    const label = `${row.ownerType}/${row.key} (${row.ownerId})`
    if (row.keyVersion === target.version && unwrap(row.ciphertext, target.key)) {
      current++
      continue
    }
    const hit = candidates.map((c) => ({ c, dataKey: unwrap(row.ciphertext, c.key) })).find((h) => h.dataKey)
    if (!hit) {
      unrecoverable++
      console.log(`  UNRECOVERABLE  ${label} — no known key unwraps it; re-enter this secret`)
      continue
    }
    console.log(`  rotate         ${label} — from ${hit.c.name}`)
    if (apply) {
      await db
        .update(secrets)
        .set({ ciphertext: rewrap(row.ciphertext, hit.dataKey!), keyVersion: target.version, updatedAt: new Date().toISOString() })
        .where(eq(secrets.id, row.id))
    }
    rotated++
  }
  console.log(`already current ${current} · ${apply ? 'rotated' : 'would rotate'} ${rotated} · unrecoverable ${unrecoverable}`)
  if (!apply && rotated) console.log('re-run with --apply to write')
} catch (err) {
  console.error(`vault rotation failed: ${(err as Error).message}`)
  process.exitCode = 1
} finally {
  await closeDb()
}
