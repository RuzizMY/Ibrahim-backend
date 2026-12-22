import type { Redis } from 'ioredis'
import { desc, eq } from 'drizzle-orm'
import { config, envSchema } from '../../config.js'
import { db } from '../../db/index.js'
import { platformSettings, platformSettingVersions } from '../../db/schema/platform-settings.js'
import { createRedis } from '../../redis.js'
import { errors } from '../errors.js'
import { PLATFORM_SETTINGS, settingDef, type SettingDef } from './registry.js'

/**
 * docs/PLATFORM_SETTINGS.md P0 — database values overlaid onto `config`.
 *
 * `config` stays the one object every module reads. Database values are written
 * onto it IN PLACE, so every `config.X` read made at call time sees a change with
 * no code change at the call site. Precedence per key: env pin → database →
 * the value the process booted with (its default, because a pinned key is never
 * stored).
 */

export type SettingSource = 'env' | 'database' | 'default'
export type PlatformChangeKind = 'settings' | 'build_hosts'

export const PLATFORM_CHANNEL = 'ibrahim:platform-settings'
const POLL_MS = 60_000

const mutableConfig = config as unknown as Record<string, unknown>

/** What each registry key held at boot — the reset target. */
const bootValues = new Map<string, unknown>(PLATFORM_SETTINGS.map((d) => [d.key, mutableConfig[d.key]]))

/** A key the process environment sets (`.env` included) is pinned: the env wins and the UI cannot edit it. */
export function isPinned(key: string): boolean {
  const raw = process.env[key]
  return raw !== undefined && raw !== ''
}

export const dbSettingsIgnored = (): boolean => config.IBRAHIM_IGNORE_DB_SETTINGS

type FieldSchema = { safeParse: (v: unknown) => { success: true; data: unknown } | { success: false; error: { issues: Array<{ message: string }> } } }

/** Parse an env-form string with the exact zod field config.ts uses for the variable. */
export function parseSettingValue(key: string, raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const field = (envSchema.shape as Record<string, FieldSchema | undefined>)[key]
  if (!field) return { ok: false, error: `${key} is not a setting` }
  const res = field.safeParse(raw)
  if (!res.success) return { ok: false, error: res.error.issues.map((i) => i.message).join('; ') || 'invalid value' }
  return { ok: true, value: res.data }
}

// ---- state + listeners ---------------------------------------------------------------------

let stored = new Map<string, string>()
let lastLoadError: string | null = null
const listeners = new Map<PlatformChangeKind, Set<() => void>>()

export function onPlatformChange(kind: PlatformChangeKind, cb: () => void): () => void {
  let set = listeners.get(kind)
  if (!set) {
    set = new Set()
    listeners.set(kind, set)
  }
  set.add(cb)
  return () => set.delete(cb)
}

function notify(kind: PlatformChangeKind): void {
  for (const cb of listeners.get(kind) ?? []) {
    try {
      cb()
    } catch {
      /* a listener's failure is its own */
    }
  }
}

/** Overlay `stored` onto config. Returns the keys whose effective value moved. */
function applyOverlay(log?: { warn: (obj: object, msg: string) => void }): string[] {
  const changed: string[] = []
  for (const def of PLATFORM_SETTINGS) {
    if (isPinned(def.key)) continue
    let next = bootValues.get(def.key)
    const raw = dbSettingsIgnored() ? undefined : stored.get(def.key)
    if (raw !== undefined) {
      const parsed = parseSettingValue(def.key, raw)
      if (parsed.ok) next = parsed.value
      else log?.warn({ key: def.key, error: parsed.error }, 'platform setting in the database is invalid — ignored')
    }
    if (mutableConfig[def.key] !== next) {
      mutableConfig[def.key] = next
      changed.push(def.key)
    }
  }
  return changed
}

/**
 * Read `platform_settings` and overlay it. Never throws: a database that is not
 * reachable, or a table not migrated yet, leaves the process on env + defaults —
 * a settings outage must not stop the platform from booting.
 */
export async function loadPlatformSettings(log?: { warn: (obj: object, msg: string) => void }): Promise<string[]> {
  if (dbSettingsIgnored()) {
    stored = new Map()
    return applyOverlay(log)
  }
  try {
    const rows = await db.select({ key: platformSettings.key, value: platformSettings.value }).from(platformSettings)
    stored = new Map(rows.filter((r) => settingDef(r.key)).map((r) => [r.key, r.value]))
    lastLoadError = null
  } catch (err) {
    lastLoadError = (err as Error).message
    log?.warn({ err: lastLoadError }, 'platform settings could not be read — keeping the current values')
    return []
  }
  const changed = applyOverlay(log)
  if (changed.length > 0) notify('settings')
  return changed
}

// ---- cross-process sync ---------------------------------------------------------------------

let publisher: Redis | null = null

/** Tell every process something changed. Best-effort: the 60 s poll catches a lost message. */
export async function publishPlatformChange(kind: PlatformChangeKind): Promise<void> {
  try {
    publisher ??= createRedis('platform-settings-pub')
    await publisher.publish(PLATFORM_CHANNEL, kind)
  } catch {
    /* the poll is the fallback */
  }
  // this process applies it now rather than waiting for its own message
  if (kind === 'settings') await loadPlatformSettings()
  else notify(kind)
}

export interface PlatformSync {
  close(): Promise<void>
}

/** Subscribe to changes and poll as a safety net. One per process. */
export function startPlatformSettingsSync(log: { warn: (obj: object, msg: string) => void; info: (obj: object, msg: string) => void }): PlatformSync {
  const sub = createRedis('platform-settings-sub')
  void sub.subscribe(PLATFORM_CHANNEL).catch((err) => log.warn({ err: (err as Error).message }, 'platform settings: subscribe failed — polling only'))
  sub.on('message', (_channel, message) => {
    if (message === 'settings') {
      void loadPlatformSettings(log).then((changed) => {
        if (changed.length > 0) log.info({ changed }, 'platform settings applied')
      })
    } else if (message === 'build_hosts') notify('build_hosts')
  })
  const poll = setInterval(() => {
    void loadPlatformSettings(log)
    notify('build_hosts')
  }, POLL_MS)
  poll.unref?.()
  return {
    async close() {
      clearInterval(poll)
      await sub.quit().catch(() => {})
      await publisher?.quit().catch(() => {})
      publisher = null
    },
  }
}

// ---- reads + writes for the API ---------------------------------------------------------------

export interface SettingView {
  key: string
  group: string
  label: string
  description: string
  apply: SettingDef['apply']
  input: SettingDef['input']
  options: readonly string[] | null
  unit: string | null
  /** effective value in env form */
  value: string
  source: SettingSource
  /** the built-in default in env form */
  default: string
  pinned: boolean
  /** a stored value that fails validation (shown, never applied) */
  invalid: string | null
}

const envForm = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v))

export function describeSettings(): SettingView[] {
  return PLATFORM_SETTINGS.map((def) => {
    const pinned = isPinned(def.key)
    const raw = stored.get(def.key)
    const parsed = raw !== undefined ? parseSettingValue(def.key, raw) : null
    const source: SettingSource = pinned ? 'env' : raw !== undefined && parsed?.ok && !dbSettingsIgnored() ? 'database' : 'default'
    return {
      key: def.key,
      group: def.group,
      label: def.label,
      description: def.description,
      apply: def.apply,
      input: def.input,
      options: def.options ?? null,
      unit: def.unit ?? null,
      value: envForm(mutableConfig[def.key]),
      source,
      default: envForm(pinned ? defaultOf(def.key) : bootValues.get(def.key)),
      pinned,
      invalid: parsed && !parsed.ok ? parsed.error : null,
    }
  })
}

/** The schema's default for a key (what it parses to with the variable absent). */
function defaultOf(key: string): unknown {
  const field = (envSchema.shape as Record<string, FieldSchema | undefined>)[key]
  const res = field?.safeParse(undefined)
  return res?.success ? res.data : undefined
}

export const settingsLoadError = (): string | null => lastLoadError

function assertEditable(key: string): SettingDef {
  const def = settingDef(key)
  if (!def) throw errors.notFound('platform setting', key)
  if (isPinned(key)) {
    throw errors.conflict('setting_pinned_by_env', `${key} is set in this server's environment, which wins over the database. Remove it from the environment to manage it here.`)
  }
  return def
}

export async function setPlatformSetting(key: string, raw: string, actorId: string): Promise<{ previous: string | null; value: string }> {
  assertEditable(key)
  const value = raw.trim()
  const parsed = parseSettingValue(key, value)
  if (!parsed.ok) throw errors.badRequest('invalid_setting_value', `${key}: ${parsed.error}`)
  const previous = await db.transaction(async (tx) => {
    const [old] = await tx.select().from(platformSettings).where(eq(platformSettings.key, key)).limit(1)
    await tx
      .insert(platformSettings)
      .values({ key, value, updatedBy: actorId })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value, updatedBy: actorId, updatedAt: new Date().toISOString(), version: (old?.version ?? 0) + 1 },
      })
    await tx.insert(platformSettingVersions).values({ key, oldValue: old?.value ?? null, newValue: value, changedBy: actorId })
    return old?.value ?? null
  })
  await publishPlatformChange('settings')
  return { previous, value }
}

export async function resetPlatformSetting(key: string, actorId: string): Promise<{ previous: string | null }> {
  assertEditable(key)
  const previous = await db.transaction(async (tx) => {
    const [old] = await tx.delete(platformSettings).where(eq(platformSettings.key, key)).returning()
    if (old) await tx.insert(platformSettingVersions).values({ key, oldValue: old.value, newValue: null, changedBy: actorId })
    return old?.value ?? null
  })
  await publishPlatformChange('settings')
  return { previous }
}

export async function settingHistory(key: string, limit = 50) {
  if (!settingDef(key)) throw errors.notFound('platform setting', key)
  return db
    .select()
    .from(platformSettingVersions)
    .where(eq(platformSettingVersions.key, key))
    .orderBy(desc(platformSettingVersions.changedAt))
    .limit(limit)
}

/** For tests: forget stored values and put every key back to its boot value. */
export function resetPlatformSettingsForTest(): void {
  stored = new Map()
  applyOverlay()
}
