import { ResearchVideoEncoderCleanupError } from '@aipoch/research-film/export'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { checkResearchVideoHtml, renderResearchVideoMp4 } from './export-electron'

const electron = vi.hoisted(() => {
  const clearData = vi.fn(async () => {})
  const loadURL = vi.fn<(url: string) => Promise<void>>(async () => {})
  const executeJavaScript = vi.fn<() => Promise<unknown>>(async () => ({
    W: 0,
    H: 0,
    duration: 0
  }))
  const destroy = vi.fn()
  const setContentSize = vi.fn()
  const setZoomFactor = vi.fn()
  const display = vi.fn(() => ({ scaleFactor: 1 }))
  const resize = vi.fn(() => ({ toPNG: () => Buffer.from('frame') }))
  const toBitmap = vi.fn(() => Buffer.from('retina bitmap'))
  const getSize = vi.fn(() => ({ width: 3840, height: 2160 }))
  const getScaleFactors = vi.fn(() => [1])
  const createFromBitmap = vi.fn(() => ({ resize }))
  const capturePage = vi.fn(async () => ({
    getSize,
    getScaleFactors,
    toBitmap,
    resize
  }))
  const protocol = { handle: vi.fn(), unhandle: vi.fn() }
  const fromPartition = vi.fn(() => ({
    clearData,
    clearStorageData: clearData,
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    protocol
  }))
  const BrowserWindow = vi.fn(function () {
    return {
      loadURL,
      destroy,
      getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      setContentSize,
      isDestroyed: () => false,
      webContents: {
        executeJavaScript,
        capturePage,
        setZoomFactor,
        setWindowOpenHandler: vi.fn(),
        on: vi.fn()
      }
    }
  })
  return {
    clearData,
    loadURL,
    executeJavaScript,
    destroy,
    protocol,
    fromPartition,
    BrowserWindow,
    setContentSize,
    setZoomFactor,
    display,
    capturePage,
    resize,
    getSize,
    getScaleFactors,
    toBitmap,
    createFromBitmap
  }
})

const encode = vi.hoisted(() =>
  vi.fn(
    async ({
      outputPath
    }: Parameters<typeof import('@aipoch/research-film/export').exportResearchVideoMp4>[0]) => {
      await writeFile(outputPath, 'verified video')
    }
  )
)
vi.mock('@aipoch/research-film/export', async (original) => ({
  ...(await original<typeof import('@aipoch/research-film/export')>()),
  exportResearchVideoMp4: encode
}))

vi.mock('electron', () => ({
  BrowserWindow: electron.BrowserWindow,
  nativeImage: { createFromBitmap: electron.createFromBitmap },
  screen: { getDisplayMatching: electron.display },
  session: { fromPartition: electron.fromPartition }
}))

it('cancels queued exports and holds the shared partition until teardown completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-video-electron-'))
  const cleaning = Promise.withResolvers<void>()
  const cleaned = Promise.withResolvers<void>()
  const first = new AbortController()
  const cancelled = new AbortController()
  const second = new AbortController()
  const exports: Promise<unknown>[] = []
  const start = (name: string, controller: AbortController): Promise<unknown> => {
    const task = renderResearchVideoMp4(
      { htmlPath: join(root, `${name}.html`), encoderPath: '', probePath: '' },
      controller.signal
    ).catch((error: unknown) => error)
    exports.push(task)
    return task
  }
  electron.clearData.mockImplementationOnce(() => {
    cleaning.resolve()
    return cleaned.promise
  })
  try {
    await Promise.all(
      ['first', 'second'].map((name) =>
        writeFile(
          join(root, `${name}.html`),
          '<meta name="open-science-research-video" content="1">'
        )
      )
    )
    electron.executeJavaScript.mockResolvedValueOnce(undefined)
    const firstExport = start('first', first)
    await cleaning.promise

    const cancelledExport = start('missing', cancelled)
    const reviewDeadline = vi.spyOn(AbortSignal, 'timeout')
    const review = checkResearchVideoHtml(
      { htmlPath: join(root, 'second.html'), includeFrames: false },
      cancelled.signal
    ).catch((error) => error)
    expect(reviewDeadline).not.toHaveBeenCalledWith(120_000)
    reviewDeadline.mockRestore()
    const secondExport = start('second', second)
    const reason = new Error('cancelled while waiting')
    cancelled.abort(reason)
    expect(await cancelledExport).toBe(reason)
    expect(await review).toBe(reason)
    expect(electron.BrowserWindow).toHaveBeenCalledOnce()
    expect(electron.protocol.unhandle).toHaveBeenCalledWith('https')

    cleaned.resolve()
    expect(await firstExport).toMatchObject({
      message: 'The research film player did not initialize. Regenerate the film and try again.',
      failureCode: 'player-not-ready'
    })
    expect(await secondExport).toMatchObject({
      message: 'Invalid research video stage',
      failureCode: 'player-invalid-stage'
    })
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(2)
    expect(electron.fromPartition).toHaveBeenCalledOnce()
    expect(electron.destroy).toHaveBeenCalledTimes(2)
    expect(electron.loadURL.mock.calls[0]).not.toEqual(electron.loadURL.mock.calls[1])

    electron.clearData.mockRejectedValueOnce(new Error('clear failed'))
    expect(await start('first', first)).toMatchObject({
      message: 'Invalid research video stage',
      failureCode: 'player-invalid-stage'
    })
    electron.clearData.mockRejectedValueOnce(new Error('still dirty'))
    expect(await start('second', second)).toEqual(new Error('still dirty'))
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(3)
    expect(await start('second', second)).toMatchObject({
      message: 'Invalid research video stage',
      failureCode: 'player-invalid-stage'
    })
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(4)
  } finally {
    first.abort()
    cancelled.abort()
    second.abort()
    cleaned.resolve()
    await Promise.all(exports)
    await rm(root, { force: true, recursive: true })
  }
})

it('keeps a completed export when browser data cleanup fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'research-video-electron-'))
  const htmlPath = join(root, 'player.html')
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    electron.executeJavaScript
      .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 1 })
      .mockResolvedValueOnce('data:audio/wav;base64,YQ==')
    electron.clearData.mockRejectedValueOnce(new Error('clear failed'))
    await expect(
      renderResearchVideoMp4(
        { htmlPath, encoderPath: '', probePath: '' },
        new AbortController().signal
      )
    ).resolves.toBe(`${htmlPath}.mp4`)
    expect(await readFile(`${htmlPath}.mp4`, 'utf8')).toBe('verified video')
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

it('clears failed review navigation before retrying in a new hidden window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-retry-window-'))
  const htmlPath = join(root, 'player.html')
  const loaded: string[] = []
  const first = new Error("ERR_FAILED (-2) loading 'https://research-video.invalid/player'")
  electron.loadURL
    .mockImplementationOnce(async (url) => {
      loaded.push(url)
      throw first
    })
    .mockImplementationOnce(async (url) => {
      expect(electron.destroy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        electron.clearData.mock.invocationCallOrder.at(-1)!
      )
      expect(url).not.toBe(loaded[0])
    })
  electron.executeJavaScript
    .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 1 })
    .mockResolvedValueOnce({
      issues: [{ scene: 'hook', message: 'test issue' }],
      frames: [{ scene: 'hook', time: 0 }]
    })
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    await expect(
      checkResearchVideoHtml(
        { htmlPath, includeFrames: false, sceneVideo: true },
        new AbortController().signal
      )
    ).resolves.toEqual({ issues: [{ scene: 'hook', message: '16x9: test issue' }], frames: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('cancels a player load that never settles after its window is destroyed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-stuck-window-'))
  const htmlPath = join(root, 'player.html')
  const loading = Promise.withResolvers<void>()
  const load = Promise.withResolvers<void>()
  const controller = new AbortController()
  const settled = vi.fn()
  electron.loadURL.mockImplementationOnce(() => {
    loading.resolve()
    return load.promise
  })
  await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
  const task = renderResearchVideoMp4(
    { htmlPath, encoderPath: '', probePath: '' },
    controller.signal
  ).then(settled, settled)
  try {
    await loading.promise
    const reason = new Error('Cancelled during load')
    controller.abort(reason)
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(reason), { timeout: 300 })
  } finally {
    load.resolve()
    await task
    await rm(root, { force: true, recursive: true })
  }
})

it('bounds partition cleanup without mounting another player on a dirty partition', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-stuck-reset-'))
  const htmlPath = join(root, 'player.html')
  const clearing = Promise.withResolvers<void>()
  const cleared = Promise.withResolvers<void>()
  const start = (): Promise<unknown> =>
    renderResearchVideoMp4(
      { htmlPath, encoderPath: '', probePath: '' },
      new AbortController().signal
    ).catch((error: unknown) => error)
  electron.clearData.mockImplementationOnce(() => {
    vi.useFakeTimers()
    clearing.resolve()
    return cleared.promise
  })
  await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
  const first = start()
  try {
    await clearing.promise
    const mounted = electron.BrowserWindow.mock.calls.length
    const resets = electron.clearData.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(await first).toMatchObject({
      message: 'Invalid research video stage',
      failureCode: 'player-invalid-stage'
    })
    // The prior reset is still pending; trying again must not start a second reset or window.
    expect(await start()).toEqual(new Error('Film export browser cleanup timed out.'))
    expect(electron.clearData).toHaveBeenCalledTimes(resets)
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(mounted)
    cleared.resolve()
    vi.useRealTimers()
    expect(await start()).toMatchObject({
      message: 'Invalid research video stage',
      failureCode: 'player-invalid-stage'
    })
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(mounted + 1)
  } finally {
    cleared.resolve()
    vi.useRealTimers()
    await first
    await rm(root, { force: true, recursive: true })
  }
})

it('keeps encoder inputs when the cancelled backend request deletes its staging directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'film-export-owner-'))
  const staging = join(root, 'backend')
  const htmlPath = join(staging, 'player.html')
  const encoderPath = join(staging, 'ffmpeg')
  const probePath = join(staging, 'ffprobe')
  const ready = Promise.withResolvers<{
    audioPath: string
    encoderPath: string
    probePath: string
  }>()
  const reportFailure = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  const cleanupError = new ResearchVideoEncoderCleanupError(exited.promise)
  const controller = new AbortController()
  let task: Promise<unknown> | undefined
  try {
    await mkdir(staging)
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    await writeFile(encoderPath, 'encoder')
    await writeFile(probePath, 'probe')
    electron.executeJavaScript
      .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 1 })
      .mockResolvedValueOnce('data:audio/wav;base64,YQ==')
    encode.mockImplementationOnce(async (options) => {
      ready.resolve(options)
      await reportFailure.promise
      throw cleanupError
    })
    task = renderResearchVideoMp4({ htmlPath, encoderPath, probePath }, controller.signal).catch(
      (error: unknown) => error
    )
    const owned = await ready.promise
    controller.abort(new Error('Cancelled over native RPC'))
    await rm(staging, { recursive: true })
    await expect(readFile(owned.audioPath, 'utf8')).resolves.toBe('a')
    await expect(readFile(owned.encoderPath, 'utf8')).resolves.toBe('encoder')
    await expect(readFile(owned.probePath, 'utf8')).resolves.toBe('probe')
    reportFailure.resolve()
    expect(await task).toBe(cleanupError)
    await expect(readFile(owned.audioPath, 'utf8')).resolves.toBe('a')
    exited.resolve()
    await vi.waitFor(() =>
      expect(readFile(owned.audioPath)).rejects.toMatchObject({ code: 'ENOENT' })
    )
  } finally {
    reportFailure.resolve()
    exited.resolve()
    await task
    await rm(root, { recursive: true, force: true })
  }
})

it('seeks in the live player for visual defects without starting an encoder', async () => {
  vi.clearAllMocks()
  const root = await mkdtemp(join(tmpdir(), 'film-check-html-'))
  const htmlPath = join(root, 'player.html')
  try {
    await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
    const issues = [{ scene: 'setup', script: 'anims/setup.js', message: 'Overlapping labels' }]
    electron.executeJavaScript
      .mockResolvedValueOnce({ W: 1080, H: 1920, duration: 3 })
      .mockResolvedValueOnce({ issues, frames: [{ scene: 'setup', time: 1.5 }] })
      .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 3 })
      .mockResolvedValueOnce({ issues, frames: [{ scene: 'setup', time: 1.5 }] })
    await expect(
      checkResearchVideoHtml({ htmlPath, includeFrames: true }, new AbortController().signal)
    ).resolves.toEqual({
      issues: [
        { ...issues[0], message: '9x16: Overlapping labels' },
        { ...issues[0], message: '16x9: Overlapping labels' }
      ],
      frames: []
    })
    expect(electron.loadURL).toHaveBeenNthCalledWith(1, expect.stringContaining('ar=9x16'))
    expect(electron.loadURL).toHaveBeenNthCalledWith(2, expect.stringContaining('ar=16x9'))
    expect(electron.executeJavaScript).toHaveBeenCalledWith('window.__checkFilm()')
    expect(encode).not.toHaveBeenCalled()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each([true, undefined] as const)(
  'restricts the export CSP to the host-selected scene mode (%s)',
  async (sceneVideo) => {
    const root = await mkdtemp(join(tmpdir(), 'film-policy-'))
    const htmlPath = join(root, 'player.html')
    try {
      await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
      electron.executeJavaScript.mockResolvedValueOnce(undefined)
      await expect(
        renderResearchVideoMp4(
          { htmlPath, sceneVideo, encoderPath: '', probePath: '' },
          new AbortController().signal
        )
      ).rejects.toThrow('did not initialize')
      const handle = electron.protocol.handle.mock.lastCall![1]
      const response = handle({ url: electron.loadURL.mock.lastCall![0] })
      expect(response.status).toBe(200)
      const csp = response.headers.get('content-security-policy')
      expect(csp).toContain(sceneVideo ? 'connect-src data: blob:' : "connect-src 'none'")
      expect(csp.includes('worker-src blob:')).toBe(!!sceneVideo)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
it.each([
  ['720p', 1, 1280, 720, 1],
  ['1080p', 1, 1920, 1080, 1],
  ['4k', 1, 3840, 2160, 2],
  ['4k', 2, 3840, 2160, 1]
] as const)(
  'captures %s on a %sx display at the requested pixel size',
  async (resolution, scaleFactor, width, height, zoom) => {
    vi.clearAllMocks()
    const root = await mkdtemp(join(tmpdir(), 'film-resolution-'))
    const htmlPath = join(root, 'player.html')
    electron.display.mockReturnValueOnce({ scaleFactor })
    electron.getSize.mockReturnValueOnce({ width: 1920 * zoom, height: 1080 * zoom })
    electron.getScaleFactors.mockReturnValueOnce([scaleFactor])
    electron.executeJavaScript
      .mockResolvedValueOnce({ W: 1920, H: 1080, duration: 1 })
      .mockResolvedValueOnce('data:audio/wav;base64,YQ==')
    encode.mockImplementationOnce(async (options) => {
      expect(options).toMatchObject({ width, height })
      await options.renderer.capture(0, options.signal)
      await writeFile(options.outputPath, 'verified video')
    })
    try {
      await writeFile(htmlPath, '<meta name="open-science-research-video" content="1">')
      await renderResearchVideoMp4(
        { htmlPath, resolution, encoderPath: '', probePath: '' },
        new AbortController().signal
      )
      expect(electron.setZoomFactor).toHaveBeenCalledWith(zoom)
      expect(electron.setZoomFactor.mock.invocationCallOrder[0]).toBeLessThan(
        electron.loadURL.mock.invocationCallOrder[0]
      )
      expect(electron.capturePage).toHaveBeenCalledWith({
        x: 0,
        y: 0,
        width: 1920 * zoom,
        height: 1080 * zoom
      })
      expect(electron.resize).toHaveBeenCalledWith({ width, height, quality: 'best' })
      if (resolution === '4k' && scaleFactor === 2) {
        expect(electron.toBitmap).toHaveBeenCalledWith({ scaleFactor: 2 })
        expect(electron.createFromBitmap).toHaveBeenCalledWith(Buffer.from('retina bitmap'), {
          width: 3840,
          height: 2160
        })
      } else expect(electron.createFromBitmap).not.toHaveBeenCalled()
      if (zoom > 1) expect(electron.setContentSize).toHaveBeenCalledWith(width, height)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
