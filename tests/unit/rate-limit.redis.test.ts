// @vitest-environment node

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import Redis from 'ioredis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { redisStore } from '../../src/rate-limit'

// The counting script runs inside Redis, so the fake used elsewhere can't show
// that it works. This starts a real Redis for it, and is skipped where
// redis-server isn't installed.
const hasRedis = spawnSync('redis-server', ['--version']).status === 0

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

describe.skipIf(!hasRedis)('redisStore against a real Redis', () => {
  let server: ChildProcess
  let redis: Redis

  beforeAll(async () => {
    const port = await freePort()
    server = spawn(
      'redis-server',
      ['--port', String(port), '--save', '', '--appendonly', 'no'],
      { stdio: 'ignore' },
    )
    redis = new Redis({ port, host: '127.0.0.1', retryStrategy: () => 50 })
    await redis.ping()
  })

  afterAll(async () => {
    redis?.disconnect()
    server?.kill()
  })

  it('counts requests in a window that always expires', async () => {
    const store = redisStore(redis)
    expect(await store.hit('ratelimit:test:count', 30)).toEqual({
      count: 1,
      retryAfter: 30,
    })
    const second = await store.hit('ratelimit:test:count', 30)
    expect(second.count).toBe(2)
    expect(second.retryAfter).toBeGreaterThan(0)
    expect(second.retryAfter).toBeLessThanOrEqual(30)
    // Never a counter without an expiry, which would block a client for good.
    expect(await redis.ttl('ratelimit:test:count')).toBeGreaterThan(0)
  })

  it('starts a new window once the old one has ended', async () => {
    const store = redisStore(redis)
    await store.hit('ratelimit:test:expiry', 1)
    await store.hit('ratelimit:test:expiry', 1)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect((await store.hit('ratelimit:test:expiry', 1)).count).toBe(1)
  })

  it('counts every request exactly once, however many arrive together', async () => {
    const store = redisStore(redis)
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.hit('ratelimit:test:burst', 30)),
    )
    expect(results.map(({ count }) => count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    )
  })

  it('keeps separate keys separate', async () => {
    const store = redisStore(redis)
    await store.hit('ratelimit:test:a', 30)
    expect((await store.hit('ratelimit:test:b', 30)).count).toBe(1)
  })
})
