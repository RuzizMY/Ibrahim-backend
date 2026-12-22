import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { closeStorage, objectExists, putObject, s3Configured, sanitizeSegment } from '../../lib/storage.js'

/**
 * §16.1 model file uploads: multipart → S3 (minio in docker-compose) → opaque
 * `uploadRef` consumed by upload-kind model sources. Serving reads the object
 * in phase 5; until then the ref is only stored.
 *
 * The S3 plumbing lives in lib/storage.ts (shared with pipeline artifacts and
 * page attachments); this module owns only the model-specific allowlist and
 * key layout.
 */

export { s3Configured }

/** Model artifact formats we accept (content-type check per plan 12 task 1). */
const ALLOWED_EXTENSIONS = new Set([
  'onnx',
  'gguf',
  'pt',
  'pth',
  'bin',
  'safetensors',
  'pkl',
  'joblib',
  'zip',
  'tar',
  'gz',
  'json',
])

const ALLOWED_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/zip',
  'application/x-tar',
  'application/gzip',
  'application/x-gzip',
  'application/json',
])

export function checkUploadType(filename: string, contentType: string): void {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_CONTENT_TYPES.has(contentType.split(';')[0]!.trim().toLowerCase())) {
    throw errors.badRequest(
      'unsupported_file_type',
      `"${filename}" (${contentType}) is not a supported model file`,
      { allowedExtensions: [...ALLOWED_EXTENSIONS] },
    )
  }
}

export async function uploadModelFile(
  workspaceId: string,
  filename: string,
  contentType: string,
  body: Buffer,
): Promise<string> {
  const key = `model-uploads/${workspaceId}/${newId()}/${sanitizeSegment(filename)}`
  await putObject(key, body, contentType)
  return key
}

/** Deploy-time sanity check that an upload-kind source points at a real object. */
export const uploadExists = (key: string): Promise<boolean> => objectExists(key)

export const closeModelStore = closeStorage
