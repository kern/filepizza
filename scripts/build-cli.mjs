// Compiles the command line client into a single executable with Bun:
//   bun scripts/build-cli.mjs                         -> dist/filepizza for this machine
//   bun scripts/build-cli.mjs --target bun-linux-arm64-musl
//   FILEPIZZA_CLI_TARGET=bun-linux-arm64-musl bun scripts/build-cli.mjs
//
// The WebRTC library (node-datachannel) ships one native addon per platform, so
// the addon for the platform being built for must be installed. Without a
// target that is the platform this runs on; with one (used by the Docker build
// to cross-compile) it is the addon of the target, which `pnpm install` put
// next to the library when it ran for that platform.
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

const argTarget = process.argv.find((arg) => arg.startsWith('--target='))
const flagIndex = process.argv.indexOf('--target')
const target =
  argTarget?.slice('--target='.length) ??
  (flagIndex > 0 ? process.argv[flagIndex + 1] : undefined) ??
  process.env.FILEPIZZA_CLI_TARGET

// "bun-linux-arm64-musl" -> the name node-datachannel gives that platform's addon.
function addonFor(bunTarget) {
  const match = /^bun-(linux|darwin|windows)-(x64|arm64)(-[a-z]+)*$/.exec(
    bunTarget,
  )
  if (!match) throw new Error(`Unsupported target "${bunTarget}"`)
  const [, os, arch] = match
  if (os === 'darwin') return `darwin-${arch}`
  if (os === 'windows') return `win32-${arch}-msvc`
  return `linux-${arch}-${bunTarget.includes('-musl') ? 'musl' : 'gnu'}`
}

// node-datachannel loads its native addon with a computed name, which a
// bundler can't follow. Find the addon that is installed for the platform...
const entry = require.resolve('node-datachannel')
const packageRoot = entry.slice(
  0,
  entry.lastIndexOf('node-datachannel') + 'node-datachannel'.length,
)
const addonsDir = join(packageRoot, '..', '@node-datachannel')
const installed = readdirSync(addonsDir)
const wanted = target ? addonFor(target) : `${process.platform}-${process.arch}`
const addon = installed.find((name) =>
  target ? name === wanted : name.startsWith(wanted),
)
if (!addon) {
  throw new Error(
    `No node-datachannel addon for ${wanted} in ${addonsDir} (found: ${installed.join(', ') || 'none'}).`,
  )
}
const addonFile = join(addonsDir, addon, 'node_datachannel.node')

// ...and have the bundler load exactly that file, so it ends up inside the
// executable.
const embedAddon = {
  name: 'embed-node-datachannel-addon',
  setup(build) {
    build.onLoad(
      { filter: /node-datachannel\.(cjs|mjs)$/ },
      async ({ path }) => {
        const source = await Bun.file(path).text()
        const dynamicRequire = 'return require(pkgName);'
        if (!source.includes(dynamicRequire)) {
          throw new Error(`Unexpected node-datachannel loader in ${path}`)
        }
        const esm = path.endsWith('.mjs')
        return {
          loader: 'js',
          contents: esm
            ? `import __addon from ${JSON.stringify(addonFile)};\n${source.replace(dynamicRequire, 'return __addon;')}`
            : source.replace(
                dynamicRequire,
                `return require(${JSON.stringify(addonFile)});`,
              ),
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
console.log(
  `Built ${outfile}${target ? ` for ${target}` : ''} (addon: ${addon})`,
)
