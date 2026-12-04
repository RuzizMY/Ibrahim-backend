import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { backupDestinations } from '../../db/schema/backups.js'
import { assertPublicTarget } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'

/**
 * docs/BARE_HOST.md BK — the customer's bucket, reached with the customer's key.
 *
 * The key is read from the vault per call and never leaves the plane: a host only ever sees
 * presigned URLs, each valid for one part (or one GET) for a limited time. The endpoint is
 * customer input, so every call the PLANE makes to it goes through the SSRF guard first — a
 * MinIO on a private address needs a workspace egress allow-list entry, like any other.
 */

export type DestinationRow = typeof backupDestinations.$inferSelect

export const PART_URL_TTL_SECONDS = 6 * 3600
export const GET_URL_TTL_SECONDS = 3600

export interface DestinationKeys {
  accessKeyId: string
  secretAccessKey: string
}

export async function destinationKeys(id: string): Promise<DestinationKeys | null> {
  const all = await vault.getAll('backup_destination', id)
  if (!all.accessKeyId || !all.secretAccessKey) return null
  return { accessKeyId: all.accessKeyId, secretAccessKey: all.secretAccessKey }
}

export function endpointUrl(dest: Pick<DestinationRow, 'endpoint' | 'region'>): URL {
  return new URL(dest.endpoint || `https://s3.${dest.region}.amazonaws.com`)
}

export async function clientFor(dest: DestinationRow, keys?: DestinationKeys | null): Promise<S3Client> {
  const k = keys ?? (await destinationKeys(dest.id))
  if (!k) throw new Error('No access key is stored for this destination — edit it and paste the key again.')
  await assertPublicTarget(endpointUrl(dest), dest.workspaceId)
  return new S3Client({
    ...(dest.endpoint ? { endpoint: dest.endpoint } : {}),
    region: dest.region,
    forcePathStyle: dest.forcePathStyle,
    credentials: k,
    // a presigned part must not carry the checksum of an empty body (see lib/storage.ts)
    requestChecksumCalculation: 'WHEN_REQUIRED',
  })
}

/** `<prefix>/<policyId>/<yyyy>/<mm>/<runId>.<ext>` — retention matches on the policy segment. */
export function objectKeyFor(dest: Pick<DestinationRow, 'prefix'>, policyId: string, runId: string, ext: string, at = new Date()): string {
  const prefix = dest.prefix.replace(/^\/+|\/+$/g, '')
  const y = at.getUTCFullYear()
  const m = String(at.getUTCMonth() + 1).padStart(2, '0')
  return `${prefix ? `${prefix}/` : ''}ibrahim-backups/${policyId}/${y}/${m}/${runId}.${ext}`
}

export async function startUpload(client: S3Client, bucket: string, key: string): Promise<string> {
  const res = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: 'application/octet-stream' }))
  if (!res.UploadId) throw new Error('storage returned no upload id')
  return res.UploadId
}

export async function signParts(
  client: S3Client,
  bucket: string,
  key: string,
  uploadId: string,
  from: number,
  count: number,
): Promise<Array<{ n: number; url: string }>> {
  const out: Array<{ n: number; url: string }> = []
  for (let n = from; n < from + count && n <= 10_000; n++) {
    const url = await getSignedUrl(client, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: n }), {
      expiresIn: PART_URL_TTL_SECONDS,
    })
    out.push({ n, url })
  }
  return out
}

export async function completeUpload(
  client: S3Client,
  bucket: string,
  key: string,
  uploadId: string,
  parts: Array<{ n: number; etag: string }>,
): Promise<void> {
  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: [...parts].sort((a, b) => a.n - b.n).map((p) => ({ PartNumber: p.n, ETag: p.etag })) },
    }),
  )
}

export async function abortUpload(client: S3Client, bucket: string, key: string, uploadId: string): Promise<void> {
  await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })).catch(() => {})
}

export async function deleteKey(client: S3Client, bucket: string, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
}

export async function signGet(client: S3Client, bucket: string, key: string, downloadName?: string): Promise<string> {
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(downloadName ? { ResponseContentDisposition: `attachment; filename="${downloadName.replace(/"/g, '')}"` } : {}),
    }),
    { expiresIn: GET_URL_TTL_SECONDS },
  )
}

export interface TestStep {
  step: 'connect' | 'write' | 'read' | 'delete'
  ok: boolean
  detail: string
}

const errText = (e: unknown) => {
  const err = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } }
  const code = err.$metadata?.httpStatusCode
  return `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message ?? String(e)}${code ? ` (HTTP ${code})` : ''}`
}

/**
 * Write, read and delete a probe object, step by step. A step that was not reached is
 * reported as not run, never as passed — "the write worked" says nothing about delete,
 * and retention needs delete.
 */
export async function testDestination(dest: DestinationRow, keys?: DestinationKeys | null): Promise<TestStep[]> {
  const steps: TestStep[] = []
  let client: S3Client
  try {
    client = await clientFor(dest, keys)
    steps.push({ step: 'connect', ok: true, detail: `${endpointUrl(dest).host} · bucket ${dest.bucket}` })
  } catch (e) {
    steps.push({ step: 'connect', ok: false, detail: errText(e) })
    return steps
  }
  const key = objectKeyFor(dest, 'probe', `probe-${Date.now()}`, 'txt')
  const body = `ibrahim backup destination probe ${new Date().toISOString()}`
  try {
    await client.send(new PutObjectCommand({ Bucket: dest.bucket, Key: key, Body: body, ContentType: 'text/plain' }))
    steps.push({ step: 'write', ok: true, detail: key })
  } catch (e) {
    steps.push({ step: 'write', ok: false, detail: `${errText(e)} — the key needs s3:PutObject (and multipart upload) on this bucket` })
    return steps
  }
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: dest.bucket, Key: key }))
    const got = await client.send(new GetObjectCommand({ Bucket: dest.bucket, Key: key }))
    const text = await got.Body?.transformToString()
    steps.push(
      text === body
        ? { step: 'read', ok: true, detail: `${head.ContentLength ?? text.length} bytes read back` }
        : { step: 'read', ok: false, detail: 'the object read back is not what was written' },
    )
  } catch (e) {
    steps.push({ step: 'read', ok: false, detail: `${errText(e)} — restores need s3:GetObject` })
  }
  try {
    await client.send(new DeleteObjectCommand({ Bucket: dest.bucket, Key: key }))
    steps.push({ step: 'delete', ok: true, detail: 'probe removed' })
  } catch (e) {
    steps.push({ step: 'delete', ok: false, detail: `${errText(e)} — retention needs s3:DeleteObject; the probe object was left behind` })
  }
  return steps
}
