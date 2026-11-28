// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkRateLimit,
  clientAddress,
  memoryStore,
  normalizeAddress,
  readConfig,
  redisStore,
  type RateLimitConfig,
  type RateLimitStore,
} from '../../src/rate-limit'

describe('readConfig', () => {
  it('is off, with sensible limits, unless configured', () => {
    expect(readConfig({})).toEqual({
      enabled: false,
      windowSeconds: 60,
      limits: { lookup: 60, create: 30, ice: 60 },
      proxyHops: 0,
    })
  })

  it('reads the settings, ignoring values that make no sense', () => {
    expect(
      readConfig({
        RATE_LIMIT_ENABLED: 'true',
        RATE_LIMIT_WINDOW: '10',
        RATE_LIMIT_LOOKUPS: '5',
        RATE_LIMIT_CREATES: '6',
        RATE_LIMIT_ICE: '7',
        RATE_LIMIT_PROXY_HOPS: '2',
      }),
    ).toEqual({
      enabled: true,
      windowSeconds: 10,
      limits: { lookup: 5, create: 6, ice: 7 },
      proxyHops: 2,
    })
    expect(
      readConfig({
        RATE_LIMIT_ENABLED: 'yes',
        RATE_LIMIT_WINDOW: '0',
        RATE_LIMIT_LOOKUPS: '-3',
        RATE_LIMIT_CREATES: 'many',
        RATE_LIMIT_ICE: '1.5',
        RATE_LIMIT_PROXY_HOPS: '',
      }),
    ).toEqual(readConfig({}))
  })
})

describe('clientAddress', () => {
  it('is the connecting address unless proxies are trusted', () => {
    expect(clientAddress('1.1.1.1', '10.0.0.1', 0)).toBe('10.0.0.1')
    expect(clientAddress(null, '10.0.0.1', 1)).toBe('10.0.0.1')
    expect(clientAddress(null, undefined, 0)).toBe('unknown')
  })

  it('counts back from the right through the trusted proxies', () => {
    // A client's own claim comes first; each trusted proxy appends what it saw.
    const header = 'spoofed, 203.0.113.9, 198.51.100.4'
    expect(clientAddress(header, '10.0.0.1', 1)).toBe('198.51.100.4')
    expect(clientAddress(header, '10.0.0.1', 2)).toBe('203.0.113.9')
    expect(clientAddress(header, '10.0.0.1', 3)).toBe('spoofed')
    // More proxies than entries, or an empty header: use who connected.
    expect(clientAddress(header, '10.0.0.1', 4)).toBe('10.0.0.1')
    expect(clientAddress(' , ', '10.0.0.1', 1)).toBe('10.0.0.1')
  })
})

describe('normalizeAddress', () => {
  it('leaves IPv4 addresses alone and treats mapped ones as IPv4', () => {
    expect(normalizeAddress('203.0.113.9')).toBe('203.0.113.9')
    expect(normalizeAddress('::ffff:203.0.113.9')).toBe('203.0.113.9')
    expect(normalizeAddress('unknown')).toBe('unknown')
  })

  it('counts an IPv6 /64 as one client', () => {
    const same = [
      '2001:db8:1:2::1',
      '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd',
      '2001:DB8:1:2:ffff::',
      '2001:db8:1:2::1%eth0',
    ]
    for (const address of same) {
      expect(normalizeAddress(address)).toBe('2001:db8:1:2::/64')
    }
    expect(normalizeAddress('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64')
    expect(normalizeAddress('::1')).toBe('0:0:0:0::/64')
    expect(normalizeAddress('fe80::1')).toBe('fe80:0:0:0::/64')
    expect(normalizeAddress('64:ff9b::192.0.2.33')).toBe('64:ff9b:0:0::/64')
    expect(normalizeAddress('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
  })
})

describe('memoryStore', () => {
  it('counts within a window and starts a new one when it ends', async () => {
    let now = 1_000_000
    const store = memoryStore(() => now)
    expect(await store.hit('a', 60)).toEqual({ count: 1, retryAfter: 60 })
    now += 10_500
    expect(await store.hit('a', 60)).toEqual({ count: 2, retryAfter: 50 })
    expect(await store.hit('b', 60)).toEqual({ count: 1, retryAfter: 60 })

    now += 50_000
    expect(await store.hit('a', 60)).toEqual({ count: 1, retryAfter: 60 })
  })

  it('never says to retry in less than a second', async () => {
    let now = 0
    const store = memoryStore(() => now)
    await store.hit('a', 1)
    now = 999.9
    expect((await store.hit('a', 1)).retryAfter).toBe(1)
  })

  it('works with the real clock', async () => {
    expect((await memoryStore().hit('a', 5)).count).toBe(1)
  })

  it('forgets the oldest counters if there are very many', async () => {
    const store = memoryStore(() => 0)
    await store.hit('first', 60)
    for (let i = 0; i < 100_000; i++) await store.hit(`k${i}`, 60)
    expect((await store.hit('first', 60)).count).toBe(1)
    expect((await store.hit('k99999', 60)).count).toBe(2)
  })
})

describe('redisStore', () => {
  it('counts with one script and says when the window ends', async () => {
    const calls: unknown[][] = []
    const redis = {
      eval: vi.fn(async (...args: unknown[]) => {
        calls.push(args)
        return [3, 42]
      }),
    }
    const store = redisStore(redis as never)
    expect(await store.hit('ratelimit:lookup:1.2.3.4', 60)).toEqual({
      count: 3,
      retryAfter: 42,
    })
    expect(calls[0].slice(1)).toEqual([1, 'ratelimit:lookup:1.2.3.4', 60])
    expect(String(calls[0][0])).toContain("redis.call('INCR'")
  })

  it('falls back to the whole window if the key has no time left', async () => {
    const store = redisStore({ eval: async () => [1, -1] } as never)
    expect((await store.hit('k', 60)).retryAfter).toBe(60)
  })
})

describe('checkRateLimit', () => {
  const config: RateLimitConfig = {
    enabled: true,
    windowSeconds: 60,
    limits: { lookup: 2, create: 1, ice: 3 },
    proxyHops: 0,
  }
  const counting = (): RateLimitStore & { keys: string[] } => {
    const counts = new Map<string, number>()
    const keys: string[] = []
    return {
      keys,
      async hit(key) {
        keys.push(key)
        counts.set(key, (counts.get(key) ?? 0) + 1)
        return { count: counts.get(key)!, retryAfter: 17 }
      },
    }
  }

  it('allows up to the limit for each bucket and address, then says when to retry', async () => {
    const store = counting()
    const check = (bucket: 'lookup' | 'create' | 'ice', address: string) =>
      checkRateLimit(bucket, address, { config, store })

    expect(await check('lookup', '1.1.1.1')).toEqual({ allowed: true })
    expect(await check('lookup', '1.1.1.1')).toEqual({ allowed: true })
    expect(await check('lookup', '1.1.1.1')).toEqual({
      allowed: false,
      retryAfter: 17,
    })
    // Another address, and another bucket, have their own counts.
    expect(await check('lookup', '2.2.2.2')).toEqual({ allowed: true })
    expect(await check('create', '1.1.1.1')).toEqual({ allowed: true })
    expect(await check('create', '1.1.1.1')).toMatchObject({ allowed: false })
    expect(store.keys[0]).toBe('ratelimit:lookup:1.1.1.1')
  })

  it('counts addresses in one IPv6 /64 together', async () => {
    const store = counting()
    const check = (address: string) =>
      checkRateLimit('create', address, { config, store })
    expect(await check('2001:db8:1:2::1')).toEqual({ allowed: true })
    expect(await check('2001:db8:1:2::2')).toMatchObject({ allowed: false })
  })

  describe('when the store fails', () => {
    beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}))
    afterEach(() => vi.restoreAllMocks())

    it('lets the request through, and says so', async () => {
      const store: RateLimitStore = {
        hit: async () => {
          throw new Error('Redis is down')
        },
      }
      expect(
        await checkRateLimit('lookup', '1.1.1.1', { config, store }),
      ).toEqual({ allowed: true })
      expect(console.error).toHaveBeenCalledWith(
        '[RateLimit] not limiting, the store failed:',
        new Error('Redis is down'),
      )
    })
  })
})
