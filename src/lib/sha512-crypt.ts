import { createHash, randomBytes } from 'node:crypto'

/**
 * SHA-512-crypt (`$6$`, Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512"), the
 * hash glibc's crypt(3) checks on every distribution — so nginx `auth_basic` accepts it
 * with no module and no extra package. Used for docs/BARE_HOST.md site basic auth: the
 * plane hashes the password and only the hash ever reaches the host.
 *
 * Default rounds (5000) on purpose: nginx re-checks the hash on EVERY request, so a
 * login-grade cost would be paid per asset. This guards a staging site, not an account.
 */

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const SALT_RE = /^[./A-Za-z0-9]{1,16}$/

const sha512 = (...parts: Buffer[]): Buffer => {
  const h = createHash('sha512')
  for (const p of parts) h.update(p)
  return h.digest()
}

/** `len` bytes of `digest` repeated, the P/S sequences of steps 16 and 20 */
const repeatTo = (digest: Buffer, len: number): Buffer => {
  const out = Buffer.alloc(len)
  for (let i = 0; i < len; i += 64) digest.copy(out, i, 0, Math.min(64, len - i))
  return out
}

/** the permuted byte order of step 22 for SHA-512 */
const ORDER: Array<[number, number, number]> = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13],
  [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41],
]

function b64from24(b2: number, b1: number, b0: number, n: number): string {
  let w = (b2 << 16) | (b1 << 8) | b0
  let out = ''
  for (let i = 0; i < n; i++) {
    out += ITOA64[w & 0x3f]
    w >>= 6
  }
  return out
}

export function sha512Crypt(password: string, salt?: string): string {
  const s = salt ?? Array.from(randomBytes(16), (b) => ITOA64[b & 0x3f]).join('')
  if (!SALT_RE.test(s)) throw new Error('salt must be 1–16 characters of [./A-Za-z0-9]')
  const P = Buffer.from(password, 'utf8')
  const S = Buffer.from(s, 'ascii')

  const B = sha512(P, S, P)
  const a = createHash('sha512').update(P).update(S)
  let n = P.length
  for (; n > 64; n -= 64) a.update(B)
  a.update(B.subarray(0, n))
  for (let i = P.length; i > 0; i >>= 1) a.update(i & 1 ? B : P)
  let C = a.digest()

  const DP = sha512(...Array<Buffer>(P.length).fill(P))
  const Pseq = repeatTo(DP, P.length)
  const DS = sha512(...Array<Buffer>(16 + C[0]!).fill(S))
  const Sseq = repeatTo(DS, S.length)

  for (let r = 0; r < 5000; r++) {
    const h = createHash('sha512')
    h.update(r & 1 ? Pseq : C)
    if (r % 3) h.update(Sseq)
    if (r % 7) h.update(Pseq)
    h.update(r & 1 ? C : Pseq)
    C = h.digest()
  }

  let enc = ''
  for (const [x, y, z] of ORDER) enc += b64from24(C[x]!, C[y]!, C[z]!, 4)
  enc += b64from24(0, 0, C[63]!, 2)
  return `$6$${s}$${enc}`
}
