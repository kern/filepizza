import { useState, useEffect } from 'react'
import { UploadedFile, UploaderConnection, UploaderTransport } from '../types'
import { getFileName } from '../fs'
import {
  ConnectionState,
  ShareableFile,
  serveUploader,
} from '../protocol/uploader'

// The protocol itself lives in src/protocol/uploader.ts and is shared with the
// command line client. This hook feeds it the browser's files and turns its
// updates into React state.
export { MAX_CHUNK_SIZE, isFinalChunk } from '../protocol/uploader'

interface UploaderPeer {
  on(
    event: 'connection',
    listener: (connection: UploaderTransport) => void,
  ): void
  off(
    event: 'connection',
    listener: (connection: UploaderTransport) => void,
  ): void
}

function shareable(file: UploadedFile): ShareableFile {
  return {
    fileName: getFileName(file),
    size: file.size,
    type: file.type,
    read: (offset, length) => file.slice(offset, offset + length).arrayBuffer(),
  }
}

export function useUploaderConnections(
  peer: UploaderPeer,
  files: UploadedFile[],
  password: string,
  {
    logger = console,
    location = globalThis.location,
  }: {
    logger?: Pick<Console, 'log' | 'error'>
    location?: Pick<Location, 'href'>
  } = {},
): Array<UploaderConnection> {
  const [connections, setConnections] = useState<ConnectionState[]>([])

  useEffect(() => {
    return serveUploader(peer, {
      files: files.map(shareable),
      password,
      logger,
      onUpdate: (state) =>
        setConnections((conns) =>
          conns.some((c) => c.dataConnection === state.dataConnection)
            ? conns.map((c) =>
                c.dataConnection === state.dataConnection ? state : c,
              )
            : [state, ...conns],
        ),
      // Hard-redirect the uploader to the reported page to prevent them from
      // uploading more files.
      onReport: () => {
        location.href = '/reported'
      },
    })
  }, [peer, files, password, logger, location])

  return connections
}
