import { createFileRoute } from '@tanstack/react-router'
import { getOrCreateChannelRepo } from '../channel'
import { limitRequest } from '../rate-limit'

export const POST = async ({
  request,
}: {
  request: Request
}): Promise<Response> => {
  const limited = await limitRequest('create')
  if (limited) return limited

  const { uploaderPeerID } = await request.json()

  if (!uploaderPeerID) {
    return Response.json(
      { error: 'Uploader peer ID is required' },
      { status: 400 },
    )
  }

  const channel = await getOrCreateChannelRepo().createChannel(uploaderPeerID)
  return Response.json(channel)
}

export const Route = createFileRoute('/api/create')({
  server: { handlers: { POST } },
})
