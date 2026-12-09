import type { LocalModelSnapshot } from './local-models'
import { z } from 'zod'
import { sanitizeExportFilename } from './conversation-export'
import type { ResearchVideoProgress } from '@aipoch/research-film/contracts'

export const RESEARCH_VIDEO_STATUS_TIMEOUT_MS = 30_000
export const RESEARCH_VIDEO_STATUS_TIMEOUT_MESSAGE = 'Research film status timed out. Try again.'
export const RESEARCH_FILM_BUSY_MESSAGE = 'Another film is being generated. Wait for it to finish.'
export const RESEARCH_FILM_SCENE_REQUIRED = 'This branch needs a film-ready 3D scene.'
export const RESEARCH_FILM_MODEL_TIMEOUT_MINUTES = 10
export const RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE = `Research film model request timed out after ${RESEARCH_FILM_MODEL_TIMEOUT_MINUTES} minutes. Try again.`

export const researchFilmModeSchema = z.enum([
  'research-explanation',
  'operation-replay',
  'scene-video'
])
export type ResearchFilmMode = z.infer<typeof researchFilmModeSchema>

export const researchVideoPresentationRequestSchema = z
  .object({
    projectId: z.string().min(1).max(512),
    sessionId: z.string().min(1).max(512),
    branchId: z.string().min(1).max(512).optional(),
    mode: researchFilmModeSchema.optional()
  })
  .strict()
export type ResearchVideoPresentationRequest = z.infer<
  typeof researchVideoPresentationRequestSchema
>
export const researchVideoStartRequestSchema = researchVideoPresentationRequestSchema.extend({
  resume: z.boolean().optional(),
  installNarration: z.boolean().optional()
})
export type ResearchVideoStartRequest = z.infer<typeof researchVideoStartRequestSchema>
export const researchVideoStatusRequestSchema = researchVideoPresentationRequestSchema.extend({
  checkReadiness: z.boolean().optional()
})
export type ResearchVideoStatusRequest = z.infer<typeof researchVideoStatusRequestSchema>
export type ResearchVideoPresentation = {
  id: string
  title: string
  playerPath: string
  sourcePath: string
  duration: number
  scriptScore?: number
  sessionAppMode?: 'live' | 'drawn'
}
export type ResearchVideoPresentationStatus = {
  canResume?: boolean
  filmStep?: number
  narrationDownload?: LocalModelSnapshot
  generationBlock?: 'unavailable' | 'empty' | 'awaiting-reply' | 'busy'
  blockingSession?: ResearchVideoPresentationRequest
  progress?: ResearchVideoProgress
  result?: ResearchVideoPresentation
  error?: string
  preflightError?: string
}

// Browser clients receive only display metadata when the host filesystem is remote.
export type FilmClientResult = Omit<ResearchVideoPresentation, 'playerPath' | 'sourcePath'> &
  Partial<Pick<ResearchVideoPresentation, 'playerPath' | 'sourcePath'>>
export type FilmClientStatus = Omit<ResearchVideoPresentationStatus, 'result'> & {
  result?: FilmClientResult
}
export const filmPreviewRequestSchema = researchVideoPresentationRequestSchema.extend({
  filmId: z.string().min(1).max(512)
})
export type FilmPreviewRequest = z.infer<typeof filmPreviewRequestSchema>

/** Read-only projection of admitted Film work for sidebar activity, independent of Session status. */
export type ResearchVideoActiveSession = {
  projectId: string
  sessionId: string
}

/** One portable display/export name for both formats; internal job paths remain stable. */
export function researchVideoFilename(title: string, extension: 'html' | 'mp4'): string {
  const stem = sanitizeExportFilename(title.trim() || 'Research explanation', 220)
    .replace(/^[. ]+/u, '')
    .replace(/\s+/gu, '-')
  const safeStem = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(stem) ? `_${stem}` : stem
  return `${safeStem}.${extension}`
}
