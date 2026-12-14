import 'reflect-metadata'
import { webcrypto } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { SubjectAlternativeNameExtension, X509CertificateGenerator } from '@peculiar/x509'
import { expect, type Locator, type Page } from '@playwright/test'

import { test } from './fixtures/electron-app'
import { createProjectViaUi } from './fixtures/project'

const landscape = 'landscape.mp4'
const portrait = 'portrait.webm'
const mediaFixture = (name: string): string => join(__dirname, 'fixtures', 'video-preview', name)
const videoElement = (page: Page): Locator => page.getByTestId('video-preview').locator('video')
const showControls = (page: Page): Promise<void> => page.getByTestId('video-preview').hover()
type MediaState = {
  width: number
  height: number
  time: number
  paused: boolean
  ended: boolean
  volume: number
  rate: number
  muted: boolean
  error?: number
}
const readMedia = (page: Page): Promise<MediaState> =>
  videoElement(page).evaluate((video: HTMLVideoElement) => ({
    width: video.videoWidth,
    height: video.videoHeight,
    time: video.currentTime,
    paused: video.paused,
    ended: video.ended,
    volume: video.volume,
    rate: video.playbackRate,
    muted: video.muted,
    error: video.error?.code
  }))

const openVideoFolder = async (page: Page, directory: string): Promise<void> => {
  await createProjectViaUi(page, 'Video preview test')
  await page.getByRole('button', { name: 'Files', exact: true }).click()
  await page.getByRole('button', { name: 'Filter project files' }).click()
  await page
    .getByRole('menu', { name: 'Filter project files' })
    .getByRole('menuitemradio')
    .last()
    .click()
  const browser = page.getByLabel('Local file browser')
  await expect(browser.getByRole('list', { name: 'Directory contents' })).toBeVisible()
  const address = browser.getByLabel('Directory path')
  const canonicalDirectory = await realpath(directory)
  await address.fill(canonicalDirectory)
  await expect(address).toHaveValue(canonicalDirectory)
  await address.press('Enter')
  await expect(address).toHaveValue(canonicalDirectory)
}

const openVideoFile = async (page: Page, name: string): Promise<void> => {
  await page
    .getByRole('list', { name: 'Directory contents' })
    .getByRole('button')
    .filter({ hasText: name })
    .click()
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  )
}

test('plays and seeks local video while resizing the same workbench player', async ({ app }) => {
  const directory = await app.createTestDirectory('local-video')
  await Promise.all(
    [landscape, portrait].map((name) => copyFile(mediaFixture(name), join(directory, name)))
  )
  await app.completeOnboarding()
  const page = await app.configureFakeAgent()
  await writeFile(join(directory, 'notes.txt'), 'Video preview companion notes.')
  await openVideoFolder(page, directory)

  const fileTabGutter = (): Promise<number[]> =>
    page.getByRole('tabpanel', { name: /notes\.txt|landscape\.mp4/ }).evaluate((tab) => {
      const panel = tab.parentElement!.getBoundingClientRect()
      const content = tab.getBoundingClientRect()
      return [content.left - panel.left, panel.right - content.right]
    })
  await openVideoFile(page, 'notes.txt')
  const textGutter = await fileTabGutter()
  await page.getByRole('tab', { name: 'Files', exact: true }).click()
  await openVideoFile(page, landscape)
  expect.soft(await fileTabGutter()).toEqual(textGutter)

  const video = videoElement(page)
  const controls = page.getByTestId('video-preview-controls')
  await expect.poll(() => readMedia(page)).toMatchObject({ width: 192, height: 108, paused: true })
  const insets = await video.evaluate((element) => {
    const content = element
      .closest('[data-testid="preview-file-content-surface"]')!
      .getBoundingClientRect()
    const frame = element.getBoundingClientRect()
    return [
      frame.top - content.top,
      frame.left - content.left,
      content.right - frame.right,
      content.bottom - frame.bottom
    ]
  })
  expect(insets).toEqual([0, 0, 0, 0])
  await page.getByRole('slider', { name: 'Playback position' }).press('Shift+Tab')
  const player = page.getByTestId('video-preview')
  await expect(player).toBeFocused()
  await expect(player).toHaveCSS('outline-offset', '-2px')
  expect.soft(await page.getByRole('button', { name: 'Open video address' }).count()).toBe(0)
  expect.soft(await page.getByRole('button', { name: 'Choose another video' }).count()).toBe(0)
  await video.click()
  await expect.poll(async () => (await readMedia(page)).paused, { timeout: 3_000 }).toBe(false)
  await video.click()
  await expect.poll(async () => (await readMedia(page)).paused).toBe(true)
  const dockedSize = await video.boundingBox()
  expect(dockedSize).not.toBeNull()
  await expect(video).toHaveCSS('object-fit', 'contain')
  await expect(page.getByTestId('video-preview')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
  await video.evaluate((element) => element.setAttribute('data-test-media-node', 'original'))
  await page.getByRole('button', { name: 'Playback speed' }).click()
  await page.getByRole('menuitemcheckbox', { name: '1.5×', exact: true }).click()
  await page.getByRole('button', { name: 'Mute video' }).click()
  await expect.poll(() => readMedia(page)).toMatchObject({ rate: 1.5, muted: true })
  await page.getByRole('button', { name: 'Unmute video' }).click()
  const volume = page.getByRole('slider', { name: 'Playback volume' })
  await volume.press('ArrowLeft')
  await expect.poll(async () => (await readMedia(page)).volume).toBeLessThan(1)

  const position = page.getByRole('slider', { name: 'Playback position' })
  await position.press('ArrowRight')
  await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Play video', exact: true }).click()
  await expect.poll(async () => (await readMedia(page)).paused).toBe(false)
  await expect(controls).toHaveAttribute('data-visible', 'false')
  await expect(controls).toHaveJSProperty('inert', true)

  await showControls(page)
  const bar = await page.getByTestId('video-time-track').boundingBox()
  expect(bar).not.toBeNull()
  await page.mouse.move(bar!.x + bar!.width * 0.3, bar!.y + bar!.height / 2)
  await page.clock.install()
  await page.mouse.down()
  await page.mouse.move(bar!.x + bar!.width * 0.5, bar!.y + bar!.height / 2)
  await page.clock.fastForward(3_100)
  await expect(controls).toHaveAttribute('data-visible', 'true')
  await page.mouse.up()
  await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(10)

  // Keyboard entry and the menu also hold the bar beyond the idle delay.
  await position.press('ArrowLeft')
  await page.clock.fastForward(3_100)
  await expect(controls).toHaveAttribute('data-visible', 'true')

  for (let pass = 0; pass < 2; pass++) {
    // Each presentation pass starts with enough media remaining for the control interactions.
    await showControls(page)
    await position.press('Home')
    await expect.poll(async () => (await readMedia(page)).time).toBeLessThan(2)
    if ((await readMedia(page)).paused) {
      await page.getByRole('button', { name: 'Play video', exact: true }).click()
    }
    await expect.poll(() => readMedia(page)).toMatchObject({ paused: false, ended: false })
    await showControls(page)
    const prior = await readMedia(page)
    await page.getByRole('button', { name: 'Expand video preview' }).click()
    const expanded = page.getByRole('dialog', { name: `Preview ${landscape}` })
    await expect(expanded).toBeVisible()
    await expect
      .poll(async () => (await video.boundingBox())!.width)
      .toBeGreaterThan(dockedSize!.width)
    await expanded.getByRole('button', { name: 'Playback speed' }).click()
    await page.clock.fastForward(3_100)
    await expect(controls).toHaveAttribute('data-visible', 'true')
    await expect(page.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toBeHidden()
    await page.clock.runFor(20)
    await expect(expanded.getByRole('button', { name: 'Playback speed' })).toBeFocused()
    await expect(expanded).toBeVisible()
    if (pass === 0) {
      await expanded.getByRole('button', { name: 'Mute video', exact: true }).click()
      await expanded.getByRole('button', { name: 'Unmute video', exact: true }).click()
      await page.clock.fastForward(3_100)
      await expect(controls).toHaveAttribute('data-visible', 'false')
      await expect(page.getByTestId('video-preview')).toBeFocused()
      await page.keyboard.press('Escape')
    } else {
      await expanded.getByRole('button', { name: 'Restore video preview' }).click()
    }
    await expect(expanded).toBeHidden()
    await expect.poll(async () => (await video.boundingBox())!.width).toBeCloseTo(dockedSize!.width)
    await expect(video).toHaveAttribute('data-test-media-node', 'original')
    await expect
      .poll(() => readMedia(page))
      .toMatchObject({
        paused: false,
        ended: false,
        volume: prior.volume,
        rate: prior.rate,
        muted: prior.muted
      })
    await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(prior.time)
  }

  await showControls(page)
  await page.getByRole('button', { name: 'Pause video', exact: true }).click()
  const paused = await readMedia(page)
  expect(paused.paused).toBe(true)
  await page.getByRole('button', { name: 'Expand video preview' }).click()
  const expanded = page.getByRole('dialog', { name: `Preview ${landscape}` })
  await expanded.getByRole('button', { name: 'Restore video preview' }).click()
  await expect(expanded).toBeHidden()
  await expect(video).toHaveAttribute('data-test-media-node', 'original')
  expect(await readMedia(page)).toEqual(paused)

  await page.getByRole('tab', { name: 'Files', exact: true }).click()
  await openVideoFile(page, portrait)
  await expect.poll(() => readMedia(page)).toMatchObject({ width: 108, height: 192, paused: true })
  await expect(video).toHaveCSS('object-fit', 'contain')
  await expect(page.getByTestId('video-preview')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
  await page.getByRole('button', { name: 'Play video', exact: true }).click()
  await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(0)
})

test('plays HTTPS progressively and resumes after seeking ahead of the buffer', async ({ app }) => {
  const { privateKey, publicKey } = await webcrypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  )
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: '01',
      name: 'CN=127.0.0.1',
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 86_400_000),
      signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      keys: { privateKey, publicKey },
      extensions: [new SubjectAlternativeNameExtension([{ type: 'ip', value: '127.0.0.1' }])]
    },
    webcrypto as unknown as Crypto
  )
  const pem = certificate.toString('pem')
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', privateKey))
  const key = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64')}\n-----END PRIVATE KEY-----\n`
  const data = await readFile(mediaFixture(landscape))
  const webm = await readFile(mediaFixture(portrait))
  const prefixLength = 32_768
  const rangeStarts: number[] = []
  const pendingTail = new Set<() => void>()
  let tailAvailable = false
  const service = createServer({ cert: pem, key }, (request, response) => {
    if (request.url === `/${portrait}`) {
      response
        .writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': webm.length })
        .end(webm)
      return
    }
    if (request.url !== `/${landscape}`) {
      response.writeHead(404, { 'Cache-Control': 'no-store', 'Content-Length': 0 }).end()
      return
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    const start = Number(range?.[1] ?? 0)
    const requestedEnd = Math.min(Number(range?.[2] || data.length - 1), data.length - 1)
    const end = range && start === 0 ? Math.min(requestedEnd, prefixLength - 1) : requestedEnd
    const headers = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4'
    }
    if (range) rangeStarts.push(start)
    const send = (): void => {
      response
        .writeHead(range ? 206 : 200, {
          ...headers,
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {})
        })
        .end(data.subarray(start, end + 1))
    }
    // Deliver the metadata and early frames first. Hold later bytes until playback seeks ahead.
    if (start >= prefixLength && !tailAvailable) {
      pendingTail.add(send)
      response.once('close', () => pendingTail.delete(send))
    } else {
      send()
    }
  })

  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  try {
    const address = service.address()
    if (!address || typeof address === 'string') throw new Error('Missing video fixture port')
    const origin = `https://127.0.0.1:${address.port}`
    const directory = await app.createTestDirectory('online-video')
    await Promise.all([landscape, portrait].map((name) => writeFile(join(directory, name), '')))
    await app.completeOnboarding()
    const page = await app.configureFakeAgent()
    await app.trustLoopbackCertificate(pem, 'main')
    await app.serveVideoPreviewsFrom(origin)
    await openVideoFolder(page, directory)
    await openVideoFile(page, landscape)
    await expect.poll(() => readMedia(page)).toMatchObject({ paused: true, width: 192 })
    await page.getByRole('button', { name: 'Play video', exact: true }).click()
    await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(0.2)
    expect(rangeStarts).toContain(0)
    const bufferedUntil = await videoElement(page).evaluate((video: HTMLVideoElement) =>
      video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0
    )
    expect(bufferedUntil).toBeGreaterThan(0)
    expect(bufferedUntil).toBeLessThan(14)
    await showControls(page)
    const bounds = await page.getByTestId('video-time-track').boundingBox()
    expect(bounds).not.toBeNull()
    await page.mouse.click(bounds!.x + bounds!.width * 0.68, bounds!.y + bounds!.height / 2)
    await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(bufferedUntil)
    await expect(page.getByRole('status', { name: 'Buffering video' })).toBeVisible()
    await expect.poll(() => rangeStarts.some((start) => start >= prefixLength)).toBe(true)
    const seekPosition = (await readMedia(page)).time
    tailAvailable = true
    pendingTail.forEach((send) => send())
    pendingTail.clear()
    await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(seekPosition + 0.2)
    await expect.poll(() => readMedia(page)).toMatchObject({ paused: false, error: undefined })
    await page.getByRole('tab', { name: 'Files', exact: true }).click()
    await openVideoFile(page, portrait)
    await expect
      .poll(() => readMedia(page))
      .toMatchObject({ width: 108, height: 192, paused: true })
    await page.getByRole('button', { name: 'Play video', exact: true }).click()
    await expect.poll(async () => (await readMedia(page)).time).toBeGreaterThan(0)
  } finally {
    service.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      service.close((error) => (error ? reject(error) : resolve()))
    )
  }
})
