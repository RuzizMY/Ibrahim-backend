import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { AppError, errors } from '../../lib/errors.js'
import { MODULES, atLeast, moduleForScope, requiredLevel, type Level, type ModuleKey } from '../../lib/modules.js'
import { hasScope } from '../../plugins/auth.js'
import {
  canUse,
  getAccess,
  moduleLevelOf,
  objectLevelOf,
  type EffectiveAccess,
  type ResourceType,
} from './access.js'

declare module 'fastify' {
  interface FastifyRequest {
    /** docs/TEAMS.md — effective access, loaded once per request (undefined = not loaded yet) */
    access?: EffectiveAccess | null
  }
}

/**
 * Routes that address ONE restrictable object (TM3). The object's param is read
 * off the matched route, never off the raw URL, so a crafted path cannot point
 * the check at a different id than the handler loads.
 */
const OBJECT_ROUTES: Array<{ re: RegExp; type: ResourceType; param: string }> = [
  { re: /^\/applications\/:id(\/|$)/, type: 'application', param: 'id' },
  { re: /^\/applications\/:id\/environments\/:envId(\/|$)/, type: 'environment', param: 'envId' },
  { re: /^\/k8s\/clusters\/:id(\/|$)/, type: 'k8s_cluster', param: 'id' },
  { re: /^\/infra\/nodes\/:id(\/|$)/, type: 'infra_node', param: 'id' },
]

const OBJECT_NOUN: Record<ResourceType, string> = {
  application: 'application',
  environment: 'environment',
  k8s_cluster: 'cluster',
  infra_node: 'node',
}

export function moduleRestricted(module: ModuleKey, need: Level, have: Level): AppError {
  const def = MODULES[module]
  return new AppError(
    'module_restricted',
    have === 'none'
      ? `You don't have access to ${def.name}. Ask a workspace admin or one of your team maintainers.`
      : `${def.name}: this needs "${need}" access and you have "${have}".`,
    403,
    { module, need, have },
  )
}

/**
 * Loads (once) and returns the caller's effective access in the request's
 * workspace. null = no auth, no workspace, a token for another workspace, or not
 * a member — every one of those is decided by the route's own guards, which keep
 * their 401/404 answers.
 */
export async function loadRequestAccess(req: FastifyRequest): Promise<EffectiveAccess | null> {
  if (req.access !== undefined) return req.access
  const ws = req.workspaceId
  if (!req.auth || !ws || (req.auth.kind === 'token' && req.auth.tokenWorkspaceId !== ws)) {
    req.access = null
    return null
  }
  req.access = await getAccess(ws, req.auth.userId)
  return req.access
}

/**
 * Cross-module readers (§6.2): may this request see `module`? Sync, so it reads
 * what `loadRequestAccess` already put on the request — every route under
 * `/api/v1` has it loaded by the gate before its handler runs. Unknown access
 * (nothing loaded) answers true: the route's own role guard already ran.
 */
export function hasModule(req: FastifyRequest, module: ModuleKey, need: Level = 'view'): boolean {
  if (!req.access) return true
  return canUse(req.access, module, need)
}

/**
 * `hasScope` and the module check together — what a cross-module reader asks
 * about each part it may leave out (`/calendar`, the app story, CI summaries).
 */
export function canRead(req: FastifyRequest, scope: string, module?: ModuleKey): boolean {
  if (!hasScope(req, scope)) return false
  const m = module ?? moduleForScope(scope)
  return m ? hasModule(req, m, 'view') : true
}

/** For a handler that resolves an object the URL does not name (a deploy's environment). */
export async function assertObjectAccess(
  req: FastifyRequest,
  type: ResourceType,
  id: string,
  need: Level,
): Promise<void> {
  const access = await loadRequestAccess(req)
  if (!access) return
  const level = objectLevelOf(access, type, id)
  if (level === 'open') return
  if (level === 'none') throw errors.notFound(OBJECT_NOUN[type])
  if (!atLeast(level, need)) {
    throw new AppError('object_restricted', `This ${OBJECT_NOUN[type]} needs "${need}" access and you have "${level}".`, 403, {
      resourceType: type,
      need,
      have: level,
    })
  }
}

function gateFor(module: ModuleKey | null, url: string): preHandlerHookHandler {
  const path = url.replace(/^\/api\/v1/, '') || '/'
  const objects = OBJECT_ROUTES.filter((o) => o.re.test(path))
  return async (req) => {
    const access = await loadRequestAccess(req)
    if (!access) return
    if (module) {
      const need = requiredLevel(module, req.method, url)
      if (need) {
        const have = moduleLevelOf(access, module)
        if (!atLeast(have, need)) throw moduleRestricted(module, need, have)
      }
    }
    for (const o of objects) {
      const id = (req.params as Record<string, string> | undefined)?.[o.param]
      if (!id) continue
      // reading an object needs view on it; anything else needs operate (a per-object grant has no manage tier of its own)
      const need: Level = req.method === 'GET' || req.method === 'HEAD' ? 'view' : 'operate'
      await assertObjectAccess(req, o.type, id, need)
    }
  }
}

/**
 * Installs the gate on every route registered inside `scope` (§6.2): one hook at
 * the registry, no route file changes. It runs AFTER the route's own
 * preHandlers, so `requireAuth` / `requireRole` keep answering 401 and 404 first
 * — a non-member never learns a module is restricted.
 */
export function installAccessGate(scope: FastifyInstance, module: ModuleKey | null): void {
  scope.addHook('onRoute', (opts) => {
    const gate = gateFor(module, opts.url ?? opts.path ?? '')
    // A route converted to a route-level `schema` keeps its guards in preValidation,
    // so they still answer 401/403/404 before the schema answers 400 (docs/OPENAPI.md).
    // The gate follows them there — otherwise a malformed body would reach the
    // validator before a restricted module said 403.
    if (opts.preValidation) {
      const guards = Array.isArray(opts.preValidation) ? opts.preValidation : [opts.preValidation]
      opts.preValidation = [...guards, gate]
      return
    }
    const existing = opts.preHandler ? (Array.isArray(opts.preHandler) ? opts.preHandler : [opts.preHandler]) : []
    opts.preHandler = [...existing, gate]
  })
}
