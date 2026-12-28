import { filmLog, filmFailureFields } from './diagnostics'
import type { FilmHtmlCheckRequest } from '../desktop-native-contract'

export const FILM_REVIEW_PHASES = [
  'render-queue',
  'read-html',
  'prepare-session',
  'load-url',
  'player-ready',
  'visual-check',
  'capture-frames'
] as const

type FilmReviewPhase = (typeof FILM_REVIEW_PHASES)[number]

export type FilmReviewStep = <T>(phase: FilmReviewPhase, work: () => Promise<T>) => Promise<T>

export function createFilmReviewTiming(
  requestId: string,
  aspect: '16x9' | '9x16',
  { attemptContext, sceneVideo }: Pick<FilmHtmlCheckRequest, 'attemptContext' | 'sceneVideo'>
): {
  step: FilmReviewStep
  recordRetry: (code: 'ERR_FAILED' | 'ERR_ABORTED') => void
  rendererGone: (details: Electron.RenderProcessGoneDetails) => void
  report: (
    result:
      | { outcome: 'completed'; visualIssueCount: number }
      | { outcome: 'failed' | 'timeout' | 'cancelled'; error: unknown }
  ) => void
} {
  const started = performance.now()
  const stagesMs: Partial<Record<FilmReviewPhase, number>> = {}
  let phase: FilmReviewPhase = 'render-queue'
  let retryCount = 0
  const context = {
    ...attemptContext,
    requestId,
    aspect,
    mode: sceneVideo ? 'scene-video' : 'research-explanation'
  }
  let rendererExit: Pick<Electron.RenderProcessGoneDetails, 'reason' | 'exitCode'> | undefined
  return {
    async step(nextPhase, work) {
      phase = nextPhase
      const began = performance.now()
      try {
        return await work()
      } finally {
        stagesMs[nextPhase] = (stagesMs[nextPhase] ?? 0) + Math.round(performance.now() - began)
      }
    },
    recordRetry(code) {
      retryCount++
      filmLog.info('film review load retry', { ...context, phase, code, retryCount })
    },
    rendererGone({ reason, exitCode }) {
      rendererExit = { reason, exitCode }
    },
    report(result) {
      const { outcome } = result
      const fields = {
        ...context,
        phase,
        outcome,
        ...(result.outcome === 'completed'
          ? { visualIssueCount: result.visualIssueCount }
          : result.outcome === 'cancelled'
            ? {}
            : filmFailureFields(result.error)),
        ...(outcome === 'timeout' && { failureCode: 'render-timeout' }),
        retryCount,
        durationMs: Math.round(performance.now() - started),
        stagesMs,
        ...rendererExit
      }
      if (outcome === 'failed' || outcome === 'timeout') filmLog.warn('film review timing', fields)
      else filmLog.info('film review timing', fields)
    }
  }
}
