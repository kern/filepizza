import { spawn, spawnSync } from 'node:child_process'
import { test, expect } from './fixtures'

// The app on port 3001 has the rate limiter on with tiny limits (see
// playwright.config.ts): 3 lookups, 2 creates and 2 ICE requests per client and
// minute, where a client is whoever X-Forwarded-For names as the last hop.
const LIMITED = 'http://localhost:3001'
const hasBun = spawnSync('bun', ['--version']).status === 0

test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'The limiter does not depend on the browser engine',
)

const as = (client: string) => ({ headers: { 'X-Forwarded-For': client } })

test('lookups are refused with 429 once a client has made too many', async ({
  request,
}) => {
  const lookup = (client: string) =>
    request.get(`${LIMITED}/api/channel/nothing-here`, as(client))

  for (let i = 0; i < 3; i++)
    expect((await lookup('203.0.113.1')).status()).toBe(404)
  const refused = await lookup('203.0.113.1')
  expect(refused.status()).toBe(429)
  expect(Number(refused.headers()['retry-after'])).toBeGreaterThan(0)
  expect(await refused.json()).toEqual({ error: 'Too many requests' })

  // Someone else is not affected.
  expect((await lookup('203.0.113.2')).status()).toBe(404)
})

test('the download page and the API share one allowance, so a link cannot be guessed either way', async ({
  request,
}) => {
  const client = '203.0.113.3'
  expect(
    (await request.get(`${LIMITED}/api/channel/a`, as(client))).status(),
  ).toBe(404)
  expect(
    (await request.get(`${LIMITED}/download/b`, as(client))).status(),
  ).toBe(404)
  expect(
    (
      await request.post(`${LIMITED}/api/destroy`, {
        ...as(client),
        data: { slug: 'c' },
      })
    ).status(),
  ).toBe(200)

  const page = await request.get(`${LIMITED}/download/d`, as(client))
  expect(page.status()).toBe(429)
  expect(Number(page.headers()['retry-after'])).toBeGreaterThan(0)
  expect(await page.text()).toContain('The oven needs a minute')
  expect(
    (await request.get(`${LIMITED}/api/channel/e`, as(client))).status(),
  ).toBe(429)
})

test('creating channels and asking for ICE servers have their own limits', async ({
  request,
}) => {
  const client = '203.0.113.4'
  for (let i = 0; i < 2; i++) {
    expect(
      (
        await request.post(`${LIMITED}/api/ice`, { ...as(client), data: {} })
      ).status(),
    ).toBe(200)
    expect(
      (
        await request.post(`${LIMITED}/api/create`, {
          ...as(client),
          data: { uploaderPeerID: `peer-${i}` },
        })
      ).status(),
    ).toBe(200)
  }
  expect(
    (
      await request.post(`${LIMITED}/api/ice`, { ...as(client), data: {} })
    ).status(),
  ).toBe(429)
  expect(
    (
      await request.post(`${LIMITED}/api/create`, {
        ...as(client),
        data: { uploaderPeerID: 'peer-x' },
      })
    ).status(),
  ).toBe(429)
  // Looking up still works: that allowance is separate.
  expect(
    (await request.get(`${LIMITED}/api/channel/f`, as(client))).status(),
  ).toBe(404)
})

test('all addresses in one IPv6 /64 count as one client', async ({
  request,
}) => {
  const lookup = (address: string) =>
    request.get(`${LIMITED}/api/channel/nothing`, as(address))
  expect((await lookup('2001:db8:aa:bb::1')).status()).toBe(404)
  expect((await lookup('2001:db8:aa:bb::2')).status()).toBe(404)
  expect((await lookup('2001:db8:aa:bb:1:2:3:4')).status()).toBe(404)
  expect((await lookup('2001:db8:aa:bb::5')).status()).toBe(429)
  expect((await lookup('2001:db8:aa:cc::1')).status()).toBe(404)
})

test('what the client claims further left in X-Forwarded-For does not matter', async ({
  request,
}) => {
  const lookup = (claimed: string) =>
    request.get(`${LIMITED}/api/channel/nothing`, as(`${claimed}, 203.0.113.5`))
  for (const claimed of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
    expect((await lookup(claimed)).status()).toBe(404)
  }
  expect((await lookup('4.4.4.4')).status()).toBe(429)
})

test('the command line client says when the server is limiting it', async () => {
  test.skip(!hasBun, 'Bun is not installed')
  // Without X-Forwarded-For the client is the address that connected, so use a
  // fresh one for this: the command line client cannot set the header.
  const run = () =>
    new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn(
        'bun',
        ['cli/main.ts', 'receive', '--server', LIMITED, 'no-such-link'],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      )
      let stderr = ''
      child.stderr.on('data', (chunk) => (stderr += chunk))
      child.on('exit', (code) => resolve({ code: code ?? -1, stderr }))
    })
  for (let i = 0; i < 3; i++) {
    expect((await run()).stderr).toContain('link was not found')
  }
  const limited = await run()
  expect(limited.code).toBe(1)
  expect(limited.stderr).toMatch(
    /is limiting requests from this address. Try again in \d+ seconds/,
  )
})
