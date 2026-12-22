import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { atLeast, resolveAccessFrom, type GrantRow } from '../src/modules/dashboards/access.js'
import {
  effectiveEmbedFilters,
  embedOptionsSchema,
  mintEmbedToken,
  MAX_TOKEN_LIFETIME_SECONDS,
} from '../src/modules/dashboards/embed.js'

/**
 * PLAN_12 D4 — per-dashboard access and signed embeds.
 *
 * Pure: no database, no server. Two properties carry the phase. **A grant
 * narrows, never widens** — the effective access is the workspace role
 * intersected with the grant, so no row in `dashboard_grants` can hand out
 * reach a role does not already carry, and a dashboard with no grants behaves
 * exactly as it did before this table existed. And **an embed can be narrowed
 * at mint time and never widened from inside the iframe** — the pinned filter
 * values are applied over whatever the frame asked for.
 */

const DASH = { id: 'd1', createdBy: 'author' }
const WS = 'ws1'

const grant = (over: Partial<GrantRow> & { subjectId: string; access: GrantRow['access'] }): GrantRow =>
  ({
    id: `g-${over.subjectId}`,
    workspaceId: WS,
    dashboardId: 'd1',
    subjectType: 'user',
    createdBy: 'author',
    createdAt: '2026-09-01T00:00:00Z',
    ...over,
  }) as GrantRow

const subject = (userId: string, role: 'viewer' | 'editor' | 'admin' | 'owner') => ({
  userId,
  role,
  workspaceId: WS,
})

describe('a dashboard with no grants', () => {
  it('is governed by the role alone — nothing that exists today changes', () => {
    expect(resolveAccessFrom(DASH, subject('anyone', 'viewer'), [])).toBe('view')
    expect(resolveAccessFrom(DASH, subject('anyone', 'editor'), [])).toBe('edit')
    expect(resolveAccessFrom(DASH, subject('anyone', 'admin'), [])).toBe('admin')
  })

  it('ignores grants belonging to a different dashboard', () => {
    const elsewhere = [grant({ dashboardId: 'other', subjectId: 'zoe', access: 'view' })]
    expect(resolveAccessFrom(DASH, subject('zoe', 'editor'), elsewhere)).toBe('edit')
  })
})

describe('a dashboard with grants', () => {
  const grants = [grant({ subjectId: 'zoe', access: 'edit' })]

  it('shuts out a member who holds no grant', () => {
    expect(resolveAccessFrom(DASH, subject('stranger', 'editor'), grants)).toBeNull()
  })

  it('lets a granted member in, at the grant', () => {
    expect(resolveAccessFrom(DASH, subject('zoe', 'editor'), grants)).toBe('edit')
  })

  it('never widens past the role — an admin grant to a viewer is still view', () => {
    const generous = [grant({ subjectId: 'zoe', access: 'admin' })]
    expect(resolveAccessFrom(DASH, subject('zoe', 'viewer'), generous)).toBe('view')
  })

  it('narrows within the role — a view grant to an editor is view-only', () => {
    const narrow = [grant({ subjectId: 'zoe', access: 'view' })]
    expect(resolveAccessFrom(DASH, subject('zoe', 'editor'), narrow)).toBe('view')
  })

  it('keeps the author in their own dashboard', () => {
    // Sharing a dashboard and losing it in the same act would make sharing
    // something nobody does twice.
    expect(resolveAccessFrom(DASH, subject('author', 'editor'), grants)).toBe('edit')
  })

  it('does not pretend to lock out a workspace admin', () => {
    // An admin administers the grants; claiming otherwise is a guarantee that
    // cannot be kept, so it is not claimed.
    expect(resolveAccessFrom(DASH, subject('boss', 'admin'), grants)).toBe('admin')
    expect(resolveAccessFrom(DASH, subject('boss', 'owner'), grants)).toBe('admin')
  })

  it('takes a workspace-wide grant when the caller has no personal one', () => {
    const everyone = [grant({ subjectType: 'workspace', subjectId: WS, access: 'view' })]
    expect(resolveAccessFrom(DASH, subject('anyone', 'editor'), everyone)).toBe('view')
  })

  it('prefers a personal grant over the workspace-wide one', () => {
    const both = [
      grant({ subjectType: 'workspace', subjectId: WS, access: 'view' }),
      grant({ subjectId: 'zoe', access: 'edit' }),
    ]
    expect(resolveAccessFrom(DASH, subject('zoe', 'editor'), both)).toBe('edit')
    expect(resolveAccessFrom(DASH, subject('other', 'editor'), both)).toBe('view')
  })
})

describe('access ordering', () => {
  it('ranks view < edit < admin', () => {
    expect(atLeast('admin', 'edit')).toBe(true)
    expect(atLeast('edit', 'edit')).toBe(true)
    expect(atLeast('view', 'edit')).toBe(false)
  })
})

describe('embed options', () => {
  it('refuses a non-https logo', () => {
    expect(embedOptionsSchema.safeParse({ logoUrl: 'http://example.com/a.png' }).success).toBe(false)
    expect(embedOptionsSchema.safeParse({ logoUrl: 'https://example.com/a.png' }).success).toBe(true)
  })

  it('refuses a key nothing reads', () => {
    expect(embedOptionsSchema.safeParse({ hideEverything: true }).success).toBe(false)
  })
})

describe('pinned filters', () => {
  const embed = { options: { lockedFilters: { branch: 'KL' } } } as never

  it('override whatever the frame asked for', () => {
    const { filters, locked } = effectiveEmbedFilters(embed, { embedId: 'e', exp: 1 }, { branch: 'JB' })
    expect(filters.branch).toBe('KL')
    expect(locked).toEqual(['branch'])
  })

  it('let the token narrow further, and the embed still wins over the viewer', () => {
    const { filters, locked } = effectiveEmbedFilters(
      embed,
      { embedId: 'e', exp: 1, filters: { region: 'south' } },
      { region: 'north', branch: 'JB', month: '2026-09' },
    )
    expect(filters).toEqual({ month: '2026-09', region: 'south', branch: 'KL' })
    expect(locked.sort()).toEqual(['branch', 'region'])
  })

  it('leave unpinned values alone', () => {
    const { filters, locked } = effectiveEmbedFilters({ options: {} } as never, { embedId: 'e', exp: 1 }, { branch: 'JB' })
    expect(filters).toEqual({ branch: 'JB' })
    expect(locked).toEqual([])
  })
})

describe('minting', () => {
  const parse = (token: string) => {
    const [header, payload] = token.split('.')
    return {
      header: JSON.parse(Buffer.from(header!, 'base64url').toString()),
      claims: JSON.parse(Buffer.from(payload!, 'base64url').toString()),
    }
  }

  it('puts the embed id in `kid`, so the key is chosen before the payload is believed', () => {
    const { header, claims } = parse(mintEmbedToken('e1', 'secret', {}))
    expect(header.kid).toBe('e1')
    expect(header.alg).toBe('HS256')
    expect(claims.embedId).toBe('e1')
  })

  it('caps the lifetime — a token good for a week is a credential, not a session', () => {
    const { claims } = parse(mintEmbedToken('e1', 'secret', { ttlSeconds: 30 * 24 * 3600 }))
    expect(claims.exp - claims.iat).toBe(MAX_TOKEN_LIFETIME_SECONDS)
  })

  it('signs differently under a different key', () => {
    const a = mintEmbedToken('e1', 'secret-a', { ttlSeconds: 60 })
    const b = mintEmbedToken('e1', 'secret-b', { ttlSeconds: 60 })
    expect(a.split('.')[2]).not.toBe(b.split('.')[2])
  })

  it('carries pinned filters into the payload', () => {
    const { claims } = parse(mintEmbedToken('e1', 'secret', { filters: { branch: 'KL' } }))
    expect(claims.filters).toEqual({ branch: 'KL' })
  })
})

describe('errors', () => {
  it('are AppErrors, so the route layer answers with a status and not a stack', () => {
    expect(() => {
      throw new AppError('embed_token_invalid', 'x', 401)
    }).toThrow(AppError)
  })
})
