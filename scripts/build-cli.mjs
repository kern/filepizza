// Compiles the command line client into a single executable with Bun:
//   bun scripts/build-cli.mjs                         -> dist/filepizza for this machine
//   bun scripts/build-cli.mjs --target bun-linux-arm64-musl
//   FILEPIZZA_CLI_TARGET=bun-linux-arm64-musl bun scripts/build-cli.mjs

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const fromWebRTC = createRequire(require.resolve('@webrtc-node/webrtc'))

const argTarget = process.argv.find((arg) => arg.startsWith('--target='))
const flagIndex = process.argv.indexOf('--target')
const target =
  argTarget?.slice('--target='.length) ??
  (flagIndex > 0 ? process.argv[flagIndex + 1] : undefined) ??
  process.env.FILEPIZZA_CLI_TARGET

// Docker cross-compiles with dependencies installed for the target platform.
function addonFor(bunTarget) {
  if (!bunTarget) return fromWebRTC('./native/target.js').currentTarget()
  const match = /^bun-(linux|darwin|windows)-(x64|arm64)(-[a-z]+)*$/.exec(
    bunTarget,
  )
  if (!match) throw new Error(`Unsupported target "${bunTarget}"`)
  const [, os, arch] = match
  if (os === 'darwin') return `darwin-${arch}`
  if (os === 'windows') return `win32-${arch}`
  return `linux-${arch}-${bunTarget.includes('-musl') ? 'musl' : 'glibc'}`
}

const addon = addonFor(target)
const manifest = fromWebRTC.resolve(`@webrtc-node/webrtc-${addon}/package.json`)
const addonFile = join(dirname(manifest), 'webrtc_node.node')

// Bun needs a static require to embed the native file in the executable.
let embedded = false
const embedAddon = {
  name: 'embed-webrtc-node-addon',
  setup(build) {
    build.onLoad(
      { filter: /[\\/]webrtc[\\/]dist[\\/]native[\\/]load\.js$/ },
      () => {
        embedded = true
        return {
          loader: 'js',
          contents: `exports.loadNative = () => require(${JSON.stringify(addonFile)})`,
        }
      },
    )
  },
}

const windows = target
  ? target.includes('windows')
  : process.platform === 'win32'
const outfile = join('dist', windows ? 'filepizza.exe' : 'filepizza')
const result = await Bun.build({
  entrypoints: ['cli/main.ts'],
  compile: target ? { outfile, target } : { outfile },
  plugins: [embedAddon],
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
if (!embedded) throw new Error('Could not locate the webrtc-node native loader')
console.log(
  `Built ${outfile}${target ? ` for ${target}` : ''} (addon: ${addon})`,
)
