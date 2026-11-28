import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'
import { createBrowserContexts, selectFile, startUpload } from './helpers'

// The command line client (cli/) talking to the web app and to itself. It runs
// with Bun, which these tests need; without it they are skipped.
const hasBun = spawnSync('bun', ['--version']).status === 0
const SERVER = 'http://localhost:3000'

// What `pnpm build:cli` writes; CI builds it before the e2e tests.
const BINARY = join(
  process.cwd(),
  'dist',
  process.platform === 'win32' ? 'filepizza.exe' : 'filepizza',
)
const hasBinary = existsSync(BINARY)

function runCli(
  args: string[],
  env: Record<string, string> = {},
  { compiled = false } = {},
) {
  const options = {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
  }
  const child = compiled
    ? spawn(BINARY, args, options)
    : spawn('bun', ['cli/main.ts', ...args], options)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const exited = new Promise<number>((resolve) =>
    child.on('exit', (code) => resolve(code ?? -1)),
  )
  return {
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
    kill: () => child.kill('SIGKILL'),
    // Resolves with the first match of `pattern` in what has been printed.
    async waitFor(pattern: RegExp, timeoutMs = 30_000): Promise<string> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const match = pattern.exec(stdout)
        if (match) return match[0]
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(
        `Never saw ${pattern} in the output.\nstdout: ${stdout}\nstderr: ${stderr}`,
      )
    },
  }
}

const SHARE_LINK = /http:\/\/localhost:3000\/download\/[a-z0-9]+/

test.describe('command line client with a browser', () => {
  test.skip(!hasBun, 'Bun is not installed')

  test('a file sent from the command line downloads in the browser', async ({
    page,
  }, testInfo) => {
    const content = 'pizza from the terminal\n'.repeat(1000)
    const file = testInfo.outputPath('terminal.txt')
    writeFileSync(file, content)

    const sender = runCli(['send', '--server', SERVER, '--once', file])
    try {
      const link = await sender.waitFor(SHARE_LINK)
      await page.goto(link)
      await expect(page.getByText('terminal.txt')).toBeVisible({
        timeout: 15000,
      })
      const downloading = page.waitForEvent('download')
      await page.locator('#download-button').click()
      const download = await downloading
      expect(download.suggestedFilename()).toBe('terminal.txt')
      const saved = testInfo.outputPath('saved.txt')
      await download.saveAs(saved)
      expect(readFileSync(saved, 'utf8')).toBe(content)

      await expect(page.getByText(/You downloaded/i)).toBeVisible()
      expect(await sender.exited).toBe(0)
      expect(sender.stdout()).toContain('finished downloading everything')
    } finally {
      sender.kill()
    }
  })

  test('a folder sent from the command line downloads in the browser as one zip', async ({
    page,
  }, testInfo) => {
    const folder = testInfo.outputPath('toppings')
    mkdirSync(join(folder, 'cheese'), { recursive: true })
    writeFileSync(join(folder, 'basil.txt'), 'basil')
    writeFileSync(join(folder, 'cheese', 'mozzarella.txt'), 'mozzarella')

    const sender = runCli(['send', '--server', SERVER, '--once', folder])
    try {
      await page.goto(await sender.waitFor(SHARE_LINK))
      await expect(page.getByText('toppings/basil.txt')).toBeVisible({
        timeout: 15000,
      })
      await expect(
        page.getByText('toppings/cheese/mozzarella.txt'),
      ).toBeVisible()
      const downloading = page.waitForEvent('download')
      await page.locator('#download-button').click()
      expect((await downloading).suggestedFilename()).toMatch(/\.zip$/)
      expect(await sender.exited).toBe(0)
    } finally {
      sender.kill()
    }
  })

  test('a file uploaded in the browser is received on the command line', async ({
    browser,
  }, testInfo) => {
    const content = 'pizza from the browser\n'.repeat(5000)
    const { uploaderPage, cleanup } = await createBrowserContexts(browser)
    const output = testInfo.outputPath('received')
    try {
      await selectFile(uploaderPage, 'browser.txt', content)
      const link = await startUpload(uploaderPage)

      const receiver = runCli(['receive', '--output', output, link])
      try {
        expect(await receiver.exited).toBe(0)
        expect(receiver.stdout()).toContain('Done.')
        expect(readFileSync(join(output, 'browser.txt'), 'utf8')).toBe(content)
        await expect(
          uploaderPage.getByText('DONE', { exact: true }),
        ).toBeVisible()
      } finally {
        receiver.kill()
      }
    } finally {
      await cleanup()
    }
  })

  test('a password set in the browser is required on the command line', async ({
    browser,
  }, testInfo) => {
    const { uploaderPage, cleanup } = await createBrowserContexts(browser)
    const output = testInfo.outputPath('received')
    try {
      await selectFile(uploaderPage, 'locked.txt', 'for command line eyes only')
      await uploaderPage.locator('input[type="password"]').fill('pepperoni')
      const link = await startUpload(uploaderPage)

      const none = runCli(['receive', '-o', output, link])
      expect(await none.exited).toBe(1)
      expect(none.stderr()).toContain('needs a password')

      const wrong = runCli(['receive', '-o', output, '-p', 'anchovies', link])
      expect(await wrong.exited).toBe(1)
      expect(wrong.stderr()).toContain('password was not accepted')

      const right = runCli(['receive', '-o', output, '-p', 'pepperoni', link])
      expect(await right.exited).toBe(0)
      expect(readFileSync(join(output, 'locked.txt'), 'utf8')).toBe(
        'for command line eyes only',
      )
    } finally {
      await cleanup()
    }
  })

  test('one command line sender serves a browser and another command line client at once', async ({
    page,
  }, testInfo) => {
    const content = Buffer.alloc(2_000_000)
    for (let i = 0; i < content.length; i++)
      content[i] = (i * 13 + (i >> 9)) & 255
    const file = testInfo.outputPath('shared.bin')
    writeFileSync(file, content)
    const output = testInfo.outputPath('received')

    // No --once: it keeps sharing until it is stopped.
    const sender = runCli(['send', '--server', SERVER, file])
    try {
      const link = await sender.waitFor(SHARE_LINK)
      await page.goto(link)
      await expect(page.getByText('shared.bin')).toBeVisible({ timeout: 15000 })

      const receiver = runCli(['receive', '-o', output, link])
      const downloading = page.waitForEvent('download')
      await page.locator('#download-button').click()
      const download = await downloading
      const saved = testInfo.outputPath('saved.bin')
      await download.saveAs(saved)

      expect(await receiver.exited).toBe(0)
      expect(readFileSync(saved).equals(content)).toBe(true)
      expect(readFileSync(join(output, 'shared.bin')).equals(content)).toBe(
        true,
      )
      await sender.waitFor(
        /finished downloading everything[\s\S]*finished downloading everything/,
      )
    } finally {
      sender.kill()
    }
  })
})

test.describe('command line client on its own', () => {
  test.skip(!hasBun, 'Bun is not installed')
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'No browser is involved, so one engine is enough',
  )

  test('two command line clients exchange files, folders and empty files', async ({
    browserName: _browserName,
  }, testInfo) => {
    const source = testInfo.outputPath('source')
    mkdirSync(join(source, 'album'), { recursive: true })
    const big = Buffer.alloc(1_500_000)
    for (let i = 0; i < big.length; i++) big[i] = (i * 7 + (i >> 8)) & 255
    writeFileSync(join(source, 'big.bin'), big)
    writeFileSync(join(source, 'album', 'empty.txt'), '')
    writeFileSync(join(source, 'album', 'note.txt'), 'hello\n')
    const output = testInfo.outputPath('received')

    const sender = runCli([
      'send',
      '--server',
      SERVER,
      '--once',
      join(source, 'big.bin'),
      join(source, 'album'),
    ])
    try {
      // A bare code works too, with the server given separately.
      const code = (await sender.waitFor(SHARE_LINK)).split('/').pop()!
      const receiver = runCli([
        'receive',
        '--server',
        SERVER,
        '-o',
        output,
        code,
      ])
      expect(await receiver.exited).toBe(0)
      expect(await sender.exited).toBe(0)

      expect(readFileSync(join(output, 'big.bin')).equals(big)).toBe(true)
      expect(readFileSync(join(output, 'album', 'empty.txt'), 'utf8')).toBe('')
      expect(readFileSync(join(output, 'album', 'note.txt'), 'utf8')).toBe(
        'hello\n',
      )
    } finally {
      sender.kill()
    }
  })

  test('a password is required, and a wrong one is refused', async ({
    browserName: _browserName,
  }, testInfo) => {
    const file = testInfo.outputPath('secret.txt')
    writeFileSync(file, 'for your eyes only')
    const output = testInfo.outputPath('received')

    const sender = runCli(['send', '--server', SERVER, '--once', file], {
      FILEPIZZA_PASSWORD: 'extra-cheese',
    })
    try {
      const link = await sender.waitFor(SHARE_LINK)

      const none = runCli(['receive', '-o', output, link])
      expect(await none.exited).toBe(1)
      expect(none.stderr()).toContain('needs a password')

      const wrong = runCli([
        'receive',
        '-o',
        output,
        '-p',
        'no-pineapple',
        link,
      ])
      expect(await wrong.exited).toBe(1)
      expect(wrong.stderr()).toContain('password was not accepted')

      const right = runCli([
        'receive',
        '-o',
        output,
        '-p',
        'extra-cheese',
        link,
      ])
      expect(await right.exited).toBe(0)
      expect(readFileSync(join(output, 'secret.txt'), 'utf8')).toBe(
        'for your eyes only',
      )
      expect(await sender.exited).toBe(0)
    } finally {
      sender.kill()
    }
  })

  test('an expired or unknown link is reported clearly', async ({
    browserName: _browserName,
  }, testInfo) => {
    const receiver = runCli([
      'receive',
      '-o',
      testInfo.outputPath('received'),
      `${SERVER}/download/doesnotexist`,
    ])
    expect(await receiver.exited).toBe(1)
    expect(receiver.stderr()).toContain('link was not found')
  })

  test('the compiled executable sends and receives', async ({
    browserName: _browserName,
  }, testInfo) => {
    test.skip(!hasBinary, 'dist/filepizza has not been built (pnpm build:cli)')
    const source = testInfo.outputPath('source')
    mkdirSync(join(source, 'album'), { recursive: true })
    const big = Buffer.alloc(1_200_000)
    for (let i = 0; i < big.length; i++) big[i] = (i * 11 + (i >> 7)) & 255
    writeFileSync(join(source, 'big.bin'), big)
    writeFileSync(join(source, 'album', 'note.txt'), 'from the executable\n')
    const output = testInfo.outputPath('received')

    const sender = runCli(
      [
        'send',
        '--server',
        SERVER,
        '--once',
        join(source, 'big.bin'),
        join(source, 'album'),
      ],
      {},
      { compiled: true },
    )
    try {
      const link = await sender.waitFor(SHARE_LINK)
      const receiver = runCli(
        ['receive', '-o', output, link],
        {},
        { compiled: true },
      )
      expect(await receiver.exited).toBe(0)
      expect(await sender.exited).toBe(0)
      expect(readFileSync(join(output, 'big.bin')).equals(big)).toBe(true)
      expect(readFileSync(join(output, 'album', 'note.txt'), 'utf8')).toBe(
        'from the executable\n',
      )
    } finally {
      sender.kill()
    }
  })
})
