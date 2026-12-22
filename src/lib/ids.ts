import { v7 as uuidv7 } from 'uuid'

/** uuid v7 — time-ordered (§3.1). */
export const newId = (): string => uuidv7()

/** Per-workspace human-readable slug ("es-prod", "wf-1"). */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}
