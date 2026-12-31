import {
  lstat,
  mkdir,
  open,
  realpath,
  stat,
  statfs,
  unlink,
} from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import {
  createDownloadSession,
  type FileInfo,
  type OpenFile,
} from '../src/protocol/downloader'
import type { DownloadTransport } from '../src/types'
import { formatSize } from '../src/fs'
import { safeRelativePath } from './paths'

export type ClientInfo = {
  name: string
  version: string
  osName: string
  osVersion: string
}

export type ReceiveEvent =
  | { type: 'files'; files: Array<{ fileName: string; size: number }> }
  | {
      type: 'progress'
      fileName: string
      fileIndex: number
      fileCount: number
      bytes: number
      size: number
      totalBytes: number
      totalSize: number
    }
  | { type: 'file-done'; fileName: string; path: string }

export type ReceiveOptions = {
  output: string
  force: boolean
  password?: string
  client: ClientInfo
  report?: (event: ReceiveEvent) => void
}

type Planned = { fileName: string; size: number; destination: string }

// How long to wait for the sender to close the connection once it has been told
// that everything arrived.
const DONE_TIMEOUT_MS = 5000

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// Downloads everything the sender offers into `options.output`, using the same
// downloader code as the browser (src/protocol/downloader.ts) with files on
// disk as the destination. Resolves with the paths written. A partly written
// file is removed if the transfer fails.
export function receiveFiles(
  conn: DownloadTransport,
  options: ReceiveOptions,
): Promise<string[]> {
  const { client, force, password, report = () => {} } = options
  const root = resolve(options.output)

  return new Promise((resolvePromise, reject) => {
    let settled = false
    let plan: Planned[] = []
    let totalSize = 0
    let totalBytes = 0
    // Removes the file that is being written, if there is one.
    let discard: (() => Promise<void>) | undefined
    const written: string[] = []

    const session = createDownloadSession(conn, {
      requestInfo: () => ({
        browserName: client.name,
        browserVersion: client.version,
        osName: client.osName,
        osVersion: client.osVersion,
        mobileVendor: '',
        mobileModel: '',
      }),
      logger: { log: () => {}, error: () => {} },
      events: {
        onPasswordRequired: (errorMessage) => {
          if (errorMessage) {
            fail(new Error('The password was not accepted.'))
          } else if (password === undefined) {
            fail(
              new Error(
                'This transfer needs a password. Give it with --password.',
              ),
            )
          } else {
            session.submitPassword(password)
          }
        },
        onInfo: (offered) => {
          prepare(offered)
            .then(() => session.start(openFile))
            .then(() => {
              settled = true
              // Closing now could lose Done, and a `send --once` that never
              // gets it keeps running. The sender closes the connection when it
              // does; don't wait forever, as it may be gone.
              const finish = () => {
                clearTimeout(timer)
                conn.off('close', finish)
                session.dispose()
                resolvePromise(written)
              }
              const timer = setTimeout(finish, DONE_TIMEOUT_MS)
              conn.on('close', finish)
              session.done()
            })
            .catch(fail)
        },
        onUploaderError: (message) =>
          fail(new Error(`The sender reported an error: ${message}`)),
        onReport: () =>
          fail(new Error('This transfer was reported and has been stopped.')),
        onClose: () =>
          fail(
            new Error('The sender disconnected before the transfer finished.'),
          ),
        onTransportError: fail,
      },
    })

    function fail(error: Error): void {
      if (settled) return
      settled = true
      conn.close()
      const cleanup = discard ? discard() : Promise.resolve()
      void cleanup.finally(() => {
        session.dispose()
        reject(error)
      })
    }

    const prepare = async (offered: FileInfo[]): Promise<void> => {
      if (offered.length === 0) {
        throw new Error('The sender is not sharing any files.')
      }
      const planned: Planned[] = []
      const destinations = new Set<string>()
      for (const { fileName, size } of offered) {
        const relative = safeRelativePath(fileName)
        if (relative === null) {
          throw new Error(
            `The sender offered a file with an unsafe name: "${fileName}"`,
          )
        }
        const destination = resolve(root, relative)
        if (destinations.has(destination)) {
          throw new Error(`Cannot save "${fileName}" safely.`)
        }
        destinations.add(destination)
        if (!force && (await exists(destination))) {
          throw new Error(
            `"${relative}" already exists in ${options.output}. Use --force to overwrite it.`,
          )
        }
        planned.push({ fileName, size, destination })
      }
      plan = planned
      totalSize = planned.reduce((sum, { size }) => sum + size, 0)
      // The sizes are only what the sender says. Don't start on something that
      // can't fit.
      await mkdir(root, { recursive: true })
      const space = await statfs(root)
      const free = space.bavail * space.bsize
      if (totalSize > free) {
        throw new Error(
          `Not enough space in ${options.output}: ${formatSize(totalSize)} needed, ${formatSize(free)} free.`,
        )
      }
      report({
        type: 'files',
        files: planned.map(({ fileName, size }) => ({ fileName, size })),
      })
    }

    const openFile: OpenFile = async (_info, index) => {
      const { fileName, size, destination } = plan[index]
      await mkdir(dirname(destination), { recursive: true })
      // A link already in the folder must not lead the write somewhere else.
      const realRoot = await realpath(root)
      const realParent = await realpath(dirname(destination))
      if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
        throw new Error(
          `Refusing to write "${fileName}" outside ${options.output}.`,
        )
      }
      const existing = await lstat(destination).catch(() => undefined)
      if (existing?.isSymbolicLink()) {
        throw new Error(`Refusing to write "${fileName}" through a link.`)
      }
      const handle = await open(destination, force ? 'w' : 'wx')
      let fileBytes = 0
      let discarded: Promise<void> | undefined
      const discardThis = () => {
        discarded ??= handle
          .close()
          .then(() => unlink(destination))
          .catch(() => {})
        return discarded
      }
      discard = discardThis
      return {
        write: async (chunk) => {
          let offset = 0
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await handle.write(chunk.subarray(offset))
            if (bytesWritten === 0)
              throw new Error('File write made no progress')
            offset += bytesWritten
          }
          fileBytes += chunk.byteLength
          totalBytes += chunk.byteLength
          report({
            type: 'progress',
            fileName,
            fileIndex: index + 1,
            fileCount: plan.length,
            bytes: fileBytes,
            size,
            totalBytes,
            totalSize,
          })
        },
        close: async () => {
          await handle.close()
          discard = undefined
          written.push(destination)
          report({ type: 'file-done', fileName, path: destination })
        },
        abort: () => {
          void discardThis()
        },
      }
    }
  })
}
