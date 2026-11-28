// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest'

const limit = vi.hoisted(() => ({ limitRequest: vi.fn() }))
vi.mock('../../src/rate-limit', () => limit)

import { GET as lookup } from '../../src/routes/api.channel.$'
import { POST as create } from '../../src/routes/api.create'
import { POST as destroy } from '../../src/routes/api.destroy'
import { POST as ice } from '../../src/routes/api.ice'

const refusal = () =>
  Response.json({ error: 'Too many requests' }, { status: 429 })
const post = () =>
  new Request('http://localhost/api', { method: 'POST', body: '{}' })

beforeEach(() => {
  limit.limitRequest.mockReset()
})

describe('the endpoints that make or look up links', () => {
  it('answer 429 when the client is over its limit, before doing anything', async () => {
    limit.limitRequest.mockResolvedValue(refusal())

    expect((await create({ request: post() })).status).toBe(429)
    expect((await destroy({ request: post() })).status).toBe(429)
    expect((await ice({ request: post() })).status).toBe(429)
    expect((await lookup({ params: { _splat: 'x' } })).status).toBe(429)
    expect(limit.limitRequest.mock.calls.map(([bucket]) => bucket)).toEqual([
      'create',
      'lookup',
      'ice',
      'lookup',
    ])
  })

  it('carry on as usual when the client may go ahead', async () => {
    limit.limitRequest.mockResolvedValue(null)
    expect((await lookup({ params: { _splat: 'nothing' } })).status).toBe(404)
    expect((await create({ request: post() })).status).toBe(400)
  })
})
