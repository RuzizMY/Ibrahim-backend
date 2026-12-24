import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { and, eq, ne } from 'drizzle-orm'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { secrets } from '../db/schema/data-sources.js'
import { AppError } from './errors.js'

/**
 * Secrets vault (§3.3, §22.1): AES-256-GCM envelope encryption. Each secret gets
 * a random 256-bit data key; the data key is wrapped by a versioned master key
 * (env/KMS). Rotation re-wraps data keys without touching secret ciphertext.
 *
 * Blob layout (all AES-256-GCM):
 *   [12 wrapIv][16 wrapTag][32 wrappedDataKey][12 dataIv][16 dataTag][N ciphertext]
 */

const WRAP_IV = 12
const WRAP_TAG = 16
const WRAPPED_KEY = 32
const DATA_IV = 12
const DATA_TAG = 16
const HEADER = WRAP_IV + WRAP_TAG + WRAPPED_KEY + DATA_IV + DATA_TAG

const deriveKey = (material: string): Buffer => createHash('sha256').update(material).digest()

function masterKeys(): Map<number, Buffer> {
  // TODO: re-require VAULT_MASTER_KEY in production once a real key is provisioned
  // and existing secrets are rotated off the fallback (see rotateVaultKeys).
  const active = config.VAULT_MASTER_KEY || 'dev-vault-master-key-change-me'
  const keys = new Map<number, Buffer>()
  keys.set(config.VAULT_KEY_VERSION, deriveKey(active))
  if (config.VAULT_MASTER_KEY_PREVIOUS && config.VAULT_KEY_VERSION > 1) {
    keys.set(config.VAULT_KEY_VERSION - 1, deriveKey(config.VAULT_MASTER_KEY_PREVIOUS))
  }
  return keys
}

function masterKey(version: number): Buffer {
  const key = masterKeys().get(version)
  if (!key) throw new AppError('vault_key_missing', `No master key for version ${version}`, 500)
  return key
}

function encrypt(plaintext: string): { blob: Buffer; keyVersion: number } {
  const keyVersion = config.VAULT_KEY_VERSION
  const dataKey = randomBytes(32)

  const wrapIv = randomBytes(WRAP_IV)
  const wrapper = createCipheriv('aes-256-gcm', masterKey(keyVersion), wrapIv)
  const wrappedKey = Buffer.concat([wrapper.update(dataKey), wrapper.final()])

  const dataIv = randomBytes(DATA_IV)
  const cipher = createCipheriv('aes-256-gcm', dataKey, dataIv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])

  const blob = Buffer.concat([wrapIv, wrapper.getAuthTag(), wrappedKey, dataIv, cipher.getAuthTag(), ct])
  return { blob, keyVersion }
}

function unwrapDataKey(blob: Buffer, keyVersion: number): Buffer {
  const wrapIv = blob.subarray(0, WRAP_IV)
  const wrapTag = blob.subarray(WRAP_IV, WRAP_IV + WRAP_TAG)
  const wrappedKey = blob.subarray(WRAP_IV + WRAP_TAG, WRAP_IV + WRAP_TAG + WRAPPED_KEY)
  const unwrapper = createDecipheriv('aes-256-gcm', masterKey(keyVersion), wrapIv)
  unwrapper.setAuthTag(wrapTag)
  try {
    return Buffer.concat([unwrapper.update(wrappedKey), unwrapper.final()])
  } catch {
    // GCM auth failure on the WRAP layer means the master key for this version is
    // not the one the row was written with — a VAULT_MASTER_KEY mismatch, not
    // corrupt data. Say so instead of surfacing Node's crypto message.
    throw new AppError(
      'vault_key_mismatch',
      `Secret was encrypted with a different vault master key (key version ${keyVersion}). Check VAULT_MASTER_KEY on this server.`,
      500,
    )
  }
}

function decrypt(blob: Buffer, keyVersion: number): string {
  const dataKey = unwrapDataKey(blob, keyVersion)
  const off = WRAP_IV + WRAP_TAG + WRAPPED_KEY
  const dataIv = blob.subarray(off, off + DATA_IV)
  const dataTag = blob.subarray(off + DATA_IV, HEADER)
  const decipher = createDecipheriv('aes-256-gcm', dataKey, dataIv)
  decipher.setAuthTag(dataTag)
  return Buffer.concat([decipher.update(blob.subarray(HEADER)), decipher.final()]).toString('utf8')
}

export type SecretOwnerType =
  | 'data_source'
  | 'pipeline'
  | 'deployment'
  | 'env_var'
  | 'secret_group'
  | 'endpoint'
  | 'model'
  | 'node'
  | 'api_collection'
  | 'api_environment'
  | 'cloud'
  | 'monitored_service'
  /** PLAN_5 K0 — a pasted cluster kubeconfig. Adopted clusters reuse 'deployment' instead. */
  | 'cluster'
  /** K6_TESTING L0 — a load test's secret variables, and a runner's TLS / ssh credential */
  | 'load_test'
  | 'load_test_runner'
  /** BURPSUITE Phase 1 — the credential a security target's test requests authenticate with */
  | 'pentest_target'
  /** workspace-scoped platform keys — e.g. the agent command signing keypair (PLAN_2 §2.2) */
  | 'workspace'
  /** PLAN_12 D4 §18 — an embed's HMAC signing key; the host mints tokens with it */
  | 'dashboard_embed'
  /** a support widget's identity signing secret — the embedder's server HMACs its user id with it */
  | 'support_widget'
  /**
   * Deployment-wide keys that belong to no workspace — the agent release signing key
   * (DATADOG_IMPLT_2 O5). Stored under the nil workspace/owner id.
   */
  | 'platform'
  /** docs/PLATFORM_SETTINGS.md P1 — a build host's SSH key + passphrase, under the nil workspace */
  | 'build_host'
  /** variables an application was given before its deploy service existed — see applications/environments.ts */
  | 'application'
  /** docs/BARE_HOST.md BK — the customer's S3 key for a backup destination; never sent to a host */
  | 'backup_destination'
  /** a one-click database's generated password (infra/host-databases.ts) */
  | 'host_database'

export const vault = {
  async put(workspaceId: string, ownerType: SecretOwnerType, ownerId: string, key: string, plaintext: string): Promise<void> {
    const { blob, keyVersion } = encrypt(plaintext)
    await db
      .insert(secrets)
      .values({ workspaceId, ownerType, ownerId, key, ciphertext: blob, keyVersion })
      .onConflictDoUpdate({
        target: [secrets.ownerType, secrets.ownerId, secrets.key],
        set: { ciphertext: blob, keyVersion, updatedAt: new Date().toISOString() },
      })
  },

  async get(ownerType: SecretOwnerType, ownerId: string, key: string): Promise<string | null> {
    const [row] = await db
      .select()
      .from(secrets)
      .where(and(eq(secrets.ownerType, ownerType), eq(secrets.ownerId, ownerId), eq(secrets.key, key)))
      .limit(1)
    return row ? decrypt(row.ciphertext, row.keyVersion) : null
  },

  /** All secrets for an owner, decrypted — for driver connections only, never serialization. */
  async getAll(ownerType: SecretOwnerType, ownerId: string): Promise<Record<string, string>> {
    const rows = await db
      .select()
      .from(secrets)
      .where(and(eq(secrets.ownerType, ownerType), eq(secrets.ownerId, ownerId)))
    return Object.fromEntries(rows.map((r) => [r.key, decrypt(r.ciphertext, r.keyVersion)]))
  },

  /** Which keys are set (id included so the UI can target /secrets/:id/reveal). Never plaintext. */
  async listKeys(ownerType: SecretOwnerType, ownerId: string): Promise<Array<{ id: string; key: string }>> {
    return db
      .select({ id: secrets.id, key: secrets.key })
      .from(secrets)
      .where(and(eq(secrets.ownerType, ownerType), eq(secrets.ownerId, ownerId)))
  },

  async remove(ownerType: SecretOwnerType, ownerId: string, key: string): Promise<void> {
    await db
      .delete(secrets)
      .where(and(eq(secrets.ownerType, ownerType), eq(secrets.ownerId, ownerId), eq(secrets.key, key)))
  },

  async removeAll(ownerType: SecretOwnerType, ownerId: string): Promise<void> {
    await db.delete(secrets).where(and(eq(secrets.ownerType, ownerType), eq(secrets.ownerId, ownerId)))
  },
}

/**
 * Key rotation (§22.1): re-wrap every data key stored under an older key version
 * with the active master key. Secret ciphertext (encrypted by the data key) is
 * untouched. Run after bumping VAULT_KEY_VERSION with the old key in
 * VAULT_MASTER_KEY_PREVIOUS. Returns number of rows re-wrapped. Optional owner
 * filter narrows the sweep (tests, per-resource rotation).
 */
export async function rotateVaultKeys(owner?: { ownerType: SecretOwnerType; ownerId: string }): Promise<number> {
  const target = config.VAULT_KEY_VERSION
  const where = owner
    ? and(ne(secrets.keyVersion, target), eq(secrets.ownerType, owner.ownerType), eq(secrets.ownerId, owner.ownerId))
    : ne(secrets.keyVersion, target)
  const stale = await db.select().from(secrets).where(where)
  for (const row of stale) {
    const dataKey = unwrapDataKey(row.ciphertext, row.keyVersion)
    const wrapIv = randomBytes(WRAP_IV)
    const wrapper = createCipheriv('aes-256-gcm', masterKey(target), wrapIv)
    const wrappedKey = Buffer.concat([wrapper.update(dataKey), wrapper.final()])
    const blob = Buffer.concat([wrapIv, wrapper.getAuthTag(), wrappedKey, row.ciphertext.subarray(WRAP_IV + WRAP_TAG + WRAPPED_KEY)])
    await db
      .update(secrets)
      .set({ ciphertext: blob, keyVersion: target, updatedAt: new Date().toISOString() })
      .where(eq(secrets.id, row.id))
  }
  return stale.length
}
