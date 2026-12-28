import { decodeMessage, Message, MessageType } from '../messages'
import type { DownloadTransport } from '../types'
import { closeWhenConnectionFails } from '../utils/connection-health'
import { OrderedChunkWriter, toUint8Array } from '../utils/ordered-chunks'

export type FileInfo = Extract<
  Message,
  { type: MessageType.Info }
>['files'][number]

type MaybePromise<T> = T | Promise<T>

// Where one received file goes. The browser feeds a stream that ends up in a
// download, the command line client writes to a file. A sink that works
// synchronously returns nothing, which keeps acknowledgments immediate; one
// that works asynchronously returns a promise, and the chunk is acknowledged
// when it settles.
export interface FileSink {
  write(chunk: Uint8Array): MaybePromise<void>
  // Called once the whole file has been written.
  close(): MaybePromise<void>
  // Called if the transfer fails with this file open.
  abort(error: unknown): void
}

export type OpenFile = (info: FileInfo, index: number) => MaybePromise<FileSink>

export type DownloadEvents = {
  // The connection to the uploader opened (the session has asked what is on
  // offer).
  onOpen?: () => void
  onPasswordRequired?: (errorMessage: string | undefined) => void
  onInfo?: (files: FileInfo[]) => void
  // Any chunk message arrived, whatever file it is for.
  onChunk?: () => void
  // This many bytes were written and acknowledged.
  onBytes?: (count: number) => void
  // The uploader sent an error. The connection is closed after this.
  onUploaderError?: (message: string) => void
  // The uploader's transfer was reported; stop.
  onReport?: () => void
  onClose?: () => void
  onTransportError?: (error: Error) => void
}

export type DownloadOptions = {
  // What to tell the uploader about this client when asking for the files.
  requestInfo: () => Omit<
    Extract<Message, { type: MessageType.RequestInfo }>,
    'type'
  >
  logger: Pick<Console, 'log' | 'error'>
  events: DownloadEvents
}

export interface DownloadSession {
  submitPassword(password: string): void
  // Requests the files one after another, with `openFile` providing the sink
  // for each. Resolves once every file is written and closed, and rejects if
  // the transfer fails (after aborting the open sinks). The files must be
  // known, through `onInfo`, and there must be at least one.
  start(openFile: OpenFile): Promise<void>
  // Tells the uploader that everything arrived.
  done(): void
  // Asks the uploader to pause and closes the connection.
  pause(): void
  // Stops listening, and closes the connection.
  dispose(): void
}

const isPromise = (value: unknown): value is Promise<unknown> =>
  typeof (value as { then?: unknown } | undefined)?.then === 'function'

// Runs the download side of the protocol (docs/file-transfer-protocol.md) over
// `conn`, shared by the browser and the command line client.
export function createDownloadSession(
  conn: DownloadTransport,
  { requestInfo, logger, events }: DownloadOptions,
): DownloadSession {
  let files: FileInfo[] = []
  let processChunk:
    | ((message: Extract<Message, { type: MessageType.Chunk }>) => void)
    | null = null

  const handleOpen = () => {
    logger.log('[Downloader] connection opened')
    events.onOpen?.()
    conn.send({
      type: MessageType.RequestInfo,
      ...requestInfo(),
    })
  }

  const handleData = (data: unknown) => {
    try {
      const message = decodeMessage(data)
      logger.log('[Downloader] received message', message.type)
      switch (message.type) {
        case MessageType.PasswordRequired:
          events.onPasswordRequired?.(message.errorMessage)
          break
        case MessageType.Info:
          files = message.files
          events.onInfo?.(message.files)
          break
        case MessageType.Chunk:
          processChunk?.(message)
          events.onChunk?.()
          break
        case MessageType.Error:
          logger.error('[Downloader] received error message:', message.error)
          events.onUploaderError?.(message.error)
          conn.close()
          break
        case MessageType.Report:
          logger.log('[Downloader] received report message, redirecting')
          events.onReport?.()
          break
      }
    } catch (err) {
      logger.error('[Downloader] error handling message:', err)
    }
  }

  const handleClose = () => {
    logger.log('[Downloader] connection closed')
    events.onClose?.()
  }

  const handleError = (error: Error) => events.onTransportError?.(error)

  conn.on('open', handleOpen)
  conn.on('data', handleData)
  conn.on('error', handleError)
  conn.on('close', handleClose)
  const stopWatching = closeWhenConnectionFails(conn)
  // A connection that is already open won't announce it again.
  if (conn.open) handleOpen()

  return {
    submitPassword(password) {
      logger.log('[Downloader] submitting password')
      conn.send({ type: MessageType.UsePassword, password })
    },

    start(openFile) {
      logger.log('[Downloader] starting download')
      return new Promise<void>((resolve, reject) => {
        const chunkCountByFile: Record<string, number> = {}
        const opened: FileSink[] = []
        let current:
          | { info: FileInfo; sink: FileSink; writer: OrderedChunkWriter }
          | undefined
        let failed = false
        let index = -1

        const fail = (error: unknown) => {
          if (failed) return
          failed = true
          processChunk = null
          current = undefined
          opened.forEach((sink) => sink.abort(error))
          reject(error)
        }

        // Queue the operations themselves. Starting concurrent writes on a
        // shared file position can reorder bytes even if we ack in order.
        // Synchronous sinks still acknowledge immediately.
        let queue: Promise<void> | undefined
        const after = (
          operation: () => MaybePromise<void>,
          next: () => void,
        ) => {
          const run = () => {
            if (failed) return
            const result = operation()
            if (isPromise(result)) {
              return result.then(() => {
                if (!failed) next()
              })
            }
            next()
          }

          if (queue) {
            queue = queue.then(run).catch(fail)
          } else {
            const result = run()
            if (result) queue = result.catch(fail)
          }
        }

        const startNextFile = () => {
          index++
          if (index === files.length) {
            processChunk = null
            current = undefined
            resolve()
            return
          }
          const info = files[index]
          logger.log('[Downloader] starting next file:', info.fileName)
          after(
            () => {
              const opening = openFile(info, index)
              return isPromise(opening)
                ? opening.then(register)
                : register(opening)
            },
            () => {
              conn.send({
                type: MessageType.Start,
                fileName: info.fileName,
                offset: 0,
              })
            },
          )

          function register(sink: FileSink): void {
            opened.push(sink)
            current = {
              info,
              sink,
              writer: new OrderedChunkWriter(
                info.size,
                // Acknowledge here rather than on arrival: the uploader only
                // accepts acks in offset order.
                (chunk, offset) =>
                  after(
                    () => sink.write(chunk),
                    () => {
                      events.onBytes?.(chunk.byteLength)
                      conn.send({
                        type: MessageType.ChunkAck,
                        fileName: info.fileName,
                        offset,
                        bytesReceived: chunk.byteLength,
                      })
                      logger.log(
                        `[Downloader] sent ack for ${info.fileName} (${offset}, ${chunk.byteLength} bytes)`,
                      )
                    },
                  ),
                () => {
                  logger.log(
                    `[Downloader] finished receiving ${info.fileName} after ${chunkCountByFile[info.fileName]} chunks`,
                  )
                  after(() => sink.close(), startNextFile)
                },
              ),
            }
          }
        }

        processChunk = (message) => {
          if (!current || message.fileName !== current.info.fileName) {
            logger.error('[Downloader] no stream found for', message.fileName)
            return
          }

          // Track chunks for e2e testing
          chunkCountByFile[message.fileName] =
            (chunkCountByFile[message.fileName] ?? 0) + 1

          try {
            const bytes = toUint8Array(message.bytes)
            logger.log(
              `[Downloader] received chunk ${chunkCountByFile[message.fileName]} for ${message.fileName} (${message.offset}-${message.offset + bytes.byteLength}) final=${message.final}`,
            )
            current.writer.push(message.offset, bytes, message.final)
          } catch (error) {
            fail(error)
          }
        }

        startNextFile()
      })
    },

    done() {
      conn.send({ type: MessageType.Done })
    },

    pause() {
      logger.log('[Downloader] pausing download')
      conn.send({ type: MessageType.Pause })
      conn.close()
    },

    dispose() {
      logger.log('[Downloader] cleaning up connection')
      stopWatching()
      if (conn.open) {
        conn.close()
      } else {
        conn.once('open', () => {
          conn.close()
        })
      }

      conn.off('open', handleOpen)
      conn.off('data', handleData)
      conn.off('error', handleError)
      conn.off('close', handleClose)
    },
  }
}
