import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { PRIVATE_V4, loadAllowlist } from '../../lib/ssrf.js'

/**
 * K6_TESTING §33 — what a load generator may dial.
 *
 * `guardedFetch` cannot protect this feature: the load generator opens its own
 * sockets, inside a container, and in script mode the program names any host it
 * likes. So the guard is handed to the engine as a list of address ranges it
 * must refuse, enforced where the connection is made — after DNS, so a public
 * name that resolves to a private address is refused too.
 *
 * The list is the SAME policy `assertPublicTarget` applies to every other
 * outbound request: private, loopback, link-local and reserved ranges are
 * closed, and the workspace's Server Egress allow-list opens specific holes.
 * A load test can therefore reach exactly what the API proxy can reach — it is
 * not a second, wider door.
 */

/** Never opened, whatever the allow-list says: the cloud metadata range. */
const NEVER_OPEN = '169.254.0.0/16'

const BLOCKED_V6 = ['::1/128', 'fc00::/7', 'fe80::/10']

type Range = [start: number, end: number]

const ipToInt = (ip: string): number => ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0)

const intToIp = (n: number): string =>
  [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256].join('.')

function cidrRange(cidr: string): Range | null {
  const [base, bitsRaw] = cidr.split('/')
  if (!base || isIP(base) !== 4) return null
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null
  const size = 2 ** (32 - bits)
  const start = Math.floor(ipToInt(base) / size) * size
  return [start, start + size - 1]
}

/** The smallest list of CIDR blocks covering exactly [start, end]. */
function rangeToCidrs([start, end]: Range): string[] {
  const out: string[] = []
  let cursor = start
  while (cursor <= end) {
    let size = 1
    // grow the block while it stays aligned and inside the range
    while (size < 2 ** 32 && cursor % (size * 2) === 0 && cursor + size * 2 - 1 <= end) size *= 2
    out.push(`${intToIp(cursor)}/${32 - Math.log2(size)}`)
    cursor += size
  }
  return out
}

function subtract(range: Range, hole: Range): Range[] {
  if (hole[1] < range[0] || hole[0] > range[1]) return [range]
  const out: Range[] = []
  if (hole[0] > range[0]) out.push([range[0], hole[0] - 1])
  if (hole[1] < range[1]) out.push([hole[1] + 1, range[1]])
  return out
}

/** `blocked` minus every `open` block, as CIDRs. Pure — exported for the tests. */
export function subtractCidrs(blocked: string[], open: string[]): string[] {
  const holes = open.map(cidrRange).filter((r): r is Range => r !== null)
  const out: string[] = []
  for (const cidr of blocked) {
    const base = cidrRange(cidr)
    if (!base) continue
    let ranges: Range[] = [base]
    for (const hole of holes) ranges = ranges.flatMap((r) => subtract(r, hole))
    for (const r of ranges) out.push(...rangeToCidrs(r))
  }
  return out
}

/** The IPv4 blocks a workspace's allow-list opens. Hostname entries are resolved now. */
async function allowlistBlocks(workspaceId: string): Promise<string[]> {
  const blocks: string[] = []
  for (const entry of await loadAllowlist(workspaceId)) {
    if (entry.includes('/')) {
      if (cidrRange(entry)) blocks.push(entry)
    } else if (isIP(entry) === 4) {
      blocks.push(`${entry}/32`)
    } else if (isIP(entry) === 0) {
      try {
        for (const address of await lookup(entry, { all: true, family: 4 })) blocks.push(`${address.address}/32`)
      } catch {
        // unresolvable from here: it opens nothing, and the run will say it could not connect
      }
    }
  }
  return blocks
}

/** The ranges a run in this workspace must refuse to dial. */
export async function blockedCidrsFor(workspaceId: string): Promise<string[]> {
  const open = await allowlistBlocks(workspaceId)
  const closable = PRIVATE_V4.filter((cidr) => cidr !== NEVER_OPEN)
  return [NEVER_OPEN, ...subtractCidrs(closable, open), ...BLOCKED_V6]
}

// ---- L4: the script-mode host list -------------------------------------------------

/** A declared host and the addresses it had when the run started — written into the generator's hosts file. */
export interface HostPin {
  host: string
  ips: string[]
}

export interface AllowOnly {
  blockedCidrs: string[]
  pins: HostPin[]
}

const MAX_PINNED_IPS = 8

const inAnyCidr = (ip: string, cidrs: string[]): boolean => {
  const n = ipToInt(ip)
  return cidrs.some((cidr) => {
    const range = cidrRange(cidr)
    return range !== null && n >= range[0] && n <= range[1]
  })
}

/** Everything EXCEPT these addresses, as CIDRs — and all of IPv6. Pure — exported for the tests. */
export function allowOnlyCidrs(openIps: string[]): string[] {
  return [...subtractCidrs(['0.0.0.0/0'], openIps.map((ip) => `${ip}/32`)), '::/0']
}

/**
 * The ranges a script-mode run must refuse to dial: everything but the hosts
 * its test declares.
 *
 * The engine has no "only these hosts" option, and a script names any URL it
 * likes. But it does refuse addresses, at dial time, after DNS — so the list of
 * allowed HOSTS is resolved here into addresses, and the engine is told to
 * refuse the complement. The same addresses are pinned in the generator's hosts
 * file, so the name it resolves is the name that was checked.
 *
 * This is an address rule standing in for a host rule, and the difference is
 * real: another site served from the same address (a shared CDN edge) is
 * reachable too. It narrows "any public host" to "the machines behind the
 * hosts you declared"; it does not tell two tenants of one address apart.
 *
 * The private-range policy still holds underneath: a declared host that
 * resolves to an address the workspace's egress list does not open is refused
 * here, by name, before a container exists.
 */
export async function allowOnlyFor(workspaceId: string, hosts: string[]): Promise<AllowOnly> {
  const closed = (await blockedCidrsFor(workspaceId)).filter((cidr) => !cidr.includes(':'))
  const pins: HostPin[] = []
  for (const host of hosts) {
    const family = isIP(host)
    if (family === 6) throw new Error(`${host}: an IPv6 address cannot be on a script's host list — name the host, or use its IPv4 address`)
    let ips: string[]
    if (family === 4) {
      ips = [host]
    } else {
      try {
        ips = (await lookup(host, { all: true, family: 4 })).map((a) => a.address).slice(0, MAX_PINNED_IPS)
      } catch {
        ips = []
      }
      if (ips.length === 0) throw new Error(`${host} did not resolve to an IPv4 address, so the script could not reach it. Nothing was sent.`)
    }
    const open = ips.filter((ip) => !inAnyCidr(ip, closed))
    if (open.length === 0) {
      throw new Error(
        `${host} resolves to ${ips.join(', ')}, which is a private address this workspace's Server Egress list does not open. Nothing was sent.`,
      )
    }
    pins.push({ host, ips: open })
  }
  return { blockedCidrs: allowOnlyCidrs(pins.flatMap((p) => p.ips)), pins: pins.filter((p) => isIP(p.host) === 0) }
}
