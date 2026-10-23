import { describe, expect, it } from 'vitest'
import { ilmRetentionPolicy } from '../src/events/retention.js'

/** P1 storage tiering — opt-in ILM warm/cold phases. */

describe('ilmRetentionPolicy tiers', () => {
  it('no tiers configured → exactly hot + delete', () => {
    const policy = ilmRetentionPolicy('30d')
    expect(Object.keys(policy.phases!).sort()).toEqual(['delete', 'hot'])
  })

  it('warm phase: readonly + shrink + forcemerge at the configured age', () => {
    const policy = ilmRetentionPolicy('30d', {}, { warmAfter: '7d' })
    expect(policy.phases!.warm).toMatchObject({
      min_age: '7d',
      actions: { readonly: {}, shrink: { number_of_shards: 1 }, forcemerge: { max_num_segments: 1 } },
    })
    expect(policy.phases!.cold).toBeUndefined()
  })

  it('cold phase only with a snapshot repository, and only before delete', () => {
    expect(ilmRetentionPolicy('90d', {}, { coldAfter: '30d' }).phases!.cold).toBeUndefined()
    const policy = ilmRetentionPolicy('90d', {}, { warmAfter: '7d', coldAfter: '30d', snapshotRepo: 'snaps' })
    expect(policy.phases!.cold).toMatchObject({
      min_age: '30d',
      actions: { searchable_snapshot: { snapshot_repository: 'snaps' } },
    })
    // a tier at or past the delete age is a phase nothing reaches — omitted
    const late = ilmRetentionPolicy('7d', {}, { warmAfter: '7d', coldAfter: '30d', snapshotRepo: 'snaps' })
    expect(late.phases!.warm).toBeUndefined()
    expect(late.phases!.cold).toBeUndefined()
  })

  it('allocate:false disables the implicit data-tier migrate', () => {
    const policy = ilmRetentionPolicy('', {}, { warmAfter: '1d', allocate: false })
    expect(policy.phases!.warm!.actions).toMatchObject({ migrate: { enabled: false } })
    expect(policy.phases!.delete).toBeUndefined()
  })
})
