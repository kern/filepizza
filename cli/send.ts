import { createHash, timingSafeEqual } from 'node:crypto'
import { open } from 'node:fs/promises'
import {
  serveUploader,
  type ConnectionState,
  type ShareableFile,
  type UploaderPeer,
} from '../src/protocol/uploader'
import { UploaderConnectionStatus } from '../src/types'
import type { SendFile } from './paths'

// How much may be sent before the downloader acknowledges it. The browser
// uploader sends without limit; a terminal client may be sending from a slow
// disk to a slow peer, so it paces itself.
export const IN_FLIGHT_BYTES = 8 * 1024 * 1024

export type ReadChunk = (
  file: SendFile,
  offset: number,
  length: number,
) => Promise<ArrayBuffer>

export async function readChunkFromDisk(
  file: SendFile,
  offset: number,
  length: number,
): Promise<ArrayBuffer> {
  const handle = await open(file.path, 'r')
  try {
    const buffer = new Uint8Array(length)
    let read = 0
    while (read < length) {
      const { bytesRead } = await handle.read(
        buffer,
        read,
        length - read,
        offset + read,
      )
      if (bytesRead === 0) throw new Error('the file got shorter')
      read += bytesRead
    }
    return buffer.buffer
  } finally {
    await handle.close()
  }
}

export type SendEvent =
  | { type: 'connected'; id: string }
  | { type: 'client'; id: string; description: string }
  | {
      type: 'progress'
      id: string
      fileName: string
      fileIndex: number
      fileCount: number
      bytes: number
      size: number
    }
  | { type: 'file-done'; id: string; fileName: string }
  | { type: 'done'; id: string }
  | { type: 'closed'; id: string }
  | { type: 'wrong-password'; id: string }
  | { type: 'error'; message: string }
  | { type: 'reported' }

export type ServeOptions = {
  password?: string
  report: (event: SendEvent) => void
  readChunk?: ReadChunk
}

const digest = (text: string) => createHash('sha256').update(text).digest()

// Doesn't leak where the passwords differ.
export function passwordMatches(submitted: string, expected: string): boolean {
  return timingSafeEqual(digest(submitted), digest(expected))
}

function describeClient(state: ConnectionState): string {
  const browser = `${state.browserName} ${state.browserVersion ?? ''}`.trim()
  const system = `${state.osName ?? ''} ${state.osVersion ?? ''}`.trim()
  return [browser, system].filter(Boolean).join(' on ')
}

// The shared uploader reports what it is doing as connection states. Turn the
// difference between two states of one connection into terminal events.
export function describeChange(
  previous: ConnectionState | undefined,
  state: ConnectionState,
  files: ReadonlyArray<{ fileName: string; size: number }>,
): SendEvent[] {
  const id = state.dataConnection.peer
  const events: SendEvent[] = []
  if (!previous) events.push({ type: 'connected', id })

  if (previous?.browserName === undefined && state.browserName !== undefined) {
    events.push({ type: 'client', id, description: describeClient(state) })
  }

  const fileName = state.uploadingFileName
  if (
    fileName !== undefined &&
    state.acknowledgedBytes !== previous?.acknowledgedBytes &&
    state.acknowledgedBytes > 0
  ) {
    const index = files.findIndex((file) => file.fileName === fileName)
    events.push({
      type: 'progress',
      id,
      fileName,
      fileIndex: index + 1,
      fileCount: files.length,
      bytes: state.acknowledgedBytes,
      size: files[index].size,
    })
  }
  if (
    fileName !== undefined &&
    state.completedFiles > (previous?.completedFiles ?? 0)
  ) {
    events.push({ type: 'file-done', id, fileName })
  }

  if (previous?.status !== state.status) {
    if (state.status === UploaderConnectionStatus.Done) {
      events.push({ type: 'done', id })
    } else if (state.status === UploaderConnectionStatus.Closed) {
      events.push({ type: 'closed', id })
    } else if (state.status === UploaderConnectionStatus.InvalidPassword) {
      events.push({ type: 'wrong-password', id })
    }
  }
  return events
}

// What the shared code logs as an error, as a line for the terminal.
function describeError(args: unknown[]): string {
  return args
    .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
    .join(' ')
    .replace(/^\[UploaderConnections\] /, '')
}

// Shares `files` with whoever connects to `peer`, using the same uploader code
// as the browser (src/protocol/uploader.ts). Returns a function that stops
// sharing and closes every connection.
export function serveFiles(
  peer: UploaderPeer,
  files: SendFile[],
  { password, report, readChunk = readChunkFromDisk }: ServeOptions,
): () => void {
  const shareable: ShareableFile[] = files.map((file) => ({
    fileName: file.fileName,
    size: file.size,
    type: file.type,
    read: (offset, length) => readChunk(file, offset, length),
  }))

  const states = new Map<string, ConnectionState>()
  return serveUploader(peer, {
    files: shareable,
    password: password ?? '',
    logger: {
      log: () => {},
      error: (...args) =>
        report({ type: 'error', message: describeError(args) }),
    },
    verifyPassword: passwordMatches,
    maxInFlightBytes: IN_FLIGHT_BYTES,
    onUpdate: (state) => {
      const id = state.dataConnection.peer
      for (const event of describeChange(states.get(id), state, files)) {
        report(event)
      }
      states.set(id, state)
    },
    onReport: () => report({ type: 'reported' }),
  })
}
