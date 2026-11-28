import { JSX } from 'react'
import { createFileRoute, notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import Spinner from '../components/Spinner'
import Wordmark from '../components/Wordmark'
import Downloader from '../components/Downloader'
import WebRTCPeerProvider from '../components/WebRTCProvider'
import ReportTermsViolationButton from '../components/ReportTermsViolationButton'
import { RATE_LIMITED_MESSAGE } from '../components/ErrorPage'

export const fetchChannel = createServerFn({ method: 'GET' })
  .validator((slug: string) => slug)
  .handler(async ({ data: slug }) => {
    // Looking a link up is how links get guessed, so this is limited like the
    // API is.
    const { rateLimited } = await import('../rate-limit')
    const retryAfter = await rateLimited('lookup')
    if (retryAfter !== null) {
      const { setResponseHeader, setResponseStatus } =
        await import('@tanstack/react-start/server')
      setResponseStatus(429)
      setResponseHeader('Retry-After', String(retryAfter))
      return { retryAfter }
    }

    const { getOrCreateChannelRepo } = await import('../channel')
    const channel = await getOrCreateChannelRepo().fetchChannel(slug)
    return channel ? { uploaderPeerID: channel.uploaderPeerID } : null
  })

export const Route = createFileRoute('/download/$')({
  loader: async ({ params }) => {
    const slug = params._splat ?? ''
    const channel = await fetchChannel({ data: slug })
    if (channel && 'retryAfter' in channel) {
      throw new Error(RATE_LIMITED_MESSAGE)
    }
    if (!channel) throw notFound()
    return { slug, uploaderPeerID: channel.uploaderPeerID }
  },
  head: () => ({ meta: [{ title: 'FilePizza • Your files, delivered.' }] }),
  component: DownloadPage,
})

export function DownloadPage(): JSX.Element {
  const { slug, uploaderPeerID } = Route.useLoaderData()

  return (
    <div className="flex flex-col items-center space-y-5 py-10 max-w-2xl mx-auto">
      <Spinner direction="down" />
      <Wordmark />
      <WebRTCPeerProvider>
        <Downloader uploaderPeerID={uploaderPeerID} />
        <ReportTermsViolationButton
          uploaderPeerID={uploaderPeerID}
          slug={slug}
        />
      </WebRTCPeerProvider>
    </div>
  )
}
