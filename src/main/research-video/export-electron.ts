import type { ResearchVideoProgress, ResearchVideoStep } from '@aipoch/research-film/contracts'
import {
  assertResearchVideoPlayerSize,
  filmVisualCheckSchema,
  researchVideoResolutionSchema,
  RESEARCH_VIDEO_EXPORT_OPTIONS,
  researchVideoExportTimeout,
  type ResearchVideoResolution,
  type FilmVisualResult
} from '@aipoch/research-film/contracts'
import type { VideoEncoderPaths } from '@aipoch/research-film/export'
import { app, BrowserWindow, nativeImage, screen, session } from 'electron'
import { createRequire } from 'node:module'
import { readFile, writeFile, rm, link, rename } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  assertVideoEncoderReady,
  exportResearchVideoMp4,
  readFilmNarration,
  ResearchVideoEncoderCleanupError
} from '@aipoch/research-film/export'
import { verifySceneOpeningBrand } from '@aipoch/research-film/opening-brand-review'
import { scenePlayerPolicy } from '../managed-preview-policy'
import { waitForFilmStep } from './wait'
import { createFilmReviewTiming, type FilmReviewStep } from './review-timing'
import type { FilmHtmlCheckRequest } from '../desktop-native-contract'
import { diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { filmLog as log, FilmDiagnosticError } from './diagnostics'
import { OS_TEMPORARY_PREFIXES, createOwnedTemporaryDirectory } from '../owned-temporary-directory'

const activeProgress = new Map<string, ResearchVideoProgress>()
const renderWaiters = new Set<() => void>()
let renderActive = false
let renderSession: Electron.Session | undefined
let needsReset = false
let resetting: Promise<void> | undefined
let resetTimedOut = false
let playerMounted = false
let activePlayer: { url: string; allowBlobs: boolean } | undefined

const acquireRenderSlot = async (signal: AbortSignal): Promise<void> => {
  signal.throwIfAborted()
  if (!renderActive) {
    renderActive = true
    return
  }
  await new Promise<void>((resolve, reject) => {
    const grant = (): void => {
      renderWaiters.delete(grant)
      signal.removeEventListener('abort', cancel)
      resolve()
    }
    const cancel = (): void => {
      renderWaiters.delete(grant)
      reject(signal.reason)
    }
    renderWaiters.add(grant)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

const resetRenderSession = async (
  isolated: Electron.Session,
  signal?: AbortSignal
): Promise<void> => {
  signal?.throwIfAborted()
  const error = new Error('Film export browser cleanup timed out.')
  if (resetTimedOut) throw error
  const pending = (resetting ??= Promise.resolve()
    .then(async () => {
      activePlayer = undefined
      if (playerMounted) {
        isolated.protocol.unhandle('https')
        playerMounted = false
      }
      await isolated.clearData()
      needsReset = false
    })
    .finally(() => {
      resetting = undefined
      resetTimedOut = false
    }))
  const deadline = new AbortController()
  const timer = setTimeout(() => {
    resetTimedOut = true
    deadline.abort(error)
  }, 5_000)
  return waitForFilmStep(
    signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
    () => pending
  ).finally(() => clearTimeout(timer))
}

const createRenderSession = (): Electron.Session => {
  const isolated = session.fromPartition('research-video-export', { cache: false })
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.webRequest.onBeforeRequest((details, callback) =>
    callback({
      cancel:
        details.url !== activePlayer?.url &&
        !details.url.startsWith('data:') &&
        !(activePlayer?.allowBlobs && details.url.startsWith('blob:'))
    })
  )
  return isolated
}

export const readResearchVideoExportProgress = (request: {
  htmlPath: string
}): ResearchVideoProgress | null => activeProgress.get(request.htmlPath) ?? null

const withoutReviewTiming: FilmReviewStep = (_phase, work) => work()

type FilmStage = { duration: number; W: number; H: number }
type FilmViewport = { width: number; height: number }
type FilmPlayerInspector<T> = (
  window: BrowserWindow,
  metadata: FilmStage,
  setupSignal: AbortSignal,
  viewport: FilmViewport
) => Promise<T>

class FilmPlayerLoadError extends FilmDiagnosticError {
  constructor(
    readonly code: 'ERR_FAILED' | 'ERR_ABORTED',
    override readonly cause: Error
  ) {
    super('player-load-failed', cause.message)
  }
}

function classifyPlayerLoadError(error: unknown): FilmPlayerLoadError | undefined {
  if (!(error instanceof Error)) return undefined
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ERR_FAILED' || code === 'ERR_ABORTED') return new FilmPlayerLoadError(code, error)
  const reported = /^(ERR_FAILED|ERR_ABORTED) \(-[23]\) loading /u.exec(error.message)?.[1]
  if (reported === 'ERR_FAILED' || reported === 'ERR_ABORTED')
    return new FilmPlayerLoadError(reported, error)
  return undefined
}

/** A single isolated partition is shared by HTML review and MP4 capture. */
async function withFilmPlayer<T>(
  htmlPath: string,
  signal: AbortSignal,
  inspectPlayer: FilmPlayerInspector<T>,
  resolution?: ResearchVideoResolution,
  aspect: '16x9' | '9x16' = '16x9',
  sceneVideo = false,
  timing?: ReturnType<typeof createFilmReviewTiming>
): Promise<T> {
  const step = timing?.step ?? withoutReviewTiming
  await step('render-queue', () => acquireRenderSlot(signal))
  try {
    return await openFilmPlayer(
      htmlPath,
      signal,
      inspectPlayer,
      resolution,
      aspect,
      sceneVideo,
      timing
    )
  } finally {
    const next = renderWaiters.values().next().value
    if (next) next()
    else renderActive = false
  }
}

async function openFilmPlayer<T>(
  htmlPath: string,
  signal: AbortSignal,
  inspectPlayer: FilmPlayerInspector<T>,
  resolution?: ResearchVideoResolution,
  aspect: '16x9' | '9x16' = '16x9',
  sceneVideo = false,
  timing?: ReturnType<typeof createFilmReviewTiming>
): Promise<T> {
  signal.throwIfAborted()
  const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const step = timing?.step ?? withoutReviewTiming
  const html = await step('read-html', () =>
    waitForFilmStep(setupSignal, () =>
      readFile(htmlPath, { encoding: 'utf8', signal: setupSignal })
    )
  )
  assertResearchVideoPlayerSize(Buffer.byteLength(html))
  if (!html.includes('<meta name="open-science-research-video" content="1">'))
    throw new FilmDiagnosticError('player-unsupported', 'Not a supported research video player')
  for (let attempt = 0; ; attempt++) {
    try {
      return await inspectFilmPlayer(
        html,
        setupSignal,
        inspectPlayer,
        resolution,
        aspect,
        sceneVideo,
        timing
      )
    } catch (error) {
      if (!(error instanceof FilmPlayerLoadError)) throw error
      setupSignal.throwIfAborted()
      if (attempt > 0) throw error.cause
      if (timing) timing.recordRetry(error.code)
      else
        log.info('film export load retry', {
          phase: 'load-url',
          code: error.code,
          aspect,
          retryCount: 1
        })
    }
  }
}

async function inspectFilmPlayer<T>(
  html: string,
  setupSignal: AbortSignal,
  inspectPlayer: FilmPlayerInspector<T>,
  resolution: ResearchVideoResolution | undefined,
  aspect: '16x9' | '9x16',
  sceneVideo: boolean,
  timing: ReturnType<typeof createFilmReviewTiming> | undefined
): Promise<T> {
  const step = timing?.step ?? withoutReviewTiming
  const isolated = await step('prepare-session', async () => {
    const isolated = (renderSession ??= createRenderSession())
    if (needsReset) await resetRenderSession(isolated, setupSignal)
    return isolated
  })
  setupSignal.throwIfAborted()
  const width = aspect === '9x16' ? 1080 : 1920
  const height = aspect === '9x16' ? 1920 : 1080
  const playerUrl = `https://research-video.invalid/player?render&ar=${aspect}&job=${randomUUID()}`
  let activeWindow: BrowserWindow | undefined
  needsReset = true
  activePlayer = { url: playerUrl, allowBlobs: sceneVideo }
  try {
    isolated.protocol.handle(
      'https',
      (request) =>
        new Response(request.url === playerUrl ? html : '', {
          status: request.url === playerUrl ? 200 : 403,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': sceneVideo
              ? scenePlayerPolicy
              : "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src about:"
          }
        })
    )
    playerMounted = true
    const window = (activeWindow = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      webPreferences: {
        session: isolated,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    }))
    // Keep the 1920 × 1080 CSS stage and raise its raster density before scripts
    // create canvases. A 1× display must paint real 4K pixels too, not enlarge 1080p.
    const displayScale = resolution ? screen.getDisplayMatching(window.getBounds()).scaleFactor : 1
    if (!Number.isFinite(displayScale) || displayScale <= 0)
      throw new Error('Invalid display scale for video rendering')
    const zoom = resolution
      ? Math.max(1, RESEARCH_VIDEO_EXPORT_OPTIONS[resolution].width / (1920 * displayScale))
      : 1
    const viewport = { width: Math.ceil(width * zoom), height: Math.ceil(height * zoom) }
    if (zoom > 1) window.setContentSize(viewport.width, viewport.height)
    window.webContents.setZoomFactor(zoom)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    if (timing)
      window.webContents.on('render-process-gone', (_event, details) =>
        timing.rendererGone(details)
      )
    const renderCall = <T>(call: () => Promise<T>): Promise<T> => waitForFilmStep(setupSignal, call)
    try {
      await step('load-url', () => renderCall(() => window.loadURL(playerUrl)))
    } catch (error) {
      setupSignal.throwIfAborted()
      throw classifyPlayerLoadError(error) ?? error
    }
    setupSignal.throwIfAborted()
    const metadata = (await step('player-ready', () =>
      renderCall(() => window.webContents.executeJavaScript('window.__ready'))
    )) as FilmStage | null | undefined
    if (metadata == null)
      throw new FilmDiagnosticError(
        'player-not-ready',
        'The research film player did not initialize. Regenerate the film and try again.'
      )
    if (
      metadata.W !== width ||
      metadata.H !== height ||
      !Number.isFinite(metadata.duration) ||
      metadata.duration <= 0 ||
      metadata.duration > 3600
    )
      throw new FilmDiagnosticError('player-invalid-stage', 'Invalid research video stage')
    setupSignal.throwIfAborted()
    return await inspectPlayer(window, metadata, setupSignal, viewport)
  } finally {
    activePlayer = undefined
    if (activeWindow && !activeWindow.isDestroyed()) activeWindow.destroy()
    await resetRenderSession(isolated).catch((error: unknown) =>
      log.warn('Failed to clear Film browser data', diagnosticErrorFields(error))
    )
  }
}
// Use the dominant shade of the rendered overview. Sparse highlights and the color of the
// surrounding workbench should not determine the title treatment. Electron bitmaps are BGRA.
function sceneBackdrop(bitmap: Buffer): string | undefined {
  if (bitmap.length < 4) return undefined
  const bins = new Map<number, number[]>()
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const b = bitmap[i]!,
      g = bitmap[i + 1]!,
      r = bitmap[i + 2]!
    const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4)
    const bin = bins.get(key) ?? [0, 0, 0, 0]
    bin[0]!++
    bin[1]! += r
    bin[2]! += g
    bin[3]! += b
    bins.set(key, bin)
  }
  const [count, ...rgb] = [...bins.values()].sort((a, b) => b[0]! - a[0]!)[0]!
  return (
    '#' +
    rgb
      .map((value) =>
        Math.round(value / count!)
          .toString(16)
          .padStart(2, '0')
      )
      .join('')
  )
}
export async function checkResearchVideoHtml(
  request: FilmHtmlCheckRequest,
  parentSignal: AbortSignal
): Promise<FilmVisualResult> {
  const requestId = randomUUID()
  const check = async (aspect: '16x9' | '9x16'): Promise<FilmVisualResult> => {
    const timing = createFilmReviewTiming(requestId, aspect, request)
    const checking = withFilmPlayer(
      request.htmlPath,
      parentSignal,
      async (window, stage) => {
        const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(120_000)])
        const inspect = <T>(work: () => Promise<T>): Promise<T> => waitForFilmStep(signal, work)
        const result = await timing.step('visual-check', async () =>
          filmVisualCheckSchema.parse(
            await inspect(() => window.webContents.executeJavaScript('window.__checkFilm()'))
          )
        )
        if (request.sceneVideo && !result.sceneStudy && !result.issues.length) {
          await verifySceneOpeningBrand(
            result.frames[0]!.time,
            { width: stage.W, height: stage.H },
            (script) => inspect(() => window.webContents.executeJavaScript(script)),
            (box) => inspect(async () => (await window.webContents.capturePage(box)).toPNG()),
            // The packaged native decoder lives with the staged backend dependencies.
            app.isPackaged
              ? createRequire(join(process.resourcesPath, 'backend', 'package.json'))('sharp')
              : undefined
          )
        }
        const frames: FilmVisualResult['frames'] = []
        if (aspect === '16x9' && request.includeFrames && !result.issues.length) {
          await timing.step('capture-frames', async () => {
            for (const { scene, time } of result.frames) {
              if (time > stage.duration) throw new Error('Invalid film review time')
              await inspect(() =>
                window.webContents.executeJavaScript(
                  `Promise.resolve(window.__seek(${time})).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))`
                )
              )
              const image = await inspect(() =>
                window.webContents.capturePage({ x: 0, y: 0, width: stage.W, height: stage.H })
              )
              if (image.isEmpty()) throw new Error('The HTML review frame was empty.')
              const jpeg = image
                .resize({ width: 960, height: 540, quality: 'best' })
                .toJPEG(78)
                .toString('base64')
              frames.push({ scene, time, jpeg })
            }
          })
        }
        let sceneColor: string | undefined
        if (request.sceneVideo && result.sceneStudy) {
          const image = await inspect(() => window.webContents.capturePage())
          if (!image.isEmpty())
            sceneColor = sceneBackdrop(image.resize({ width: 64, height: 36 }).toBitmap())
        }
        return {
          ...(request.sceneVideo &&
            result.sceneStudy && {
              sceneStudy: result.sceneStudy,
              sceneTitle: result.sceneTitle,
              sceneColor
            }),
          issues: result.issues.map((issue) => ({
            ...issue,
            message: (aspect + ': ' + issue.message).slice(0, 500)
          })),
          frames
        }
      },
      undefined,
      aspect,
      request.sceneVideo,
      timing
    )
    try {
      const result = await checking
      timing.report({ outcome: 'completed', visualIssueCount: result.issues.length })
      return result
    } catch (error) {
      timing.report({
        outcome:
          parentSignal.aborted && error === parentSignal.reason
            ? 'cancelled'
            : error instanceof Error && error.name === 'TimeoutError'
              ? 'timeout'
              : 'failed',
        error: classifyPlayerLoadError(error) ?? error
      })
      throw error
    }
  }
  if (request.sceneVideo) return check('16x9')
  const portrait = await check('9x16')
  const landscape = await check('16x9')
  return { issues: [...portrait.issues, ...landscape.issues], frames: landscape.frames }
}

export async function renderResearchVideoMp4(
  request: {
    htmlPath: string
    resolution?: ResearchVideoResolution
    sceneVideo?: true
  } & VideoEncoderPaths,
  parentSignal: AbortSignal
): Promise<string> {
  parentSignal.throwIfAborted()
  const resolution = researchVideoResolutionSchema.parse(request.resolution ?? '720p')
  const { width, height } = RESEARCH_VIDEO_EXPORT_OPTIONS[resolution]
  assertVideoEncoderReady()
  const timeout = new AbortController()
  const signal = AbortSignal.any([parentSignal, timeout.signal])
  const { encoderPath, probePath } = request
  const startedAt = Date.now()
  let progress: ResearchVideoProgress | undefined
  const report = (step: ResearchVideoStep): void => {
    progress = { ...step, startedAt }
    activeProgress.set(request.htmlPath, progress)
  }
  const outputPath = `${request.htmlPath}.mp4`
  let directory: string | undefined
  let encoderExit: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await withFilmPlayer(
      request.htmlPath,
      signal,
      async (window, metadata, setupSignal, viewport) => {
        report({ phase: 'preparing' })
        timer = setTimeout(
          () => timeout.abort(new Error('Video export timed out')),
          researchVideoExportTimeout(resolution, metadata.duration)
        )
        const renderCall = <T>(call: () => Promise<T>): Promise<T> =>
          waitForFilmStep(setupSignal, call)
        const audio: unknown = await renderCall(() =>
          window.webContents.executeJavaScript("window.VIDEO_ASSETS['mix.wav']")
        )
        const narration = readFilmNarration(audio)
        // The backend can remove its staging directory as soon as native RPC is cancelled.
        // Give the encoder its own audio, output, and any executables staged by that request.
        const staging = dirname(request.htmlPath)
        const owned = (directory = await createOwnedTemporaryDirectory(
          dirname(staging),
          OS_TEMPORARY_PREFIXES.filmEncode
        ))
        const moveTool = async (source: string, name: string): Promise<string> => {
          if (relative(staging, dirname(source)) !== '') return source
          const path = join(owned, name)
          await rename(source, path)
          return path
        }
        const encoder = await moveTool(
          encoderPath,
          process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
        )
        const probe = await moveTool(
          probePath,
          process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
        )
        const audioPath = join(owned, narration.name)
        const videoPath = join(owned, 'video.mp4')
        await writeFile(audioPath, narration.bytes, { flag: 'wx', signal })
        await exportResearchVideoMp4({
          renderer: {
            async capture(seconds, captureSignal) {
              captureSignal.throwIfAborted()
              await window.webContents.executeJavaScript(
                `Promise.resolve(window.__seek(${seconds})).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))`
              )
              captureSignal.throwIfAborted()
              const frame = await window.webContents.capturePage({
                x: 0,
                y: 0,
                ...viewport
              })
              const scaleFactor = Math.max(1, ...frame.getScaleFactors())
              const size = frame.getSize(scaleFactor)
              const pixelSize = {
                width: Math.round(size.width * scaleFactor),
                height: Math.round(size.height * scaleFactor)
              }
              if (pixelSize.width < width || pixelSize.height < height)
                throw new Error('The video frame is smaller than the selected resolution')
              // NativeImage sizes are in DIPs. Rebase a Retina bitmap to 1× before
              // resizing beyond its DIP size, preserving its existing physical pixels.
              const pixels =
                size.width >= width && size.height >= height
                  ? frame
                  : nativeImage.createFromBitmap(frame.toBitmap({ scaleFactor }), pixelSize)
              return pixels.resize({ width, height, quality: 'best' }).toPNG()
            }
          },
          audioPath,
          outputPath: videoPath,
          encoderPath: encoder,
          probePath: probe,
          width,
          height,
          duration: metadata.duration,
          signal,
          onProgress: (completed, total) => report({ phase: 'rendering', completed, total }),
          onPhase: (phase) => report({ phase })
        })
        signal.throwIfAborted()
        await link(videoPath, outputPath)
        return outputPath
      },
      resolution,
      '16x9',
      request.sceneVideo
    )
  } catch (error) {
    if (error instanceof ResearchVideoEncoderCleanupError) {
      encoderExit = error.exited
      log.warn('Film encoder shutdown is unconfirmed', diagnosticErrorFields(error))
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (progress && activeProgress.get(request.htmlPath) === progress)
      activeProgress.delete(request.htmlPath)
    if (directory) {
      const owned = directory
      const remove = (): Promise<void> =>
        rm(owned, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
          log.warn('Failed to remove Film encoder scratch', diagnosticErrorFields(error))
        )
      if (encoderExit) void encoderExit.then(remove)
      else await remove()
    }
  }
}
