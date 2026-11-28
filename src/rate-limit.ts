import { isIPv6 } from 'node:net'
import { getRedisClient, type Redis } from './redisClient'

// An optional limit on how often one client can use the endpoints that make or
// look up share links, so that links can't be guessed by brute force and
// channels and TURN credentials can't be made in bulk. Off unless
// RATE_LIMIT_ENABLED=true. See the README for the settings.

export type Bucket = 'lookup' | 'create' | 'ice'

export type RateLimitConfig = {
  enabled: boolean
  windowSeconds: number
  limits: Record<Bucket, number>
  // How many reverse proxies sit in front of the app and append to
  // X-Forwarded-For. 0 trusts no header: the client is whoever connected.
  proxyHops: number
}

function integer(
  value: string | undefined,
  fallback: number,
  minimum: number,
): number {
  const number = Number(value)
  return value !== undefined && Number.isInteger(number) && number >= minimum
    ? number
    : fallback
}

// Read per call, like the other settings, so they can change without a rebuild.
export function readConfig(
  env: Record<string, string | undefined> = process.env,
): RateLimitConfig {
  return {
    enabled: env.RATE_LIMIT_ENABLED === 'true',
    windowSeconds: integer(env.RATE_LIMIT_WINDOW, 60, 1),
    limits: {
      lookup: integer(env.RATE_LIMIT_LOOKUPS, 60, 1),
      create: integer(env.RATE_LIMIT_CREATES, 30, 1),
      ice: integer(env.RATE_LIMIT_ICE, 60, 1),
    },
    proxyHops: integer(env.RATE_LIMIT_PROXY_HOPS, 0, 0),
  }
}

// The address to count a request against. With `hops` trusted proxies each one
// appends the address it saw to X-Forwarded-For, so the client is `hops` entries
// from the right; anything to its left is whatever the client claimed.
export function clientAddress(
  forwardedFor: string | null,
  peer: string | undefined,
  hops: number,
): string {
  if (hops > 0 && forwardedFor) {
    const chain = forwardedFor
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    const entry = chain[chain.length - hops]
    if (entry) return entry
  }
  return peer ?? 'unknown'
}

// One person can have a whole /64 of IPv6 addresses, so those count together.
// IPv4-mapped addresses count as the IPv4 address.
export function normalizeAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return mapped[1]
  const bare = address.split('%')[0]
  if (!isIPv6(bare)) return address

  const [head, tail] = bare.split('::')
  const groups = (part: string | undefined) => (part ? part.split(':') : [])
  const front = groups(head)
  const back = groups(tail)
  // A trailing dotted IPv4 part stands for two groups.
  const width = (list: string[]) =>
    list.reduce((sum, group) => sum + (group.includes('.') ? 2 : 1), 0)
  const full =
    tail === undefined
      ? front
      : [
          ...front,
          ...Array<string>(8 - width(front) - width(back)).fill('0'),
          ...back,
        ]
  const prefix = full
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''))
  return `${prefix.join(':')}::/64`
}

export interface RateLimitStore {
  // Counts one more request under `key` in a window that starts with the first
  // one, and says how many there have been and when the window ends.
  hit(
    key: string,
    windowSeconds: number,
  ): Promise<{ count: number; retryAfter: number }>
}

// Counts and starts the window in one step, so a crash can't leave a counter
// that never expires.
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('TTL', KEYS[1]) }
`

export function redisStore(redis: Pick<Redis, 'eval'>): RateLimitStore {
  return {
    async hit(key, windowSeconds) {
      const [count, ttl] = (await redis.eval(
        HIT_SCRIPT,
        1,
        key,
        windowSeconds,
      )) as [number, number]
      return { count, retryAfter: ttl > 0 ? ttl : windowSeconds }
    },
  }
}

const MAX_KEYS = 100_000

// For a single instance without Redis. Counters are kept in memory, and the
// oldest are dropped if there are ever very many.
export function memoryStore(now: () => number = Date.now): RateLimitStore {
  const windows = new Map<string, { count: number; resetAt: number }>()
  return {
    async hit(key, windowSeconds) {
      const time = now()
      let entry = windows.get(key)
      if (!entry || entry.resetAt <= time) {
        windows.delete(key)
        entry = { count: 0, resetAt: time + windowSeconds * 1000 }
        windows.set(key, entry)
        if (windows.size > MAX_KEYS) {
          windows.delete(windows.keys().next().value as string)
        }
      }
      entry.count++
      return {
        count: entry.count,
        retryAfter: Math.max(1, Math.ceil((entry.resetAt - time) / 1000)),
      }
    },
  }
}

export type Decision =
  | { allowed: true }
  | { allowed: false; retryAfter: number }

export async function checkRateLimit(
  bucket: Bucket,
  address: string,
  { config, store }: { config: RateLimitConfig; store: RateLimitStore },
): Promise<Decision> {
  try {
    const { count, retryAfter } = await store.hit(
      `ratelimit:${bucket}:${normalizeAddress(address)}`,
      config.windowSeconds,
    )
    return count > config.limits[bucket]
      ? { allowed: false, retryAfter }
      : { allowed: true }
  } catch (error) {
    // A broken store must not take the site down with it.
    console.error('[RateLimit] not limiting, the store failed:', error)
    return { allowed: true }
  }
}

let store: RateLimitStore | undefined

// Redis when the app uses it (so several instances share the counts),
// otherwise memory.
function defaultStore(): RateLimitStore {
  store ??= process.env.REDIS_URL ? redisStore(getRedisClient()) : memoryStore()
  return store
}

// For the request being handled: how many seconds to wait if the client is over
// its limit for `bucket`, or null if it may go ahead (or limiting is off).
export async function rateLimited(bucket: Bucket): Promise<number | null> {
  const config = readConfig()
  if (!config.enabled) return null

  const { getRequest, getRequestIP } =
    await import('@tanstack/react-start/server')
  const address = clientAddress(
    getRequest().headers.get('x-forwarded-for'),
    getRequestIP(),
    config.proxyHops,
  )
  const decision = await checkRateLimit(bucket, address, {
    config,
    store: defaultStore(),
  })
  return decision.allowed ? null : decision.retryAfter
}

// The same, as the response an API route should answer with.
export async function limitRequest(bucket: Bucket): Promise<Response | null> {
  const retryAfter = await rateLimited(bucket)
  return retryAfter === null
    ? null
    : Response.json(
        { error: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      )
}
