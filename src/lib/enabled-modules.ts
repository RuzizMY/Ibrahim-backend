import { config } from '../config.js'
import { MODULE_KEYS, type ModuleKey } from './modules.js'

/**
 * ENABLED_MODULES, read at call time (not captured at import) so the API, the worker
 * and the tests all ask the one question the same way. `null` (core) is always on.
 */
export const isModuleEnabled = (module: ModuleKey | null): boolean =>
  module === null || !config.ENABLED_MODULES || config.ENABLED_MODULES.includes(module)

/** Modules this deployment does not run — empty when ENABLED_MODULES is blank. */
export const disabledModules = (): ModuleKey[] => MODULE_KEYS.filter((k) => !isModuleEnabled(k))
