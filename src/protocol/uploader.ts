import { decodeMessage, Message, MessageType } from '../messages'
import {
  UploaderConnection,
  UploaderConnectionStatus,
  UploaderTransport,
} from '../types'
import { closeWhenConnectionFails } from '../utils/connection-health'

// TODO(@kern): Test for better values
export const MAX_CHUNK_SIZE = 256 * 1024 // 256 KB

export function isFinalChunk(offset: number, fileSize: number): boolean {
  return offset + MAX_CHUNK_SIZE >= fileSize
}

// A file the uploader can share. The browser backs this with a File, the
// command line client with a file on disk; the protocol only needs these.
export interface ShareableFile {
  fileName: string
  size: number
  type: string
  read(offset: number, length: number): Promise<ArrayBuffer>
}

export type ConnectionState = UploaderConnection & {
  uploadingOffset: number
  acknowledgedBytes: number
}

export interface UploaderPeer {
  on(
    event: 'connection',
    listener: (connection: UploaderTransport) => void,
  ): void
  off(
    event: 'connection',
    listener: (connection: UploaderTransport) => void,
  ): void
}

export type UploaderOptions = {
  files: ShareableFile[]
  // An empty password means the share is open to everyone.
  password: string
  logger: Pick<Console, 'log' | 'error'>
  // Called with the new state of one connection each time it changes, starting
  // with the state of a connection that has just arrived.
  onUpdate: (state: ConnectionState) => void
  // Called after a report connection arrived and everyone was told. The
  // uploader should stop sharing.
  onReport: () => void
  // Compares a submitted password with the real one.
  verifyPassword?: (submitted: string, expected: string) => boolean
  // Stop reading more of a file while this many bytes are sent but not yet
  // acknowledged. Unlimited by default.
  maxInFlightBytes?: number
}

function validateOffset(
  files: ShareableFile[],
  fileName: string,
  offset: number,
): ShareableFile {
  const validFile = files.find(
    (file) =>
      file.fileName === fileName &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset <= file.size,
  )
  if (!validFile) {
    throw new Error('invalid file offset')
  }
  return validFile
}

// Shares `options.files` with whoever connects to `peer`, speaking the protocol
// in docs/file-transfer-protocol.md. Returns a function that stops sharing and
// closes every connection.
export function serveUploader(
  peer: UploaderPeer,
  options: UploaderOptions,
): () => void {
  const {
    files,
    password,
    logger,
    onUpdate,
    onReport,
    verifyPassword = (submitted, expected) => submitted === expected,
    maxInFlightBytes = Infinity,
  } = options

  logger.log('[UploaderConnections] initializing with', files.length, 'files')
  const cleanupHandlers: Array<() => void> = []

  const activeConnections = new Set<UploaderTransport>()

  const listener = (conn: UploaderTransport) => {
    logger.log('[UploaderConnections] new connection from peer', conn.peer)
    // If the connection is a report, the uploader has to stop sharing so it
    // can't upload more files.
    if (conn.metadata?.type === 'report') {
      logger.log(
        '[UploaderConnections] received report connection, redirecting',
      )
      // Broadcast report message to all connections
      activeConnections.forEach((connection) => {
        connection.send({
          type: MessageType.Report,
        })
        connection.close()
      })

      onReport()
      return
    }

    activeConnections.add(conn)
    let sendChunkTimeout: ReturnType<typeof setTimeout> | null = null
    // Bumped whenever the transfer is interrupted, so that a chunk which is
    // still being read from disk gets dropped instead of sent.
    let transferId = 0
    // Set while a transfer is running: schedules the next chunk, if one is due.
    let resumeSending: (() => void) | undefined
    const cancelTransfer = () => {
      transferId++
      resumeSending = undefined
      if (sendChunkTimeout) {
        clearTimeout(sendChunkTimeout)
        sendChunkTimeout = null
      }
    }

    let state: ConnectionState = {
      status: UploaderConnectionStatus.Pending,
      dataConnection: conn,
      completedFiles: 0,
      totalFiles: files.length,
      currentFileProgress: 0,
      uploadingOffset: 0,
      acknowledgedBytes: 0,
    }
    onUpdate(state)

    const updateConnection = (
      fn: (draft: ConnectionState) => ConnectionState,
    ): void => {
      const next = fn(state)
      if (next !== state) {
        state = next
        onUpdate(state)
      }
    }

    const sendInfo = (): void => {
      const fileInfo = files.map((f) => ({
        fileName: f.fileName,
        size: f.size,
        type: f.type,
      }))
      logger.log('[UploaderConnections] sending file info:', fileInfo)
      const request: Message = {
        type: MessageType.Info,
        files: fileInfo,
      }
      conn.send(request)
    }

    const onData = (data: unknown): void => {
      try {
        const message = decodeMessage(data)
        logger.log('[UploaderConnections] received message:', message.type)
        switch (message.type) {
          case MessageType.RequestInfo: {
            logger.log('[UploaderConnections] client info:', {
              browser: `${message.browserName} ${message.browserVersion}`,
              os: `${message.osName} ${message.osVersion}`,
              mobile: message.mobileVendor
                ? `${message.mobileVendor} ${message.mobileModel}`
                : 'N/A',
            })
            const newConnectionState = {
              browserName: message.browserName,
              browserVersion: message.browserVersion,
              osName: message.osName,
              osVersion: message.osVersion,
              mobileVendor: message.mobileVendor,
              mobileModel: message.mobileModel,
            }

            if (password) {
              logger.log(
                '[UploaderConnections] password required, requesting authentication',
              )
              const request: Message = {
                type: MessageType.PasswordRequired,
              }
              conn.send(request)

              updateConnection((draft) => {
                if (draft.status !== UploaderConnectionStatus.Pending) {
                  return draft
                }

                return {
                  ...draft,
                  ...newConnectionState,
                  status: UploaderConnectionStatus.Authenticating,
                }
              })

              return
            }

            updateConnection((draft) => {
              if (draft.status !== UploaderConnectionStatus.Pending) {
                return draft
              }

              return {
                ...draft,
                ...newConnectionState,
                status: UploaderConnectionStatus.Ready,
              }
            })

            sendInfo()
            break
          }

          case MessageType.UsePassword: {
            logger.log('[UploaderConnections] password attempt received')
            if (verifyPassword(message.password, password)) {
              logger.log('[UploaderConnections] password correct')
              updateConnection((draft) => {
                if (
                  draft.status !== UploaderConnectionStatus.Authenticating &&
                  draft.status !== UploaderConnectionStatus.InvalidPassword
                ) {
                  return draft
                }

                return {
                  ...draft,
                  status: UploaderConnectionStatus.Ready,
                }
              })

              const fileInfo = files.map((f) => ({
                fileName: f.fileName,
                size: f.size,
                type: f.type,
              }))

              const request: Message = {
                type: MessageType.Info,
                files: fileInfo,
              }

              conn.send(request)
            } else {
              logger.log('[UploaderConnections] password incorrect')
              updateConnection((draft) => {
                if (draft.status !== UploaderConnectionStatus.Authenticating) {
                  return draft
                }

                return {
                  ...draft,
                  status: UploaderConnectionStatus.InvalidPassword,
                }
              })

              const request: Message = {
                type: MessageType.PasswordRequired,
                errorMessage: 'Invalid password',
              }
              conn.send(request)
            }
            break
          }

          case MessageType.Start: {
            const fileName = message.fileName
            const startOffset = message.offset
            let offset = startOffset
            logger.log(
              '[UploaderConnections] starting transfer of',
              fileName,
              'from offset',
              offset,
            )
            const file = validateOffset(files, fileName, offset)

            let chunkCount = 0
            let finished = false
            const sendNextChunkAsync = () => {
              if (finished || sendChunkTimeout !== null) return
              // Wait for acknowledgments before reading further ahead.
              if (
                state.uploadingOffset - state.acknowledgedBytes >=
                maxInFlightBytes
              ) {
                return
              }

              const scheduledTransferId = transferId
              // Stays set while the slice is being read, so that only one
              // chunk is ever in flight.
              sendChunkTimeout = setTimeout(async () => {
                if (!conn.open) return

                const end = Math.min(file.size, offset + MAX_CHUNK_SIZE)
                const final = isFinalChunk(offset, file.size)

                // Read the slice before handing it to PeerJS. Given a Blob,
                // PeerJS reads it asynchronously while packing the message,
                // which lets a later chunk overtake an earlier one.
                let bytes: ArrayBuffer
                try {
                  bytes = await file.read(offset, end - offset)
                } catch (err) {
                  if (scheduledTransferId !== transferId) return
                  logger.error(
                    '[UploaderConnections] failed to read chunk:',
                    err,
                  )
                  const error: Message = {
                    type: MessageType.Error,
                    error: `The uploader could not read ${fileName}. Was it moved or changed?`,
                  }
                  conn.send(error)
                  return
                }
                if (scheduledTransferId !== transferId || !conn.open) return
                sendChunkTimeout = null

                chunkCount++
                // Log for e2e testing
                logger.log(
                  `[UploaderConnections] sending chunk ${chunkCount} for ${fileName} (${offset}-${end}/${file.size}) final=${final}`,
                )
                const request: Message = {
                  type: MessageType.Chunk,
                  fileName,
                  offset,
                  bytes,
                  final,
                }
                conn.send(request)

                offset = end
                updateConnection((draft) => ({
                  ...draft,
                  uploadingOffset: end,
                }))
                if (final) {
                  finished = true
                } else {
                  sendNextChunkAsync()
                }
              }, 0)
            }

            if (
              state.status !== UploaderConnectionStatus.Ready &&
              state.status !== UploaderConnectionStatus.Paused
            ) {
              break
            }
            updateConnection((draft) => ({
              ...draft,
              status: UploaderConnectionStatus.Uploading,
              uploadingFileName: fileName,
              uploadingOffset: startOffset,
              acknowledgedBytes: startOffset,
              currentFileProgress:
                file.size === 0 ? 0 : startOffset / file.size,
            }))
            resumeSending = sendNextChunkAsync
            sendNextChunkAsync()
            break
          }

          case MessageType.Pause: {
            logger.log('[UploaderConnections] transfer paused')
            if (state.status !== UploaderConnectionStatus.Uploading) break

            cancelTransfer()
            updateConnection((draft) => ({
              ...draft,
              status: UploaderConnectionStatus.Paused,
            }))
            break
          }

          case MessageType.ChunkAck: {
            const { fileName, offset, bytesReceived } = message
            logger.log(
              '[UploaderConnections] received chunk ack:',
              fileName,
              'offset',
              offset,
              'bytes',
              bytesReceived,
            )

            const file = files.find(
              (candidate) => candidate.fileName === fileName,
            )
            if (!file) break

            updateConnection((draft) => {
              if (
                draft.status !== UploaderConnectionStatus.Uploading ||
                draft.uploadingFileName !== fileName ||
                offset !== draft.acknowledgedBytes
              ) {
                return draft
              }

              const end = offset + bytesReceived
              if (
                bytesReceived !==
                  Math.min(MAX_CHUNK_SIZE, file.size - offset) ||
                end > draft.uploadingOffset
              ) {
                return draft
              }

              if (end === file.size) {
                return {
                  ...draft,
                  status: UploaderConnectionStatus.Ready,
                  completedFiles: draft.completedFiles + 1,
                  acknowledgedBytes: end,
                  currentFileProgress: 0,
                }
              }

              return {
                ...draft,
                acknowledgedBytes: end,
                currentFileProgress: end / file.size,
              }
            })
            // An acknowledgment may have made room to send more.
            resumeSending?.()
            break
          }

          case MessageType.Done: {
            logger.log('[UploaderConnections] transfer completed successfully')
            if (state.status !== UploaderConnectionStatus.Ready) break

            updateConnection((draft) => ({
              ...draft,
              status: UploaderConnectionStatus.Done,
            }))
            conn.close()
            break
          }
        }
      } catch (err) {
        logger.error('[UploaderConnections] error handling message:', err)
      }
    }

    const onClose = (): void => {
      logger.log('[UploaderConnections] connection closed')
      activeConnections.delete(conn)
      cancelTransfer()

      updateConnection((draft) => {
        if (
          [
            UploaderConnectionStatus.InvalidPassword,
            UploaderConnectionStatus.Done,
          ].includes(draft.status)
        ) {
          return draft
        }

        return {
          ...draft,
          status: UploaderConnectionStatus.Closed,
        }
      })
    }

    conn.on('data', onData)
    conn.on('close', onClose)
    const stopWatching = closeWhenConnectionFails(conn)

    cleanupHandlers.push(() => {
      stopWatching()
      cancelTransfer()
      conn.off('data', onData)
      conn.off('close', onClose)
      conn.close()
    })
  }

  peer.on('connection', listener)

  return () => {
    logger.log('[UploaderConnections] cleaning up connections')
    peer.off('connection', listener)
    cleanupHandlers.forEach((fn) => fn())
  }
}
