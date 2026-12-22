import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { platformS3Region } from '../../lib/storage.js'
import type { DatasetStorageProvider } from './schemas.js'

/**
 * PLAN_12 D0.2 — reading an object-storage dataset.
 *
 * A dataset carries a provider and a URI and NOTHING else: the browser must
 * never hold a bucket credential, so there is nowhere in the source shape to
 * put one. The credential is the OPERATOR's, configured per provider, which
 * also means a workspace cannot point this at an arbitrary endpoint — the
 * endpoint comes from configuration, the URI only names a bucket and a key.
 * That is the whole SSRF answer here: no host in the request ever reaches a
 * socket.
 */

interface ProviderConfig {
  endpoint?: string
  region: string
  accessKey?: string
  secretKey?: string
  /** the env vars to name when it is not configured */
  vars: string
}

function providerConfig(provider: DatasetStorageProvider): ProviderConfig {
  switch (provider) {
    case 's3':
      return {
        endpoint: config.DATASET_S3_ENDPOINT,
        region: config.DATASET_S3_REGION,
        accessKey: config.DATASET_S3_ACCESS_KEY,
        secretKey: config.DATASET_S3_SECRET_KEY,
        vars: 'DATASET_S3_ACCESS_KEY / DATASET_S3_SECRET_KEY (and DATASET_S3_REGION)',
      }
    case 'r2':
      return {
        endpoint: config.DATASET_R2_ENDPOINT,
        region: 'auto',
        accessKey: config.DATASET_R2_ACCESS_KEY,
        secretKey: config.DATASET_R2_SECRET_KEY,
        vars: 'DATASET_R2_ENDPOINT / DATASET_R2_ACCESS_KEY / DATASET_R2_SECRET_KEY',
      }
    case 'minio':
      // The common single-bucket deployment: the platform's own object storage.
      return {
        endpoint: config.S3_ENDPOINT,
        region: platformS3Region(),
        accessKey: config.S3_ACCESS_KEY,
        secretKey: config.S3_SECRET_KEY,
        vars: 'S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY',
      }
  }
}

const clients = new Map<DatasetStorageProvider, S3Client>()

function clientFor(provider: DatasetStorageProvider): S3Client {
  const cached = clients.get(provider)
  if (cached) return cached
  const cfg = providerConfig(provider)
  if (!cfg.accessKey || !cfg.secretKey || (provider !== 's3' && !cfg.endpoint)) {
    throw new AppError(
      'object_storage_not_configured',
      `Reading a ${provider} dataset needs ${cfg.vars} configured on the server`,
      503,
    )
  }
  const client = new S3Client({
    ...(cfg.endpoint ? { endpoint: cfg.endpoint, forcePathStyle: true } : {}),
    region: cfg.region,
    credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
  })
  clients.set(provider, client)
  return client
}

export interface ParsedObjectUri {
  bucket: string
  key: string
}

/**
 * `s3://bucket/key`, `r2://bucket/key`, `minio://bucket/key`, or a bare
 * `bucket/key`. An https URL is refused rather than honoured: obeying the host
 * in it would hand a caller the endpoint, which is exactly what this design
 * does not do.
 */
export function parseObjectUri(uri: string, provider: DatasetStorageProvider): ParsedObjectUri {
  const trimmed = uri.trim()
  const scheme = /^([a-zA-Z0-9+.-]+):\/\//.exec(trimmed)
  let rest = trimmed
  if (scheme) {
    const name = scheme[1]!.toLowerCase()
    if (name === 'http' || name === 'https') {
      throw errors.badRequest(
        'invalid_object_uri',
        'give the object as provider://bucket/key — the endpoint is server configuration, not part of the URI',
      )
    }
    if (name !== provider && !(provider === 'minio' && name === 's3')) {
      throw errors.badRequest('invalid_object_uri', `the URI scheme "${name}" does not match the provider "${provider}"`)
    }
    rest = trimmed.slice(scheme[0].length)
  }
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) {
    throw errors.badRequest('invalid_object_uri', 'expected bucket/key, for example s3://analytics/exports/orders.parquet')
  }
  const bucket = rest.slice(0, slash)
  const key = rest.slice(slash + 1)
  if (!/^[a-zA-Z0-9._-]{3,63}$/.test(bucket)) {
    throw errors.badRequest('invalid_object_uri', `"${bucket}" is not a valid bucket name`)
  }
  if (key.includes('..') || key.startsWith('/')) {
    throw errors.badRequest('invalid_object_uri', 'the object key may not contain ".." or start with "/"')
  }
  return { bucket, key }
}

export interface RemoteObject {
  body: Buffer
  /** identity of the bytes read — the parse cache keys on it, so a re-upload invalidates */
  etag: string
  sizeBytes: number
}

/** Head first, download second: an oversized object is refused for the cost of one HEAD. */
export async function readObject(provider: DatasetStorageProvider, uri: string): Promise<RemoteObject> {
  const { bucket, key } = parseObjectUri(uri, provider)
  const client = clientFor(provider)

  let head
  try {
    head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
  } catch (err) {
    const name = (err as { name?: string }).name
    if (name === 'NotFound' || name === 'NoSuchKey') throw errors.notFound('object', `${bucket}/${key}`)
    if (name === 'AccessDenied' || name === 'Forbidden') {
      throw new AppError('object_access_denied', `The server's ${provider} credentials cannot read ${bucket}/${key}`, 403)
    }
    throw new AppError('object_storage_unavailable', `Could not reach ${provider}: ${(err as Error).message}`, 502)
  }

  const sizeBytes = head.ContentLength ?? 0
  if (sizeBytes > config.DATASET_UPLOAD_MAX_BYTES) {
    throw errors.badRequest(
      'dataset_too_large',
      `${bucket}/${key} is ${sizeBytes} bytes; the ceiling for a file dataset is ${config.DATASET_UPLOAD_MAX_BYTES}`,
    )
  }

  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  const body = Buffer.from(await res.Body!.transformToByteArray())
  return { body, etag: head.ETag ?? `${head.LastModified?.toISOString() ?? ''}:${sizeBytes}`, sizeBytes }
}

/** Test seam — the module caches one client per provider. */
export function resetObjectClients(): void {
  for (const client of clients.values()) client.destroy()
  clients.clear()
}
