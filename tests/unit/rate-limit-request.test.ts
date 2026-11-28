// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const start = vi.hoisted(() => ({
  getRequest: vi.fn(),
  getRequestIP: vi.fn(),
}))
const redis = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
}))
vi.mock('@tanstack/react-start/server', () => start)
vi.mock('../../src/redisClient', () => redis)

// The limiter remembers its store, so each test gets a fresh copy of it.
async function load() {
  vi.resetModules()
  return import('../../src/rate-limit')
}

const requestFrom = (forwardedFor?: string) =>
  new Request('http://localhost/api', {
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
  })

beforeEach(() => {
  start.getRequest.mockReturnValue(requestFrom())
  start.getRequestIP.mockReturnValue('9.9.9.9')
  vi.stubEnv('RATE_LIMIT_ENABLED', 'true')
  vi.stubEnv('RATE_LIMIT_LOOKUPS', '2')
  vi.stubEnv('REDIS_URL', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('rateLimited and limitRequest', () => {
  it('does nothing, and does not look at the request, unless enabled', async () => {
    vi.stubEnv('RATE_LIMIT_ENABLED', '')
    const { rateLimited, limitRequest } = await load()
    for (let i = 0; i < 5; i++) {
      expect(await rateLimited('lookup')).toBeNull()
      expect(await limitRequest('lookup')).toBeNull()
    }
    expect(start.getRequest).not.toHaveBeenCalled()
  })

  it('lets a client through up to its limit, then answers 429 with when to retry', async () => {
    const { rateLimited, limitRequest } = await load()
    expect(await rateLimited('lookup')).toBeNull()
    expect(await limitRequest('lookup')).toBeNull()

    const seconds = await rateLimited('lookup')
    expect(seconds).toBeGreaterThan(0)
    expect(seconds).toBeLessThanOrEqual(60)

    const refused = (await limitRequest('lookup'))!
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await refused.json()).toEqual({ error: 'Too many requests' })
    // Other kinds of request have their own allowance.
    expect(await limitRequest('create')).toBeNull()
  })

  it('counts clients separately, by the address the proxies report if trusted', async () => {
    vi.stubEnv('RATE_LIMIT_PROXY_HOPS', '1')
    const { limitRequest } = await load()
    const as = async (forwardedFor: string) => {
      start.getRequest.mockReturnValue(requestFrom(forwardedFor))
      return limitRequest('lookup')
    }
    expect(await as('spoofed, 5.5.5.5')).toBeNull()
    expect(await as('different spoof, 5.5.5.5')).toBeNull()
    // Same client behind the proxy, however it dresses up the header.
    expect(await as('yet another, 5.5.5.5')).not.toBeNull()
    // A different client is unaffected.
    expect(await as('spoofed, 6.6.6.6')).toBeNull()
  })

  it('ignores X-Forwarded-For unless proxies are trusted', async () => {
    const { limitRequest } = await load()
    for (const claimed of ['1.1.1.1', '2.2.2.2']) {
      start.getRequest.mockReturnValue(requestFrom(claimed))
      expect(await limitRequest('lookup')).toBeNull()
    }
    start.getRequest.mockReturnValue(requestFrom('3.3.3.3'))
    expect(await limitRequest('lookup')).not.toBeNull()
  })

  it('shares the counts through Redis when the app uses it', async () => {
    vi.stubEnv('REDIS_URL', 'redis://example')
    const counts = new Map<string, number>()
    const evaluate = vi.fn(
      async (_script: string, _keys: number, key: string) => {
        counts.set(key, (counts.get(key) ?? 0) + 1)
        return [counts.get(key), 30]
      },
    )
    redis.getRedisClient.mockReturnValue({ eval: evaluate })
    const { limitRequest } = await load()

    expect(await limitRequest('lookup')).toBeNull()
    expect(await limitRequest('lookup')).toBeNull()
    const refused = (await limitRequest('lookup'))!
    expect(refused.headers.get('retry-after')).toBe('30')
    expect(evaluate.mock.calls[0][2]).toBe('ratelimit:lookup:9.9.9.9')
    expect(redis.getRedisClient).toHaveBeenCalledTimes(1)
  })

  it('does not block anyone if the connecting address is unknown or Redis fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    start.getRequestIP.mockReturnValue(undefined)
    const { limitRequest } = await load()
    // Everyone unknown counts together, which at least bounds them.
    expect(await limitRequest('lookup')).toBeNull()

    vi.stubEnv('REDIS_URL', 'redis://example')
    redis.getRedisClient.mockReturnValue({
      eval: async () => {
        throw new Error('down')
      },
    })
    const second = await load()
    for (let i = 0; i < 5; i++)
      expect(await second.limitRequest('lookup')).toBeNull()
    vi.restoreAllMocks()
  })
})
