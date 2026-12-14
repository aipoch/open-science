import { createRequire } from 'node:module'
import { access, readFile, stat, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import sharp from 'sharp'
import { verifySceneOpeningBrand } from './opening-brand-review.js'
import {
  assertResearchVideoPlayerSize,
  filmVisualCheckSchema,
  RESEARCH_VIDEO_EXPORT_OPTIONS,
  researchVideoExportTimeout,
  type FilmVisualResult,
  type FilmVisualIssue,
  type ResearchVideoResolution,
  type ResearchVideoStep
} from './contracts.js'
import { exportResearchVideoMp4, readFilmNarration, type VideoEncoderPaths } from './export-mp4.js'

// Install only the browser for the pinned controller. Playwright's general CLI also installs
// a video recorder binary; Film already owns the encoder and probe used for its output.
type BrowserComponent = { executablePath(): string | undefined }
const { registry } = createRequire(import.meta.url)('playwright-core/lib/coreBundle').registry as {
  registry: {
    findExecutable(name: string): BrowserComponent
    install(components: BrowserComponent[], options: { gc: boolean }): Promise<void>
  }
}
let installing: Promise<void> | undefined
export async function prepareFilmBrowser(): Promise<void> {
  const shell = registry.findExecutable('chromium-headless-shell')
  const path = shell.executablePath()
  if (!path) throw new Error('Film rendering is unavailable on this platform.')
  try {
    await access(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await (installing ??= registry.install([shell], { gc: false }).finally(() => {
      installing = undefined
    }))
  }
}

class FilmPlayerLoadError extends Error {
  constructor(
    readonly code: 'ERR_FAILED' | 'ERR_ABORTED',
    cause: Error
  ) {
    super(cause.message, { cause })
  }
}

function classifyPlayerLoadError(error: unknown): FilmPlayerLoadError | undefined {
  if (!(error instanceof Error)) return undefined
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ERR_FAILED' || code === 'ERR_ABORTED') return new FilmPlayerLoadError(code, error)
  const reported = /\bnet::(ERR_FAILED|ERR_ABORTED)\b/u.exec(error.message)?.[1]
  if (reported === 'ERR_FAILED' || reported === 'ERR_ABORTED')
    return new FilmPlayerLoadError(reported, error)
  return undefined
}

async function openPlayer<T>(
  html: Buffer,
  aspect: '16x9' | '9x16',
  density: number,
  sceneVideo: boolean,
  signal: AbortSignal,
  inspect: (page: Page, duration: number) => Promise<T>
): Promise<T> {
  const browser = await chromium.launch({
    chromiumSandbox: true,
    timeout: 30_000,
    args: [
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ...(process.platform === 'darwin'
        ? ['--enable-gpu', '--use-gl=angle', '--use-angle=metal']
        : [])
    ]
  })
  const abort = (): void => {
    void browser.close().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    const viewport =
      aspect === '16x9' ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 }
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: density,
      offline: true,
      serviceWorkers: 'block',
      acceptDownloads: false
    })
    const page = await context.newPage()
    const url = 'https://research-video.invalid/player?render&ar=' + aspect
    let served = false
    await context.route('**/*', (route) => {
      if (served || route.request().url() !== url || route.request().frame() !== page.mainFrame())
        return route.abort()
      served = true
      return route.fulfill({
        body: html,
        contentType: 'text/html',
        headers: {
          'Content-Security-Policy': sceneVideo
            ? "sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; frame-src about:; base-uri 'none'; form-action 'none'"
            : "sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; frame-src about:; base-uri 'none'; form-action 'none'"
        }
      })
    })
    try {
      await page.goto(url)
    } catch (error) {
      signal.throwIfAborted()
      throw classifyPlayerLoadError(error) ?? error
    }
    const stage = (await page.evaluate('window.__ready')) as
      { W: number; H: number; duration: number } | undefined
    if (
      !stage ||
      stage.W !== viewport.width ||
      stage.H !== viewport.height ||
      !Number.isFinite(stage.duration) ||
      stage.duration <= 0 ||
      stage.duration > 3600
    )
      throw new Error('Invalid research video stage')
    return await inspect(page, stage.duration)
  } finally {
    signal.removeEventListener('abort', abort)
    await browser.close()
  }
}

async function withPlayer<T>(
  htmlPath: string,
  aspect: '16x9' | '9x16',
  density: number,
  sceneVideo: boolean,
  signal: AbortSignal,
  inspect: (page: Page, duration: number) => Promise<T>
): Promise<T> {
  signal.throwIfAborted()
  assertResearchVideoPlayerSize((await stat(htmlPath)).size)
  const html = await readFile(htmlPath, { signal })
  assertResearchVideoPlayerSize(html.length)
  if (!html.subarray(0, 4096).includes('<meta name="open-science-research-video" content="1">'))
    throw new Error('Not a supported research video player')
  for (let attempt = 0; ; attempt++) {
    try {
      return await openPlayer(html, aspect, density, sceneVideo, signal, inspect)
    } catch (error) {
      if (!(error instanceof FilmPlayerLoadError)) throw error
      signal.throwIfAborted()
      if (attempt > 0) throw error.cause
    }
  }
}

export async function inspectSceneInChromium(
  htmlPath: string,
  signal: AbortSignal
): Promise<Pick<FilmVisualResult, 'sceneStudy' | 'sceneTitle' | 'sceneColor'>> {
  return withPlayer(
    htmlPath,
    '16x9',
    1,
    true,
    AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    async (page) => {
      const { sceneStudy, sceneTitle } = filmVisualCheckSchema.parse(
        await page.evaluate('window.__checkFilm()')
      )
      const { dominant } = await sharp(await page.screenshot())
        .resize(64, 36)
        .stats()
      const sceneColor =
        '#' +
        [dominant.r, dominant.g, dominant.b]
          .map((channel) => channel.toString(16).padStart(2, '0'))
          .join('')
      return { sceneStudy, sceneTitle, sceneColor }
    }
  )
}

export async function checkFilmInChromium(
  htmlPath: string,
  signal: AbortSignal,
  sceneVideo = false
): Promise<FilmVisualIssue[]> {
  const issues: FilmVisualIssue[] = []
  for (const aspect of sceneVideo ? (['16x9'] as const) : (['9x16', '16x9'] as const)) {
    await withPlayer(
      htmlPath,
      aspect,
      1,
      sceneVideo,
      AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      async (page) => {
        const result = filmVisualCheckSchema.parse(await page.evaluate('window.__checkFilm()'))
        if (sceneVideo && !result.sceneStudy && !result.issues.length) {
          await verifySceneOpeningBrand(
            result.frames[0]!.time,
            { width: 1920, height: 1080 },
            (script) => page.evaluate(script),
            (clip) => page.screenshot({ clip, type: 'png' })
          )
        }
        for (const issue of result.issues)
          issues.push({ ...issue, message: (aspect + ': ' + issue.message).slice(0, 500) })
      }
    )
  }
  return issues
}

export async function renderFilmInChromium(
  request: VideoEncoderPaths & {
    htmlPath: string
    resolution: ResearchVideoResolution
    sceneVideo?: true
  },
  parentSignal: AbortSignal,
  report: (step: ResearchVideoStep) => void
): Promise<string> {
  const { width, height } = RESEARCH_VIDEO_EXPORT_OPTIONS[request.resolution]
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal])
  let timer = setTimeout(() => controller.abort(new Error('Film player setup timed out')), 30_000)
  try {
    return await withPlayer(
      request.htmlPath,
      '16x9',
      Math.max(1, width / 1920),
      request.sceneVideo === true,
      signal,
      async (page, duration) => {
        clearTimeout(timer)
        timer = setTimeout(
          () => controller.abort(new Error('Video export timed out')),
          researchVideoExportTimeout(request.resolution, duration)
        )
        const audio: unknown = await page.evaluate("window.VIDEO_ASSETS['mix.wav']")
        const narration = readFilmNarration(audio)
        const audioPath = join(dirname(request.htmlPath), narration.name)
        const outputPath = request.htmlPath + '.mp4'
        await writeFile(audioPath, narration.bytes, {
          flag: 'wx',
          signal
        })
        await exportResearchVideoMp4({
          ...request,
          width,
          height,
          duration,
          audioPath,
          outputPath,
          signal,
          renderer: {
            async capture(time, captureSignal) {
              captureSignal.throwIfAborted()
              const stop = (): void => controller.abort(captureSignal.reason)
              captureSignal.addEventListener('abort', stop, { once: true })
              try {
                await page.evaluate(async (seconds) => {
                  await (window as unknown as { __seek(t: number): unknown }).__seek(seconds)
                  await new Promise((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve))
                  )
                }, time)
                const frame = await page.screenshot({ type: 'png' })
                return width < 1920
                  ? await sharp(frame).resize(width, height).png().toBuffer()
                  : frame
              } finally {
                captureSignal.removeEventListener('abort', stop)
              }
            }
          },
          onProgress: (completed, total) => report({ phase: 'rendering', completed, total }),
          onPhase: (phase) => report({ phase })
        })
        return outputPath
      }
    )
  } finally {
    clearTimeout(timer)
  }
}
