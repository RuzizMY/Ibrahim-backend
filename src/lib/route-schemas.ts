import { z } from 'zod'

/**
 * Path-parameter schemas shared by routes converted to a route-level `schema`
 * (docs/OPENAPI.md). Deliberately `z.string()` and not `.uuid()`: before
 * conversion these params were read unvalidated, and a conversion must not change
 * which requests a route accepts — tighten a param in its own change.
 */
export const idParams = z.object({ id: z.string() })
