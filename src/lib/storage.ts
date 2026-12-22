import type { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { config } from '../config.js'
import { AppError } from './errors.js'

/**
 * Shared S3/MinIO object storage.
 *
 * Extracted from the two near-identical copies that used to live in
 * `modules/models/storage.ts` (§16.1 model uploads) and
 * `modules/pipelines/artifacts.ts` (§12.3 run artifacts). Both now delegate
 * here and keep only their domain-specific bits (allowlists, key layout).
 * Page attachments (plan 18) are the third consumer.
 */

let client: S3Client | null = null
let bucketReady = false

export function s3Configured(): boolean {
  return Boolean(config.S3_ENDPOINT && config.S3_ACCESS_KEY && config.S3_SECRET_KEY)
}

/**
 * The platform bucket's signing region: `S3_REGION`, else the region named in an AWS endpoint
 * host (`s3.<region>.amazonaws.com` / `s3-<region>…` / `s3.dualstack.<region>…`), else
 * `us-east-1` — what MinIO and most S3-compatible stores accept. Every client of the
 * platform's S3_* configuration signs with this; a hardcoded `us-east-1` made AWS refuse
 * every request against a bucket anywhere else.
 */
export function platformS3Region(): string {
  if (config.S3_REGION) return config.S3_REGION
  try {
    const host = new URL(config.S3_ENDPOINT ?? '').hostname
    const m = /^(?:[^.]+\.)?s3[.-](?:dualstack\.)?([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$/.exec(host)
    if (m) return m[1]!
  } catch {
    /* not a URL — fall through */
  }
  return 'us-east-1'
}

export function s3(): S3Client {
  if (!s3Configured()) {
    throw new AppError('s3_not_configured', 'Object storage requires S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY', 503)
  }
  if (!client) {
    client = new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: platformS3Region(),
      forcePathStyle: true, // minio
      credentials: { accessKeyId: config.S3_ACCESS_KEY!, secretAccessKey: config.S3_SECRET_KEY! },
      // Since SDK 3.729 the default computes a flexible checksum for every request, and a
      // PRESIGNED UploadPart/PutObject then bakes the checksum of an EMPTY body into the URL
      // (`x-amz-checksum-crc32=AAAAAA==`). The host PUTs real bytes, and S3 answers BadDigest.
      // MinIO ignored the parameter, which hid this; S3 and SeaweedFS enforce it.
      requestChecksumCalculation: 'WHEN_REQUIRED',
    })
  }
  return client
}

export async function ensureBucket(): Promise<void> {
  if (bucketReady) return
  try {
    await s3().send(new CreateBucketCommand({ Bucket: config.S3_BUCKET }))
  } catch (err) {
    const name = (err as { name?: string }).name
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw err
  }
  bucketReady = true
}

/** Filename-safe path segment — never let a user string shape the object key. */
export const sanitizeSegment = (s: string): string => s.replace(/[^a-zA-Z0-9._-]/g, '_')

export async function putObject(key: string, body: Buffer, contentType?: string): Promise<void> {
  await ensureBucket()
  await s3().send(
    new PutObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType || 'application/octet-stream',
    }),
  )
}

/** Buffers the stream: minio/S3 need a known content length on PUT. */
export async function putStream(key: string, stream: Readable, contentType?: string): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  await putObject(key, Buffer.concat(chunks), contentType)
}

export async function headObject(key: string): Promise<{ contentLength: number; contentType?: string } | null> {
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key: key }))
    return { contentLength: head.ContentLength ?? 0, contentType: head.ContentType }
  } catch {
    return null
  }
}

export async function objectExists(key: string): Promise<boolean> {
  return (await headObject(key)) !== null
}

export interface SignedGetOptions {
  expiresIn?: number
  /** Sets Content-Disposition on the S3 response (filename + attachment vs inline). */
  filename?: string
  inline?: boolean
  contentType?: string
}

export function signedGetUrl(key: string, opts: SignedGetOptions = {}): Promise<string> {
  const disposition = opts.filename
    ? `${opts.inline ? 'inline' : 'attachment'}; filename="${sanitizeSegment(opts.filename)}"`
    : opts.inline === false
      ? 'attachment'
      : undefined
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      ResponseContentDisposition: disposition,
      ResponseContentType: opts.contentType,
    }),
    { expiresIn: opts.expiresIn ?? 15 * 60 },
  )
}

/**
 * Presigned upload seam. Unused today — browser-direct PUT additionally needs
 * bucket CORS (AllowedOrigin/AllowedHeader/ExposeHeaders), which nothing in
 * this repo configures. See plans/18-pages.md §attachments.
 */
export async function signedPutUrl(key: string, contentType: string, expiresIn = 15 * 60): Promise<string> {
  await ensureBucket()
  return getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: config.S3_BUCKET, Key: key, ContentType: contentType }),
    { expiresIn },
  )
}

/**
 * The "directories" directly under `prefix` (S3 CommonPrefixes with a `/` delimiter),
 * each returned with the trailing slash. Pages through the whole listing.
 */
export async function listPrefixes(prefix: string): Promise<string[]> {
  const out: string[] = []
  let token: string | undefined
  do {
    const res = await s3().send(
      new ListObjectsV2Command({ Bucket: config.S3_BUCKET, Prefix: prefix, Delimiter: '/', ContinuationToken: token }),
    )
    for (const p of res.CommonPrefixes ?? []) if (p.Prefix) out.push(p.Prefix)
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}

/** Read a small object whole. Null when it does not exist; refuses one past `maxBytes`. */
export async function getObjectBuffer(key: string, maxBytes: number): Promise<Buffer | null> {
  let stream: Readable
  try {
    stream = await getObjectStream(key)
  } catch (err) {
    const name = (err as { name?: string }).name
    if (name === 'NoSuchKey' || name === 'NotFound') return null
    throw err
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += (chunk as Buffer).length
    if (size > maxBytes) {
      stream.destroy()
      throw new AppError('object_too_large', `${key} is larger than ${maxBytes} bytes`, 502)
    }
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: config.S3_BUCKET, Key: key }))
}

/** Every object key under `prefix` (no delimiter), at most `max`. Pages through the listing. */
export async function listObjectKeys(prefix: string, max = 10_000): Promise<Array<{ key: string; size: number; lastModified: string | null }>> {
  const out: Array<{ key: string; size: number; lastModified: string | null }> = []
  let token: string | undefined
  do {
    const res = await s3().send(
      new ListObjectsV2Command({ Bucket: config.S3_BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 }),
    )
    for (const o of res.Contents ?? []) {
      if (!o.Key) continue
      out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ? o.LastModified.toISOString() : null })
      if (out.length >= max) return out
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}

/**
 * Read an object as a stream, optionally a byte range. Range reads are what make
 * a dataset preview cheap: the first 100 rows of a 20 GB NDJSON file cost one
 * ranged GET, not a download (WORKFLOW_DAG W3).
 */
export async function getObjectStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
  const res = await s3().send(
    new GetObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
    }),
  )
  return res.Body as Readable
}

/**
 * Multipart upload seam. A spilled workflow dataset is written while it is being
 * produced — the whole point is never holding it in memory — so the buffered
 * `putObject` above cannot serve it.
 */
export interface MultipartUpload {
  key: string
  uploadId: string
  parts: { ETag: string; PartNumber: number }[]
}

export async function createMultipart(key: string, contentType: string): Promise<MultipartUpload> {
  await ensureBucket()
  const res = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: config.S3_BUCKET, Key: key, ContentType: contentType }),
  )
  if (!res.UploadId) throw new AppError('s3_multipart_failed', 'S3 did not return an upload id', 502)
  return { key, uploadId: res.UploadId, parts: [] }
}

export async function uploadPart(upload: MultipartUpload, body: Buffer): Promise<void> {
  const partNumber = upload.parts.length + 1
  const res = await s3().send(
    new UploadPartCommand({
      Bucket: config.S3_BUCKET,
      Key: upload.key,
      UploadId: upload.uploadId,
      PartNumber: partNumber,
      Body: body,
    }),
  )
  if (!res.ETag) throw new AppError('s3_multipart_failed', `S3 did not return an ETag for part ${partNumber}`, 502)
  upload.parts.push({ ETag: res.ETag, PartNumber: partNumber })
}

export async function completeMultipart(upload: MultipartUpload): Promise<void> {
  await s3().send(
    new CompleteMultipartUploadCommand({
      Bucket: config.S3_BUCKET,
      Key: upload.key,
      UploadId: upload.uploadId,
      MultipartUpload: { Parts: upload.parts },
    }),
  )
}

/** Best-effort: an abandoned upload still bills, but failing the abort must not mask the real error. */
export async function abortMultipart(upload: MultipartUpload): Promise<void> {
  await s3()
    .send(
      new AbortMultipartUploadCommand({
        Bucket: config.S3_BUCKET,
        Key: upload.key,
        UploadId: upload.uploadId,
      }),
    )
    .catch(() => {})
}

export function closeStorage(): void {
  client?.destroy()
  client = null
  bucketReady = false
}
