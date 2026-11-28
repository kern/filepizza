import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const limit = vi.hoisted(() => ({ rateLimited: vi.fn() }))
const server = vi.hoisted(() => ({
  setResponseStatus: vi.fn(),
  setResponseHeader: vi.fn(),
}))
vi.mock('../../src/rate-limit', () => limit)
vi.mock('@tanstack/react-start/server', () => server)
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => ({
    validator: (validate: (data: unknown) => unknown) => ({
      handler:
        (fn: (ctx: { data: unknown }) => unknown) =>
        ({ data }: { data: unknown }) =>
          fn({ data: validate(data) }),
    }),
  }),
}))

import ErrorPage, { RATE_LIMITED_MESSAGE } from '../../src/components/ErrorPage'
import {
  Route as DownloadRoute,
  fetchChannel,
} from '../../src/routes/download.$'
import { getRouter } from '../../src/router'
import { TestRouter } from '../support/providers'

const load = (slug: string) =>
  (
    DownloadRoute.options.loader as unknown as (ctx: {
      params: { _splat: string }
    }) => Promise<unknown>
  )({ params: { _splat: slug } })

beforeEach(() => {
  limit.rateLimited.mockReset()
  server.setResponseStatus.mockReset()
  server.setResponseHeader.mockReset()
})

describe('looking up a download', () => {
  it('is refused with a 429 and when to retry, without looking anything up', async () => {
    limit.rateLimited.mockResolvedValue(30)
    expect(await fetchChannel({ data: 'anything' })).toEqual({ retryAfter: 30 })
    expect(limit.rateLimited).toHaveBeenCalledWith('lookup')
    expect(server.setResponseStatus).toHaveBeenCalledWith(429)
    expect(server.setResponseHeader).toHaveBeenCalledWith('Retry-After', '30')
  })

  it('makes the page fail with the rate limit message, which the error page explains', async () => {
    limit.rateLimited.mockResolvedValue(30)
    await expect(load('anything')).rejects.toThrow(RATE_LIMITED_MESSAGE)
  })

  it('carries on as usual within the limit', async () => {
    limit.rateLimited.mockResolvedValue(null)
    await expect(load('missing')).rejects.toMatchObject({ isNotFound: true })
    expect(server.setResponseStatus).not.toHaveBeenCalled()
  })
})

describe('the error page', () => {
  const render = (error: unknown) =>
    renderToStaticMarkup(
      <TestRouter>
        <ErrorPage error={error as Error} reset={() => {}} />
      </TestRouter>,
    )

  it('explains a rate limit, and keeps every other error to itself', () => {
    expect(render(new Error(RATE_LIMITED_MESSAGE))).toContain('needs a minute')
    const other = render(new Error('database password is hunter2'))
    expect(other).toContain('Something went wrong')
    expect(other).not.toContain('hunter2')
    expect(render('not even an error')).toContain('Something went wrong')
  })

  it('is what the router shows when a page fails', () => {
    expect(getRouter().options.defaultErrorComponent).toBe(ErrorPage)
  })
})
