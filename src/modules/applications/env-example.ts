/**
 * The variable NAMES a repository says it needs, read from its committed
 * example file (`.env.example` and its spellings) so the New Application wizard
 * can list them before anybody deploys and wonders why the app crashed.
 *
 * Names only — never a value. An example file is supposed to hold placeholders,
 * but it is also the file somebody copies a real `.env` over by mistake, and a
 * value read here would travel into the browser and from there into the vault
 * as if somebody had chosen it. `.env` itself is never read for the same reason:
 * it is where real secrets live.
// asdsa 
*/

/** In the order a repository is most likely to use; the first one present wins. */
export const ENV_EXAMPLE_FILES = ['.env.example', '.env.sample', '.env.template', '.env.dist'] as const

/** Past this a file is not a list somebody will type values into one by one. */
const MAX_KEYS = 200

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Names that conventionally hold a credential — a hint for the secret toggle, nothing more. */
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|_KEY$|^KEY$|DSN|DATABASE_URL|_URI$)/i

export interface EnvExampleKey {
  key: string
  /** the name reads like a credential, so the wizard starts the row as a secret */
  secret: boolean
}

export interface EnvExample {
  /** relative to the application's root directory */
  file: string
  keys: EnvExampleKey[]
  /** more keys than MAX_KEYS were listed and the rest were left out */
  truncated: boolean
}

/**
 * dotenv's grammar as far as NAMES go: `KEY=…`, `export KEY=…`, comments and
 * blank lines skipped. A multi-line quoted value is skipped as a whole, so a
 * line inside it that happens to contain `=` is never read as a key.
 */
export function parseEnvExampleKeys(text: string): { keys: EnvExampleKey[]; truncated: boolean } {
  const seen = new Set<string>()
  const keys: EnvExampleKey[] = []
  let truncated = false
  let openQuote: '"' | "'" | null = null

  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    if (openQuote) {
      if (raw.includes(openQuote)) openQuote = null
      continue
    }
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1]!
    const value = m[2]!
    // a quote opened and not closed on this line runs over the following ones
    const q = value[0]
    if ((q === '"' || q === "'") && value.indexOf(q, 1) === -1) openQuote = q
    if (!KEY_RE.test(key) || seen.has(key)) continue
    if (keys.length >= MAX_KEYS) {
      truncated = true
      continue
    }
    seen.add(key)
    keys.push({ key, secret: SECRET_NAME.test(key) })
  }
  return { keys, truncated }
}

/** The first example file present, parsed; null when the repository has none or it lists nothing. */
export function readEnvExample(files: Map<string, string | null>): EnvExample | null {
  for (const file of ENV_EXAMPLE_FILES) {
    const text = files.get(file)
    if (text == null) continue
    const { keys, truncated } = parseEnvExampleKeys(text)
    if (keys.length === 0) continue
    return { file, keys, truncated }
  }
  return null
}
