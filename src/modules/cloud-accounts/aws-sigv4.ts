import { createHash, createHmac } from 'node:crypto'

/**
 * Minimal AWS Signature V4 signer (§14.2). Signs a single request and returns
 * the headers to send. Only what the cloud-account driver needs: JSON/x-amz
 * POST calls to STS, Cost Explorer, and the Resource Groups Tagging API — all
 * JSON, no XML response parsing required.
 */

export interface AwsCreds {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

export interface SignInput {
  method: string
  url: string
  region: string
  service: string
  headers?: Record<string, string>
  body?: string
  /** amzDate override (YYYYMMDDTHHMMSSZ) — for deterministic tests */
  amzDate?: string
}

const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()

function amzNow(): string {
  return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
}

/** Returns the full header set (including Authorization) to attach to the request. */
export function signRequest(creds: AwsCreds, input: SignInput): Record<string, string> {
  const url = new URL(input.url)
  const amzDate = input.amzDate ?? amzNow()
  const dateStamp = amzDate.slice(0, 8)
  const body = input.body ?? ''
  const payloadHash = sha256Hex(body)

  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    ...Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  }
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken

  const signedHeaderNames = Object.keys(headers).sort()
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]!.trim()}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')

  const canonicalQuery = [...url.searchParams.entries()]
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')

  const canonicalRequest = [
    input.method.toUpperCase(),
    url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, input.region)
  const kService = hmac(kRegion, input.service)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  const out: Record<string, string> = { ...headers, authorization }
  // node fetch sets host itself; drop our lowercase copy to avoid a duplicate header
  delete out.host
  return out
}

const b64url = (s: string): string =>
  Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/**
 * EKS "k8s-aws-v1." bearer token — a presigned STS `GetCallerIdentity` URL with
 * the `x-k8s-aws-id` header (cluster name) as a signed header, base64url-encoded.
 * This is exactly what aws-iam-authenticator emits; the EKS API server replays
 * the URL to STS to authenticate the caller. Query-param (presigned) SigV4.
 */
export function eksK8sToken(creds: AwsCreds, region: string, clusterName: string, expiresSeconds = 60): string {
  const host = `sts.${region}.amazonaws.com`
  const amzDate = amzNow()
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${region}/sts/aws4_request`
  const signedHeaders = 'host;x-k8s-aws-id'

  const params: Record<string, string> = {
    Action: 'GetCallerIdentity',
    Version: '2011-06-15',
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${creds.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  }
  if (creds.sessionToken) params['X-Amz-Security-Token'] = creds.sessionToken

  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]!)}`)
    .join('&')
  const canonicalHeaders = `host:${host}\nx-k8s-aws-id:${clusterName}\n`
  const canonicalRequest = ['GET', '/', canonicalQuery, canonicalHeaders, signedHeaders, sha256Hex('')].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 'sts')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const url = `https://${host}/?${canonicalQuery}&X-Amz-Signature=${signature}`
  return `k8s-aws-v1.${b64url(url)}`
}
