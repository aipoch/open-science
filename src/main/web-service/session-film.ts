import { open, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { z } from 'zod'
import {
  RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED,
  FILM_LANGUAGE_ERROR,
  RESEARCH_FILM_CHINESE_CAPTION_REQUIRED,
  assertResearchVideoPlayerSize,
  researchVideoResolutionSchema
} from '@aipoch/research-film/contracts'
import type { createVideoExportTools } from '@aipoch/research-film'
import type { ResearchVideoPresentationOwner } from '../research-video/presentation'
import type { FilmFileAccess } from '../research-video/stored-presentation'
import { compactResearchFilmHtml } from '../research-video/shareable-html'
import { createOwnedTemporaryDirectory, OS_TEMPORARY_PREFIXES } from '../owned-temporary-directory'
import {
  RESEARCH_FILM_BUSY_MESSAGE,
  RESEARCH_FILM_SCENE_REQUIRED,
  researchFilmModeSchema,
  type ResearchVideoPresentationRequest,
  type ResearchVideoPresentationStatus
} from '../../shared/research-video-presentation'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { digestFileWithinBudget } from '../bounded-file-io'
import { waitForFilmStep } from '../research-video/wait'
import { TaskRunnerError } from '../tasks/task-runner-error'

const id = z.string().min(1).max(512)
const scope = z.strictObject({
  projectId: id.optional(),
  branchId: id.optional(),
  mode: researchFilmModeSchema.default('research-explanation')
})
const cancel = scope.extend({ expectedStartedAt: z.number().finite().nonnegative() })
const output = scope.extend({
  filmId: id,
  format: z.enum(['html', 'mp4']),
  resolution: researchVideoResolutionSchema.optional()
})
export type SessionFilmPorts = {
  researchVideoPresentation: Pick<
    ResearchVideoPresentationOwner,
    'start' | 'status' | 'cancelObserved'
  >
  videoExportTools: Pick<ReturnType<typeof createVideoExportTools>, 'available' | 'acquire'>
  filmFileAccess: Pick<FilmFileAccess, 'capture'>
}
export type FilmAction = 'generate' | 'status' | 'cancel' | 'export'

type StatusView = Pick<
  ResearchVideoPresentationStatus,
  'progress' | 'filmStep' | 'generationBlock' | 'canResume' | 'error' | 'preflightError'
> & {
  result?: { filmId: string; title: string; duration: number }
}
type FilmOutput = {
  path: string
  size: number
  sha256: string
  contentType: string
  dispose(): Promise<void>
}
export type FilmResponse = (ResearchVideoPresentationRequest & StatusView) | FilmOutput

function publicFilmError(message: string): string {
  if (
    message === RESEARCH_FILM_SCENE_REQUIRED ||
    message === RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED ||
    message === RESEARCH_FILM_CHINESE_CAPTION_REQUIRED ||
    message === FILM_LANGUAGE_ERROR
  )
    return message
  const words = /^The draft has (\d+) spoken words\./u.exec(message)
  if (words) return `The 3D narration draft exceeded the word limit (${words[1]} words).`
  return 'Film generation failed. Check the Film host logs.'
}

function statusView(value: ResearchVideoPresentationStatus): StatusView {
  const { result, progress, filmStep, generationBlock, canResume } = value
  return {
    progress,
    filmStep,
    generationBlock,
    canResume,
    ...(value.error && { error: publicFilmError(value.error) }),
    ...(value.preflightError && {
      preflightError: [RESEARCH_FILM_SCENE_REQUIRED, RESEARCH_FILM_BUSY_MESSAGE].includes(
        value.preflightError
      )
        ? value.preflightError
        : 'Check the selected model, agent runtime and research narration model in the Film host settings.'
    }),
    ...(result && { result: { filmId: result.id, title: result.title, duration: result.duration } })
  }
}

export async function sessionFilm(
  ports: SessionFilmPorts,
  findSession: (id: string, project?: string) => Promise<PersistedChatSession>,
  sessionId: string,
  action: FilmAction,
  raw: unknown,
  signal: AbortSignal
): Promise<FilmResponse> {
  const parsed = (action === 'cancel' ? cancel : action === 'export' ? output : scope).safeParse(
    raw
  )
  if (!parsed.success)
    throw new TaskRunnerError('invalid_request', 'Invalid Session Film arguments.')
  const args = parsed.data
  const session = await findSession(sessionId, args.projectId)
  const graph = session.conversationGraph
  const branchId =
    args.branchId ?? graph?.frames.find((f) => f.id === graph.rootFrameId)?.activeBranchId
  const target = { projectId: session.projectId, sessionId, branchId, mode: args.mode }
  const owner = ports.researchVideoPresentation
  signal.throwIfAborted()
  if (action === 'generate') {
    try {
      return { ...target, ...statusView(await owner.start(target, 'web')) }
    } catch (error) {
      if (error instanceof Error && error.message === RESEARCH_FILM_BUSY_MESSAGE)
        throw new TaskRunnerError('film_busy', error.message)
      throw error
    }
  }
  if (action === 'cancel') {
    const { expectedStartedAt } = cancel.parse(raw)
    if (!owner.cancelObserved(target, expectedStartedAt))
      throw new TaskRunnerError(
        'film_generation_changed',
        'The Film generation changed. Read its status again.'
      )
  }
  if (action !== 'export') return { ...target, ...statusView(await owner.status(target)) }
  const { filmId, format, resolution } = output.parse(raw)
  if (format === 'html' && resolution)
    throw new TaskRunnerError('invalid_request', 'Resolution applies to MP4 only.')
  const html = await ports.filmFileAccess.capture(async () => {
    const { result, generationBlock } = await owner.status(target)
    if (generationBlock === 'unavailable' || result?.id !== filmId)
      throw new TaskRunnerError('film_not_found', 'Film is no longer available.')
    const file = await open(
      result.playerPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    )
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Error('Invalid Film file.')
      assertResearchVideoPlayerSize(info.size)
      return await file.readFile({ signal })
    } finally {
      await file.close()
    }
  })
  const dir = await createOwnedTemporaryDirectory(
    tmpdir(),
    OS_TEMPORARY_PREFIXES.researchVideoExport
  )
  const dispose = (): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 3 })
  try {
    let path = join(dir, 'player.html')
    await writeFile(path, format === 'html' ? await compactResearchFilmHtml(html, signal) : html, {
      flag: 'wx',
      signal
    })
    if (format === 'mp4') {
      if (!(await ports.videoExportTools.available(signal)))
        throw new TaskRunnerError(
          'film_export_setup_required',
          'Install FFmpeg and ffprobe on the Film host before exporting.'
        )
      const tools = await ports.videoExportTools.acquire(dir, signal)
      try {
        const browser = await import('@aipoch/research-film/chromium')
        try {
          await waitForFilmStep(signal, browser.prepareFilmBrowser)
        } catch {
          signal.throwIfAborted()
          throw new TaskRunnerError(
            'film_export_setup_required',
            'Check the Chromium installation on the Film host.'
          )
        }
        path = await browser.renderFilmInChromium(
          {
            htmlPath: path,
            resolution: resolution ?? '720p',
            encoderPath: tools.encoderPath,
            probePath: tools.probePath,
            ...(args.mode === 'scene-video' && { sceneVideo: true as const })
          },
          signal,
          () => {}
        )
      } finally {
        await tools.release()
      }
    }
    const digest = await digestFileWithinBudget(path, (await stat(path)).size, signal)
    return {
      path,
      sha256: digest.checksum,
      size: digest.sizeBytes,
      contentType: format === 'html' ? 'text/html' : 'video/mp4',
      dispose
    }
  } catch (error) {
    await dispose()
    if (error instanceof Error && error.message === 'A Film export is already running.')
      throw new TaskRunnerError('film_busy', error.message)
    throw error
  }
}
