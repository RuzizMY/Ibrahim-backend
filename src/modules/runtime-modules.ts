import type { FastifyInstance } from 'fastify'
import { endpointRuntimeRoutes } from './api-builder/runtime.js'
import { mockRuntimeRoutes } from './api-builder/mock-runtime.js'

type RoutePlugin = (app: FastifyInstance) => Promise<void>

/**
 * IBRAHIM_RUNTIME Phase 1 — the public data plane. Served by `src/runtime.ts`, and by
 * the API process too while RUNTIME_INLINE is on.
 *
 * Kept out of `./index.ts` on purpose: that file imports every feature module, and the
 * runtime process must not load the whole API to serve two route plugins.
 */
export const runtimeModules: RoutePlugin[] = [endpointRuntimeRoutes, mockRuntimeRoutes]
