import { afterEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import {
  ilmRetentionPolicy,
  platformIlmTiers,
  s3RepositoryBody,
  SLM_POLICY_ID,
  slmPolicyBody,
} from '../src/events/retention.js'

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

describe('snapshot backup (SLM)', () => {
  const saved = { ...config }
  afterEach(() => Object.assign(config, saved))

  it('registers no repository and writes no policy by default', () => {
    config.ES_SNAPSHOT_S3_BUCKET = ''
    config.ES_SLM_SCHEDULE = ''
    expect(s3RepositoryBody()).toBeNull()
    expect(slmPolicyBody()).toBeNull()
  })

  it('an S3 repository carries the bucket and keystore client, never a credential', () => {
    config.ES_SNAPSHOT_S3_BUCKET = 'archive'
    config.ES_SNAPSHOT_S3_BASE_PATH = 'es'
    config.ES_SNAPSHOT_S3_CLIENT = 'default'
    const body = s3RepositoryBody()!
    expect(body).toMatchObject({ type: 's3', settings: { bucket: 'archive', base_path: 'es', client: 'default' } })
    expect(JSON.stringify(body)).not.toMatch(/key|secret/i)
  })

  it('the SLM policy snapshots every ibrahim stream into the repository with retention', () => {
    config.ES_SNAPSHOT_REPO = 'ibrahim-s3'
    config.ES_SLM_SCHEDULE = '0 30 1 * * ?'
    config.ES_SLM_EXPIRE_AFTER = '365d'
    config.ES_SLM_MIN_COUNT = 5
    config.ES_SLM_MAX_COUNT = 3
    const body = slmPolicyBody()!
    expect(body).toMatchObject({
      policy_id: SLM_POLICY_ID,
      repository: 'ibrahim-s3',
      config: { indices: ['ibrahim-*'], include_global_state: false },
      // max is never below min — ES refuses that pair
      retention: { expire_after: '365d', min_count: 5, max_count: 5 },
    })
  })

  it('a registered repository becomes the cold tier repository when none is named', () => {
    config.ES_ILM_SNAPSHOT_REPO = ''
    config.ES_SNAPSHOT_S3_BUCKET = 'archive'
    config.ES_SNAPSHOT_REPO = 'ibrahim-s3'
    expect(platformIlmTiers().snapshotRepo).toBe('ibrahim-s3')
    config.ES_SNAPSHOT_S3_BUCKET = ''
    expect(platformIlmTiers().snapshotRepo).toBeUndefined()
  })
})
