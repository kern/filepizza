// @vitest-environment node

import { describe, expect, it, vi } from 'vitest'
import {
  createDownloadSession,
  type FileSink,
} from '../../src/protocol/downloader'
import { MessageType, type Message } from '../../src/messages'
import type { DownloadTransport } from '../../src/types'

// The shared downloader is exercised through the browser hook and the command
// line client; these cover what only a direct use shows: every event being
// optional, and asynchronous sinks failing.
class FakeConnection {
  readonly peer = 'uploader'
  open = true
  sent: Message[] = []
  private readonly handlers: Record<string, Set<(...args: never[]) => void>> =
    {}

  send(message: Message) {
    this.sent.push(message)
  }
  close() {
    this.open = false
  }
  on(event: string, handler: (...args: never[]) => void) {
    ;(this.handlers[event] ??= new Set()).add(handler)
  }
  off(event: string, handler: (...args: never[]) => void) {
    this.handlers[event]?.delete(handler)
  }
  once() {}
  emit(event: string, ...args: unknown[]) {
    this.handlers[event]?.forEach((handler) =>
      (handler as (...a: unknown[]) => void)(...args),
    )
  }
}

const quiet = { log: () => {}, error: () => {} }
const requestInfo = () => ({
  browserName: 'b',
  browserVersion: '1',
  osName: 'o',
  osVersion: '1',
  mobileVendor: '',
  mobileModel: '',
})
const make = (events = {}) => {
  const conn = new FakeConnection()
  const session = createDownloadSession(conn as unknown as DownloadTransport, {
    requestInfo,
    logger: quiet,
    events,
  })
  return { conn, session }
}
const chunk = (
  fileName: string,
  offset: number,
  text: string,
  final: boolean,
) => ({
  type: MessageType.Chunk,
  fileName,
  offset,
  bytes: new TextEncoder().encode(text),
  final,
})

describe('createDownloadSession', () => {
  it('asks right away on a connection that is already open', () => {
    const { conn } = make()
    expect(conn.sent[0]).toMatchObject({ type: MessageType.RequestInfo })
  })

  it('copes with every kind of message when nobody listens for events', () => {
    const { conn } = make()
    conn.emit('open')
    conn.emit('data', { type: MessageType.PasswordRequired })
    conn.emit('data', { type: MessageType.Info, files: [] })
    conn.emit('data', chunk('f', 0, 'x', true))
    conn.emit('data', { type: MessageType.Report })
    conn.emit('data', { type: MessageType.Error, error: 'no' })
    expect(conn.open).toBe(false)
    conn.emit('error', new Error('boom'))
    conn.emit('close')
  })

  it('fails once, aborting its sinks, when asynchronous writes fail', async () => {
    const { conn, session } = make()
    conn.emit('data', {
      type: MessageType.Info,
      files: [{ fileName: 'f', size: 4, type: '' }],
    })
    const abort = vi.fn()
    const sink: FileSink = {
      write: vi.fn().mockRejectedValue(new Error('disk full')),
      close: vi.fn(),
      abort,
    }
    const started = session.start(async () => sink)
    started.catch(() => {})
    await vi.waitFor(() =>
      expect(conn.sent.at(-1)).toMatchObject({ type: MessageType.Start }),
    )

    // Two chunks are in flight when the first write fails.
    conn.emit('data', chunk('f', 0, 'ab', false))
    conn.emit('data', chunk('f', 2, 'cd', true))
    await expect(started).rejects.toThrow('disk full')
    expect(abort).toHaveBeenCalledTimes(1)
    expect(sink.write).toHaveBeenCalledTimes(1)
    expect(sink.close).not.toHaveBeenCalled()
    expect(conn.sent.map((message) => message.type)).not.toContain(
      MessageType.ChunkAck,
    )
  })

  it.each([true, false])(
    'ignores a pending write after abort (rejects: %s)',
    async (rejects) => {
      const { conn, session } = make()
      conn.emit('data', {
        type: MessageType.Info,
        files: [{ fileName: 'f', size: 4, type: '' }],
      })
      const pending = Promise.withResolvers<void>()
      const abort = vi.fn()
      const started = session.start(() => ({
        write: () => pending.promise,
        close: vi.fn(),
        abort,
      }))
      conn.emit('data', chunk('f', 0, 'ab', false))
      conn.emit('data', chunk('f', 2, 'too long', true))
      await expect(started).rejects.toThrow('Invalid chunk')
      if (rejects) pending.reject(new Error('disk full'))
      else pending.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(abort).toHaveBeenCalledTimes(1)
      expect(conn.sent.map((message) => message.type)).not.toContain(
        MessageType.ChunkAck,
      )
    },
  )

  it('waits for each write before starting the next write or closing the sink', async () => {
    const { conn, session } = make()
    conn.emit('data', {
      type: MessageType.Info,
      files: [{ fileName: 'f', size: 4, type: '' }],
    })
    const written: string[] = []
    const finish: Array<() => void> = []
    const sink: FileSink = {
      write: (bytes) =>
        new Promise<void>((resolve) => {
          finish.push(() => {
            written.push(new TextDecoder().decode(bytes))
            resolve()
          })
        }),
      close: vi.fn(),
      abort: () => {},
    }
    const started = session.start(() => sink)
    conn.emit('data', chunk('f', 0, 'ab', false))
    conn.emit('data', chunk('f', 2, 'cd', true))
    const acks = () =>
      conn.sent.filter((message) => message.type === MessageType.ChunkAck)

    expect(acks()).toHaveLength(0)
    expect(finish).toHaveLength(1)
    expect(sink.close).not.toHaveBeenCalled()
    finish[0]()
    await vi.waitFor(() => expect(acks()).toHaveLength(1))
    expect(finish).toHaveLength(2)
    expect(sink.close).not.toHaveBeenCalled()
    finish[1]()
    await started
    expect(sink.close).toHaveBeenCalledTimes(1)
    expect(written).toEqual(['ab', 'cd'])
    expect(acks().map((ack) => (ack as { offset: number }).offset)).toEqual([
      0, 2,
    ])
  })
})
