import { afterEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { platformS3Region } from '../src/lib/storage.js'

/**
 * The platform bucket's SigV4 region. It was hardcoded to `us-east-1`, so AWS refused every
 * request against a bucket in any other region ("the region 'us-east-1' is wrong; expecting
 * 'ap-southeast-5'") — releases, artifacts, evidence, terminal recordings, dataset uploads.
 */

const saved = { endpoint: config.S3_ENDPOINT, region: config.S3_REGION }
afterEach(() => {
  config.S3_ENDPOINT = saved.endpoint
  config.S3_REGION = saved.region
})

const regionFor = (endpoint: string | undefined, region?: string) => {
  config.S3_ENDPOINT = endpoint
  config.S3_REGION = region
  return platformS3Region()
}

describe('platformS3Region', () => {
  it('reads the region off an AWS endpoint', () => {
    expect(regionFor('https://s3.ap-southeast-5.amazonaws.com')).toBe('ap-southeast-5')
    expect(regionFor('https://s3-eu-west-1.amazonaws.com')).toBe('eu-west-1')
    expect(regionFor('https://s3.dualstack.us-west-2.amazonaws.com')).toBe('us-west-2')
    expect(regionFor('https://bucket.s3.ap-northeast-1.amazonaws.com')).toBe('ap-northeast-1')
    expect(regionFor('https://s3.cn-north-1.amazonaws.com.cn')).toBe('cn-north-1')
  })

  it('lets S3_REGION win over the endpoint', () => {
    expect(regionFor('https://s3.ap-southeast-5.amazonaws.com', 'eu-central-1')).toBe('eu-central-1')
  })

  it('falls back to us-east-1 for minio, the global endpoint and garbage', () => {
    expect(regionFor('http://localhost:9000')).toBe('us-east-1')
    expect(regionFor('https://s3.amazonaws.com')).toBe('us-east-1')
    expect(regionFor('not a url')).toBe('us-east-1')
    expect(regionFor(undefined)).toBe('us-east-1')
  })
})
