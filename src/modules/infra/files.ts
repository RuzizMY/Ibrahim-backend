import { createHash } from 'node:crypto'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Redis } from 'ioredis'
import { and, desc, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraFileTransfers } from '../../db/schema/infra.js'
import { errors } from '../../lib/errors.js'
import { deleteObject, ensureBucket, s3, s3Configured } from '../../lib/storage.js'
import { awaitCommandResult, issueCommand } from './command-service.js'
import type { CommandActor } from './protocol.js'

/**
 * PLAN_2 P6 — file browser and bulk transfer.
 *
 * Two paths, deliberately separate:
 *
 * 1. **Browse / small reads / small writes** ride the ordinary command path —
 *    `file-list`, `file-read`, `file-write`, `file-delete` — and the bytes go
 *    through the plane. Capped at `INFRA_FILE_INLINE_MAX_BYTES`, because a config
 *    file is not an artefact.
 * 2. **Bulk transfer** never touches the plane. The browser talks S3 multipart
 *    directly (so a dropped connection resumes at the last completed part), and
 *    the node is handed a presigned URL through a signed `file-fetch` /
 *    `file-push` command.
 *
 * Both paths are allowlisted twice: server-side against `infra_node_policy`
 * (inside `issueCommand`) and again host-side against `IBRAHIM_ALLOWED_PATHS`.
 * "The plane checked it" is not a defence against a compromised plane.
 */

export type TransferRow = typeof infraFileTransfers.$inferSelect

// ---- object storage ----------------------------------------------------------------------
//
// The shared client from lib/storage.ts, not a second one: bucket creation, endpoint,
// and credentials are already settled there and two clients would drift.
//
// **Operational prerequisite:** browser-direct PUT needs bucket CORS
// (AllowedOrigin / AllowedHeader / ExposeHeaders: ETag). Nothing in this repo
// configures it — without ETag exposed the browser cannot read the part etag it must
// send back, and the resume ledger stays empty.

export const storageConfigured = (): boolean => s3Configured()

function requireStorage(): void {
  if (!s3Configured()) {
    throw errors.badRequest(
      'storage_not_configured',
      'Chunked file transfer needs object storage — set S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY',
    )
  }
}

const transferKey = (workspaceId: string, transferId: string, path: string): string =>
  `node-transfers/${workspaceId}/${transferId}/${createHash('sha256').update(path).digest('hex').slice(0, 16)}`

// ---- inline browse operations --------------------------------------------------------------

export interface FileEntry {
  name: string
  type: 'file' | 'dir' | 'link'
  size: number | null
  modifiedAt: string | null
  mode: string | null
}

export interface RunFileCommandArgs {
  redis: Redis
  workspaceId: string
  nodeId: string
  actor: CommandActor
  ip?: string
}

/**
 * Issue a file command and wait for the host's answer. A `rejected` result is
 * surfaced as a 403, not a 500: the agent refusing a path is an authorisation
 * outcome the operator needs to read, not an internal error.
 */
async function runFileCommand(
  args: RunFileCommandArgs,
  action: 'file-list' | 'file-read' | 'file-write' | 'file-delete',
  params: Record<string, unknown>,
): Promise<{ commandId: string; stdout: string; stderr: string }> {
  const { row } = await issueCommand({
    redis: args.redis,
    workspaceId: args.workspaceId,
    nodeId: args.nodeId,
    action,
    params,
    actor: args.actor,
    ip: args.ip,
  })
  const result = await awaitCommandResult(row.id, config.INFRA_FILE_COMMAND_WAIT_SECONDS)
  if (result.status === 'rejected') {
    throw errors.forbidden(result.stderr || `the agent refused ${action}`)
  }
  if (result.status !== 'ok') {
    throw errors.conflict(`file_${result.status}`, result.stderr || `${action} ended as ${result.status}`)
  }
  return { commandId: row.id, stdout: result.stdout, stderr: result.stderr }
}

export async function listFiles(
  args: RunFileCommandArgs,
  path: string,
): Promise<{ path: string; truncated: boolean; items: FileEntry[]; commandId: string }> {
  const res = await runFileCommand(args, 'file-list', { path })
  try {
    const parsed = JSON.parse(res.stdout) as { path: string; truncated: boolean; items: FileEntry[] }
    return { ...parsed, commandId: res.commandId }
  } catch {
    throw errors.internal('agent returned an unreadable directory listing')
  }
}

export async function readFile(
  args: RunFileCommandArgs,
  path: string,
  maxBytes: number,
): Promise<{ path: string; content: string; truncated: string | null; commandId: string }> {
  const res = await runFileCommand(args, 'file-read', {
    path,
    maxBytes: Math.min(maxBytes, config.INFRA_FILE_INLINE_MAX_BYTES),
  })
  // the agent reports a truncation on stderr rather than failing the read — a
  // 2 GB log should show its first megabyte, not an error
  return { path, content: res.stdout, truncated: res.stderr || null, commandId: res.commandId }
}

export async function writeFile(
  args: RunFileCommandArgs,
  path: string,
  contentBase64: string,
  mode?: string,
): Promise<{ path: string; commandId: string; detail: string }> {
  const bytes = Buffer.byteLength(contentBase64, 'base64')
  if (bytes > config.INFRA_FILE_INLINE_MAX_BYTES) {
    throw errors.badRequest(
      'file_too_large',
      `inline writes are capped at ${config.INFRA_FILE_INLINE_MAX_BYTES} bytes — use a transfer for anything larger`,
    )
  }
  const res = await runFileCommand(args, 'file-write', { path, contentBase64, ...(mode ? { mode } : {}) })
  return { path, commandId: res.commandId, detail: res.stdout }
}

export async function deleteFile(args: RunFileCommandArgs, path: string): Promise<{ path: string; commandId: string }> {
  const res = await runFileCommand(args, 'file-delete', { path })
  return { path, commandId: res.commandId }
}

// ---- chunked transfers ---------------------------------------------------------------------

export interface PartUrl {
  partNumber: number
  url: string
}

const partCount = (size: number, partSize: number): number => Math.max(1, Math.ceil(size / partSize))

async function signParts(transfer: TransferRow, from: number, to: number): Promise<PartUrl[]> {
  const urls: PartUrl[] = []
  for (let partNumber = from; partNumber <= to; partNumber += 1) {
    urls.push({
      partNumber,
      url: await getSignedUrl(
        s3(),
        new UploadPartCommand({
          Bucket: config.S3_BUCKET,
          Key: transfer.objectKey,
          UploadId: transfer.uploadId!,
          PartNumber: partNumber,
        }),
        { expiresIn: config.INFRA_TRANSFER_URL_TTL_SECONDS },
      ),
    })
  }
  return urls
}

export const serializeTransfer = (row: TransferRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  nodeId: row.nodeId,
  direction: row.direction,
  path: row.path,
  sizeBytes: row.sizeBytes,
  partSizeBytes: row.partSizeBytes,
  partCount: row.sizeBytes ? partCount(row.sizeBytes, row.partSizeBytes) : null,
  /** which parts object storage has already accepted — the resume ledger */
  completedParts: (row.parts as Array<{ partNumber: number }>).map((p) => p.partNumber).sort((a, b) => a - b),
  status: row.status,
  commandId: row.commandId,
  error: row.error,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function loadTransfer(workspaceId: string, id: string): Promise<TransferRow> {
  const [row] = await db
    .select()
    .from(infraFileTransfers)
    .where(and(eq(infraFileTransfers.id, id), eq(infraFileTransfers.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('file transfer', id)
  return row
}

export async function listTransfers(workspaceId: string, nodeId: string, limit: number): Promise<TransferRow[]> {
  return db
    .select()
    .from(infraFileTransfers)
    .where(and(eq(infraFileTransfers.workspaceId, workspaceId), eq(infraFileTransfers.nodeId, nodeId)))
    .orderBy(desc(infraFileTransfers.createdAt))
    .limit(limit)
}

export interface StartUploadArgs {
  workspaceId: string
  nodeId: string
  path: string
  sizeBytes: number
  userId: string
}

/**
 * Browser → storage leg. Returns one presigned URL per part; the client PUTs them
 * in any order and re-requests URLs for the ones that failed. Nothing reaches the
 * host until `completeUpload` — an abandoned upload is object-storage garbage, not
 * a half-written file on a production box.
 */
export async function startUpload(args: StartUploadArgs): Promise<{ transfer: TransferRow; parts: PartUrl[] }> {
  requireStorage()
  await ensureBucket()
  if (args.sizeBytes > config.INFRA_TRANSFER_MAX_BYTES) {
    throw errors.badRequest('file_too_large', `transfers are capped at ${config.INFRA_TRANSFER_MAX_BYTES} bytes`)
  }
  const partSize = config.INFRA_TRANSFER_PART_SIZE_BYTES
  const [row] = await db
    .insert(infraFileTransfers)
    .values({
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      direction: 'upload',
      path: args.path,
      objectKey: 'pending',
      partSizeBytes: partSize,
      sizeBytes: args.sizeBytes,
      createdBy: args.userId,
    })
    .returning()
  if (!row) throw errors.internal('file transfer insert failed')

  const objectKey = transferKey(args.workspaceId, row.id, args.path)
  const created = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: config.S3_BUCKET, Key: objectKey }),
  )
  const [transfer] = await db
    .update(infraFileTransfers)
    .set({ objectKey, uploadId: created.UploadId ?? null })
    .where(eq(infraFileTransfers.id, row.id))
    .returning()
  if (!transfer?.uploadId) throw errors.internal('object storage did not return a multipart upload id')

  return { transfer, parts: await signParts(transfer, 1, partCount(args.sizeBytes, partSize)) }
}

/** Re-sign a range of parts — the resume call after a network drop. */
export async function resignParts(transfer: TransferRow, partNumbers: number[]): Promise<PartUrl[]> {
  if (transfer.direction !== 'upload' || !transfer.uploadId) {
    throw errors.badRequest('not_resumable', 'only an in-progress upload has parts to re-sign')
  }
  const urls: PartUrl[] = []
  for (const partNumber of partNumbers) urls.push(...(await signParts(transfer, partNumber, partNumber)))
  return urls
}

/** Record an accepted part. Idempotent — a re-uploaded part replaces its etag. */
export async function recordPart(transfer: TransferRow, partNumber: number, etag: string): Promise<TransferRow> {
  const parts = (transfer.parts as Array<{ partNumber: number; etag: string }>).filter(
    (p) => p.partNumber !== partNumber,
  )
  parts.push({ partNumber, etag })
  const [row] = await db
    .update(infraFileTransfers)
    .set({ parts: parts.sort((a, b) => a.partNumber - b.partNumber) })
    .where(eq(infraFileTransfers.id, transfer.id))
    .returning()
  return row ?? transfer
}

export interface CompleteUploadArgs {
  redis: Redis
  transfer: TransferRow
  actor: CommandActor
  sha256?: string
  mode?: string
  ip?: string
}

/**
 * Complete the object, then hand the node a presigned GET and let it pull. The
 * command is signed and allowlisted like any other actuation, so a transfer to a
 * path the node has not opted into fails here rather than on the host.
 */
export async function completeUpload(args: CompleteUploadArgs): Promise<TransferRow> {
  const { transfer } = args
  const parts = transfer.parts as Array<{ partNumber: number; etag: string }>
  const expected = transfer.sizeBytes ? partCount(transfer.sizeBytes, transfer.partSizeBytes) : parts.length
  if (parts.length < expected) {
    throw errors.badRequest(
      'parts_missing',
      `${parts.length} of ${expected} parts uploaded — re-sign the missing ones and finish them first`,
    )
  }
  await s3().send(
    new CompleteMultipartUploadCommand({
      Bucket: config.S3_BUCKET,
      Key: transfer.objectKey,
      UploadId: transfer.uploadId!,
      MultipartUpload: {
        Parts: parts
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
      },
    }),
  )
  await db
    .update(infraFileTransfers)
    .set({ status: 'transferring' })
    .where(eq(infraFileTransfers.id, transfer.id))

  const url = await getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: transfer.objectKey }),
    { expiresIn: config.INFRA_TRANSFER_URL_TTL_SECONDS },
  )

  try {
    const { row } = await issueCommand({
      redis: args.redis,
      workspaceId: transfer.workspaceId,
      nodeId: transfer.nodeId,
      action: 'file-fetch',
      params: {
        path: transfer.path,
        url,
        ...(args.sha256 ? { sha256: args.sha256 } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
        ...(transfer.sizeBytes ? { maxBytes: transfer.sizeBytes } : {}),
      },
      actor: args.actor,
      ip: args.ip,
      timeoutMs: config.INFRA_TRANSFER_URL_TTL_SECONDS * 1000 > 600_000 ? 600_000 : config.INFRA_TRANSFER_URL_TTL_SECONDS * 1000,
    })
    const [updated] = await db
      .update(infraFileTransfers)
      .set({ commandId: row.id })
      .where(eq(infraFileTransfers.id, transfer.id))
      .returning()
    return updated ?? transfer
  } catch (err) {
    const [failed] = await db
      .update(infraFileTransfers)
      .set({ status: 'failed', error: (err as Error).message })
      .where(eq(infraFileTransfers.id, transfer.id))
      .returning()
    // the object is complete but nothing will ever read it — drop it rather than
    // leaving a copy of the file in storage after a refused command
    await deleteObject(transfer.objectKey).catch(() => {})
    void failed
    throw err
  }
}

export interface StartDownloadArgs {
  redis: Redis
  workspaceId: string
  nodeId: string
  path: string
  userId: string
  actor: CommandActor
  ip?: string
}

/**
 * Node → storage → browser. The host PUTs to a presigned URL and the caller gets
 * a presigned GET for the same object; the plane never sees the bytes.
 */
export async function startDownload(args: StartDownloadArgs): Promise<{ transfer: TransferRow; downloadUrl: string }> {
  requireStorage()
  await ensureBucket()
  const [row] = await db
    .insert(infraFileTransfers)
    .values({
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      direction: 'download',
      path: args.path,
      objectKey: 'pending',
      partSizeBytes: config.INFRA_TRANSFER_PART_SIZE_BYTES,
      createdBy: args.userId,
      status: 'transferring',
    })
    .returning()
  if (!row) throw errors.internal('file transfer insert failed')
  const objectKey = transferKey(args.workspaceId, row.id, args.path)
  await db.update(infraFileTransfers).set({ objectKey }).where(eq(infraFileTransfers.id, row.id))

  const putUrl = await getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: config.S3_BUCKET, Key: objectKey }),
    { expiresIn: config.INFRA_TRANSFER_URL_TTL_SECONDS },
  )
  const { row: command } = await issueCommand({
    redis: args.redis,
    workspaceId: args.workspaceId,
    nodeId: args.nodeId,
    action: 'file-push',
    params: { path: args.path, url: putUrl, maxBytes: config.INFRA_TRANSFER_MAX_BYTES },
    actor: args.actor,
    ip: args.ip,
    timeoutMs: 600_000,
  })
  const [transfer] = await db
    .update(infraFileTransfers)
    .set({ commandId: command.id })
    .where(eq(infraFileTransfers.id, row.id))
    .returning()
  const downloadUrl = await getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: objectKey }),
    { expiresIn: config.INFRA_TRANSFER_URL_TTL_SECONDS },
  )
  return { transfer: transfer ?? row, downloadUrl }
}

/**
 * Settle a transfer from its command's outcome. Called on read rather than on a
 * timer: the command row is already the durable record, so the transfer row only
 * needs to catch up when someone is looking at it.
 */
export async function refreshTransfer(transfer: TransferRow): Promise<TransferRow> {
  if (!transfer.commandId || transfer.status === 'completed' || transfer.status === 'aborted') return transfer
  const result = await awaitCommandResult(transfer.commandId, 0)
  if (result.status === 'pending' || result.status === 'dispatched') return transfer
  const [row] = await db
    .update(infraFileTransfers)
    .set({
      status: result.status === 'ok' ? 'completed' : 'failed',
      error: result.status === 'ok' ? null : result.stderr || `command ${result.status}`,
    })
    .where(eq(infraFileTransfers.id, transfer.id))
    .returning()
  return row ?? transfer
}

export async function abortTransfer(transfer: TransferRow): Promise<TransferRow> {
  if (transfer.direction === 'upload' && transfer.uploadId) {
    await s3()
      .send(
        new AbortMultipartUploadCommand({
          Bucket: config.S3_BUCKET,
          Key: transfer.objectKey,
          UploadId: transfer.uploadId,
        }),
      )
      .catch(() => {})
  }
  const [row] = await db
    .update(infraFileTransfers)
    .set({ status: 'aborted' })
    .where(eq(infraFileTransfers.id, transfer.id))
    .returning()
  return row ?? transfer
}
