import { localNarrationIdentity } from '@aipoch/speech/kokoro'
import { compatibleEnglishNarration } from '../../shared/local-models'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { writeDurableJsonFile } from '@aipoch/durable-files'
import {
  type NarrationSelection,
  SPEECH_UNAVAILABLE,
  SPEECH_CHANGED,
  SPEECH_FORMAT,
  SPEECH_FAILURE,
  RESEARCH_VIDEO_STATUS_TIMEOUT_MS,
  RESEARCH_VIDEO_STATUS_TIMEOUT_MESSAGE,
  RESEARCH_FILM_BUSY_MESSAGE,
  RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE,
  RESEARCH_FILM_SCENE_REQUIRED,
  researchVideoPresentationRequestSchema,
  researchVideoStatusRequestSchema,
  researchVideoStartRequestSchema,
  type ResearchVideoActiveSession,
  type ResearchVideoStartRequest,
  type ResearchVideoStatusRequest,
  type ResearchVideoPresentation,
  type ResearchVideoPresentationRequest,
  type ResearchVideoPresentationStatus
} from '../../shared/research-video-presentation'
import type { ResearchVideoStep } from '@aipoch/research-film/contracts'
import type { LocalPreviewFile } from '../managed-preview-resources'
import type { PersistedChatSession } from '../../shared/session-persistence'
import type { LocalModelOwner, createLocalModelOwner } from '../local-models/owner'
import { researchVideoSessionSource, researchVideoGenerationBlock } from './session-source'
import {
  remoteSpeechIdentity,
  filmLanguageSchema,
  generateResearchFilm,
  ResearchFilmAnimationSyntaxError,
  ResearchFilmOutputLimitError,
  ResearchFilmScreenplayAssetError,
  needsChineseFilmCaptions,
  REPLAY_RUNTIME_VERSION,
  ResearchVideoWorkerError,
  ResearchVideoSpeechCleanupError,
  ResearchVideoBuildCleanupError,
  type ResearchFilmAuthor,
  type ResearchVideoSessionSource,
  type ResearchVideoGenerate
} from '@aipoch/research-film'
import { SCENE_VIDEO_ALIGNMENT_ENGINE } from '@aipoch/research-film'
import { kokoroWeightsFile, localKokoroVoice, type KokoroVoice } from '@aipoch/speech/contracts'
import {
  filmLog as log,
  filmFailureFields,
  FilmDiagnosticError,
  type FilmFailureCode
} from './diagnostics'
import {
  filmConversationDigest,
  filmOutputFingerprint,
  FILM_OUTPUT_VERSION,
  readPendingFilm,
  savePendingFilm,
  savePendingFilmOwner,
  PENDING_FILM_OWNER,
  digestFilmInput,
  filmAuthoringCheckpoint,
  REPAIR_CANDIDATE_DIRECTORY,
  saveFilmRepairCandidate,
  readFilmRepairCandidate,
  removePendingPointer,
  type PendingFilm
} from './checkpoint'
import { stageResearchVideoSessionImages } from './session-images'
import { stageFilmSessionApp } from './session-app'
import { stageSceneVideoSource } from './scene-source'
import { operationReplaySource, sceneResearchEvidence } from './replay-source'
import { waitForFilmStep } from './wait'
import { ResearchFilmProviderError } from './provider-failure'
import type { ResearchFilmLifecycle } from './lifecycle'

import {
  researchFilmScopeKey as scopeKey,
  readStoredResearchFilm,
  pruneStoredResearchFilms,
  readResearchFilmReceipt,
  CorruptResearchFilmReceiptError,
  hasResearchFilmOutputs,
  deleteStoredResearchFilms
} from './stored-presentation'
import type { ManagedFileVersionReadPort } from '../managed-file-versions/read-port'

const filmAttempt = new AsyncLocalStorage<{
  operationId: string
  attempt: number
  invocationId: string
  onModelWait: (requestId: string, wait: ResearchVideoStep['modelWait']) => void
}>()
export const currentFilmAttempt = ():
  | Pick<
      NonNullable<ReturnType<typeof filmAttempt.getStore>>,
      'operationId' | 'attempt' | 'invocationId'
    >
  | undefined => {
  const context = filmAttempt.getStore()
  if (!context) return undefined
  const { operationId, attempt, invocationId } = context
  return { operationId, attempt, invocationId }
}
export function reportFilmModelWait(requestId: string, wait: ResearchVideoStep['modelWait']): void {
  filmAttempt.getStore()?.onModelWait(requestId, wait)
}

const filmPathInfo = (path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
const FILM_READINESS_TIMEOUT_MS = 30_000
const FILM_DISK_TIMEOUT_MS = 2 * 60_000
const FILM_DISK_CANCEL_GRACE_MS = 5_000
class FilmReadinessTimeoutError extends FilmDiagnosticError {
  constructor() {
    super('readiness-timeout', 'Research film readiness check timed out. Try again.')
  }
}

type FilmPreflightTrace = {
  requestId: string
  started: number
  phase: 'session' | 'scene-source' | 'images' | 'readiness' | 'narration-acquire' | 'saved-film'
  activeBranchId?: string
}

function logPreflightFailure(
  request: ResearchVideoPresentationRequest,
  trace: FilmPreflightTrace,
  error: unknown
): void {
  log.warn('film preflight failed', {
    requestId: trace.requestId,
    sessionId: request.sessionId,
    activeBranchId: trace.activeBranchId,
    mode: request.mode ?? 'research-explanation',
    phase: trace.phase,
    outcome: 'failed',
    durationMs: Math.round(performance.now() - trace.started),
    ...filmFailureFields(error)
  })
}

async function checkFilmReadiness<T>(
  work: (signal: AbortSignal) => Promise<T>,
  caller?: AbortSignal
): Promise<T> {
  const deadline = AbortSignal.timeout(FILM_READINESS_TIMEOUT_MS)
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline
  try {
    return await waitForFilmStep(signal, () => work(signal))
  } catch (error) {
    if (deadline.aborted && signal.reason === deadline.reason) throw new FilmReadinessTimeoutError()
    throw error
  }
}

export type ResearchVideoPresentationOwner = {
  isSceneVideoFile(file: LocalPreviewFile): Promise<boolean>
  activeSessions(): readonly ResearchVideoActiveSession[]
  status(
    request: ResearchVideoStatusRequest,
    hostSelection?: boolean
  ): Promise<ResearchVideoPresentationStatus>
  start(
    request: ResearchVideoStartRequest,
    surface?: 'electron' | 'web',
    hostSelection?: boolean
  ): Promise<ResearchVideoPresentationStatus>
  remove(request: ResearchVideoPresentationRequest): Promise<ResearchVideoPresentationStatus>
  cancelObserved(request: ResearchVideoPresentationRequest, expectedStartedAt: number): boolean
  cancel(request: ResearchVideoPresentationRequest): void
  close(): Promise<void>
}

/** User-initiated derived presentations live separately from immutable imported conversation history. */
export function createResearchVideoPresentationOwner(options: {
  dataRoot(): string
  currentLocale?: () => string
  withUnusedFilmFiles?: (paths: string[], remove: () => Promise<void>) => Promise<boolean>
  mutate?: <T>(request: ResearchVideoPresentationRequest, work: () => Promise<T>) => Promise<T>
  checkReadiness?: (signal?: AbortSignal) => Promise<void>
  onActivityChanged?: (sessions: readonly ResearchVideoActiveSession[]) => void
  onOutcome?: (outcome: {
    originId: string
    projectId: string
    sessionId: string
    outcome: 'completed' | 'failed'
  }) => void
  speechModels?: Pick<
    import('../settings/speech-model-owner').SpeechModelOwner,
    'resolve' | 'selection'
  >
  chineseModels?: Pick<
    ReturnType<typeof createLocalModelOwner>,
    'acquireUse' | 'getSnapshot' | 'installForUse'
  >
  models: Pick<
    ReturnType<typeof createLocalModelOwner>,
    'acquireUse' | 'getSnapshot' | 'installForUse'
  >
  loadSession(projectId: string, sessionId: string): Promise<PersistedChatSession | undefined>
  loadSceneFiles?: Parameters<typeof stageSceneVideoSource>[5]
  writeScreenplay: ResearchFilmAuthor['writeScreenplay']
  reviewScript?: ResearchFilmAuthor['reviewScript']
  confirmSessionApp?: Parameters<typeof stageFilmSessionApp>[6]
  writeAnimation?: ResearchFilmAuthor['writeAnimation']
  writeSceneWorld?: ResearchFilmAuthor['writeSceneWorld']
  writeSceneTour?: ResearchFilmAuthor['writeSceneTour']
  writeReplay?: ResearchFilmAuthor['writeReplay']
  loadReplayRecords?: (
    session: PersistedChatSession
  ) => Promise<import('@aipoch/research-film').ReplayRecords>
  uploadVersions?: Pick<ManagedFileVersionReadPort, 'openVersion'>
  generate: ResearchVideoGenerate
  inspectScene?: (
    directory: string,
    scene: NonNullable<ResearchVideoSessionSource['scene']>,
    signal: AbortSignal,
    surface: 'electron' | 'web'
  ) => Promise<
    Pick<
      NonNullable<ResearchVideoSessionSource['scene']>,
      'study' | 'sceneColor' | 'title' | 'exhibits' | 'interaction'
    >
  >
  verifyScenePlayer?: (htmlPath: string, signal: AbortSignal) => Promise<void>
  reviewPlayer?: Parameters<typeof generateResearchFilm>[0]['reviewPlayer']
  webPlayer?: {
    verifyScene?: (htmlPath: string, signal: AbortSignal) => Promise<void>
    prepare(): Promise<void>
    review: NonNullable<Parameters<typeof generateResearchFilm>[0]['reviewPlayer']>
  }
  checkGenerationAdmission?: () => void
  engineDirectory: string
  loadImportedFilm?: (
    request: ResearchVideoPresentationRequest,
    options?: { includeUnavailable?: boolean; filmId?: string }
  ) => Promise<ResearchVideoPresentationStatus['result']>
  lifecycle?: ResearchFilmLifecycle
}): ResearchVideoPresentationOwner {
  const modelsFor = (chinese?: boolean): typeof options.models => {
    if (!chinese) return options.models
    if (!options.chineseModels) throw new Error(SPEECH_UNAVAILABLE)
    return options.chineseModels
  }
  let installingKey: string | undefined
  let narrationInstall: Promise<unknown> | undefined
  let removing = false
  let closed = false
  let operationRevision = 0
  // A parked attempt releases the generation slot, but still owns resources until it settles.
  const attempts = new Set<Promise<void>>()
  const draining = new Map<
    string,
    { error: Error; status: ResearchVideoPresentationStatus; kind: 'disk' | 'build' }
  >()
  const sessionKey = (request: ResearchVideoPresentationRequest): string =>
    scopeKey({ ...request, branchId: undefined, mode: undefined })
  let active:
    | {
        key: string
        inputKey: string
        request: ResearchVideoPresentationRequest
        controller: AbortController
        narration?: NarrationSelection
        languagePlan?: ResearchVideoSessionSource['languagePlan']
        prepared: Promise<void>
        activity?: ResearchVideoActiveSession
        blockedStatus?: ResearchVideoPresentationStatus
      }
    | undefined
  const activeSessions = (): readonly ResearchVideoActiveSession[] =>
    active?.activity ? [{ ...active.activity }] : []
  const setActivity = (
    controller: AbortController,
    activity?: ResearchVideoActiveSession
  ): void => {
    if (active?.controller !== controller || active.activity === activity) return
    active.activity = activity
    try {
      options.onActivityChanged?.(activeSessions())
    } catch {
      // Sidebar projection updates cannot affect Film admission or persistence.
    }
  }
  const states = new Map<string, ResearchVideoPresentationStatus>()
  const readinessReads = new Map<string, Promise<ResearchVideoPresentationStatus>>()
  const statusReads = new Map<string, Promise<ResearchVideoPresentationStatus>>()
  const knownFilms = new Map<string, ResearchVideoPresentation>()
  const readLocalFilm = async (
    request: ResearchVideoPresentationRequest,
    signal: AbortSignal,
    legacyBranchId?: string
  ): Promise<ResearchVideoPresentation | undefined> => {
    signal.throwIfAborted()
    const key = scopeKey(request)
    const result = await readStoredResearchFilm(
      options.dataRoot(),
      request,
      knownFilms.get(key),
      legacyBranchId
    )
    signal.throwIfAborted()
    knownFilms.delete(key)
    if (result) {
      if (knownFilms.size >= 32) knownFilms.delete(knownFilms.keys().next().value!)
      knownFilms.set(key, result)
    }
    return result
  }
  const directory = async (key: string, create = false): Promise<string | undefined> => {
    let current = options.dataRoot()
    for (const part of ['research-video-presentations', key]) {
      current = join(current, part)
      if (create)
        await mkdir(current).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!info) return undefined
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('Unsafe research presentation directory.')
    }
    return current
  }
  const readStatus = async (
    request: ResearchVideoPresentationRequest,
    signal: AbortSignal,
    hostSelection: boolean,
    preflight?: FilmPreflightTrace
  ): Promise<ResearchVideoPresentationStatus> => {
    const revision = operationRevision
    const session = await options.loadSession(request.projectId, request.sessionId)
    signal.throwIfAborted()
    const block = researchVideoGenerationBlock(session, request)
    if (block === 'unavailable') return { generationBlock: block }
    const graph = session?.conversationGraph
    const selectedBranch = graph?.frames.find(
      (frame) => frame.id === graph.rootFrameId
    )?.activeBranchId
    const scope = { ...request, branchId: request.branchId ?? selectedBranch }
    const key = scopeKey(scope)
    if (preflight) preflight.activeBranchId = scope.branchId
    const activeMatches =
      active?.key === key ||
      (scope.branchId === selectedBranch &&
        active?.key === scopeKey({ ...scope, branchId: undefined }))
    if (activeMatches && active?.blockedStatus) return active.blockedStatus
    const state = structuredClone(states.get(activeMatches ? active!.key : key) ?? {})
    if (hostSelection && options.speechModels) {
      state.narration =
        (activeMatches && active?.narration) ||
        (await options.speechModels
          .selection('film')
          .catch(() => ({ kind: 'unavailable' as const })))
      if (!block && state.narration.kind !== 'unavailable')
        state.languagePlan = (activeMatches && active?.languagePlan) || {
          spoken: state.narration.language ?? 'en'
        }
    }

    if (active && !activeMatches) {
      state.preflightError = RESEARCH_FILM_BUSY_MESSAGE
      if (!active.blockedStatus) state.blockingSession = { ...active.request }
    }
    if (activeMatches && installingKey === active?.key)
      state.narrationDownload = await modelsFor(
        active?.narration?.kind === 'local' && active.narration.language === 'zh'
      ).getSnapshot()
    signal.throwIfAborted()
    if (block) state.generationBlock = block
    if (preflight && !block && !active && !closed && !removing) {
      signal.throwIfAborted()
      const onTimeout = (): void => {
        if (revision === operationRevision) {
          states.set(key, {
            ...states.get(key),
            preflightError: new FilmReadinessTimeoutError().message
          })
        }
      }
      signal.addEventListener('abort', onTimeout, { once: true })
      delete state.preflightError
      try {
        const source = researchVideoSessionSource(session!, request)
        if (request.mode === 'scene-video') {
          preflight.phase = 'scene-source'
          const staged = await stageSceneVideoSource(
            source,
            session!,
            options.dataRoot(),
            undefined,
            signal,
            options.loadSceneFiles
          )
          if (!staged.scene)
            throw new FilmDiagnosticError('scene-required', RESEARCH_FILM_SCENE_REQUIRED)
        }
        preflight.phase = 'images'
        await stageResearchVideoSessionImages(
          source,
          session!,
          options.dataRoot(),
          undefined,
          signal,
          undefined,
          options.uploadVersions
        )
        signal.throwIfAborted()
        preflight.phase = 'readiness'
        await options.checkReadiness?.(signal)
        signal.throwIfAborted()
        preflight.phase = 'narration-acquire'
        const snapshot =
          state.narration && state.narration.kind !== 'local'
            ? undefined
            : await modelsFor(state.narration?.language === 'zh').getSnapshot()
        signal.throwIfAborted()
        if (
          snapshot?.availability === 'ready' &&
          (!snapshot.updateAvailable ||
            ((state.languagePlan?.spoken ?? 'en') === 'en' &&
              compatibleEnglishNarration(snapshot.installedRevision, snapshot.recommendedRevision)))
        ) {
          const lease = await modelsFor(
            state.narration?.kind === 'local' && state.narration.language === 'zh'
          ).acquireUse()
          lease.release()
        }
      } catch (error) {
        signal.throwIfAborted()
        state.preflightError = error instanceof Error ? error.message : String(error)
        if (state.preflightError !== states.get(key)?.preflightError)
          logPreflightFailure(request, preflight, error)
      } finally {
        signal.removeEventListener('abort', onTimeout)
      }
      signal.throwIfAborted()
      // A newer mutation owns the status. Do not restart readiness work after disposal.
      if (revision !== operationRevision) return readStatus(request, signal, hostSelection)
      states.set(key, { ...states.get(key), preflightError: state.preflightError })
    }
    if (preflight) preflight.phase = 'saved-film'
    const local = (
      target: ResearchVideoPresentationRequest
    ): Promise<ResearchVideoPresentation | undefined> =>
      readLocalFilm(target, signal, target.branchId ? undefined : selectedBranch).catch(
        (error: unknown) => {
          if (!(error instanceof CorruptResearchFilmReceiptError)) throw error
          state.error ??= error.message
          return undefined
        }
      )
    const result =
      (await local(scope)) ??
      (request.mode !== 'operation-replay' && selectedBranch && scope.branchId === selectedBranch
        ? await local({ ...scope, branchId: undefined })
        : undefined) ??
      (session?.packageOrigin || session?.forkOrigin
        ? await options.loadImportedFilm?.(request)
        : undefined)
    signal.throwIfAborted()
    if (!active && session && !block) {
      const base = await directory(scopeKey(scope))
      signal.throwIfAborted()
      const saved = base && (await readPendingFilm(base))
      if (
        saved &&
        (saved.mode ?? 'research-explanation') === (request.mode ?? 'research-explanation') &&
        saved.id !== result?.id
      ) {
        const currentConversation = filmConversationDigest(
          request.mode === 'operation-replay'
            ? operationReplaySource(session, scope, await options.loadReplayRecords?.(session))
            : researchVideoSessionSource(session, scope)
        )
        if (saved.conversation !== currentConversation)
          return {
            sourceChanged: true,
            languagePlan: state.languagePlan,
            ...(state.narration && { narration: state.narration }),
            result,
            ...(state.preflightError && { preflightError: state.preflightError })
          }
        const original = saved.version === 2 ? saved.narrationIdentity : undefined
        const selected =
          state.narration?.kind === 'unavailable' ? undefined : state.narration?.identity
        if (original !== selected || state.narration?.kind === 'unavailable') {
          if (!saved.built) return { ...state, result, narrationChanged: true, canResume: false }
          state.publishOriginal = true
        }
        if (hostSelection && saved.version === 2 && saved.languagePlan)
          state.resumeLanguagePlan = saved.built?.languagePlan ?? saved.languagePlan
        state.canResume = true
        state.filmStep = saved.step
        state.progress ??= {
          phase: saved.version === 2 ? (saved.terminalPhase ?? 'failed') : 'failed',
          startedAt: saved.startedAt,
          endedAt: saved.updatedAt
        }
        if (saved.version === 2 && !state.error) {
          if (saved.providerFailure) {
            state.providerFailure = saved.providerFailure
            state.error = 'The provider reported a failed inference.'
          } else if (saved.animationFailure) {
            state.animationFailure = saved.animationFailure
            state.error = saved.animationFailure.syntaxMessage
          } else if (saved.outputLimit) {
            state.error = RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE
          }
        }
        if (saved.step === 3 && saved.total)
          Object.assign(state.progress, { completed: saved.completed, total: saved.total })
      }
    }
    signal.throwIfAborted()
    return result ? { ...state, result } : state
  }

  const status = async (
    rawRequest: ResearchVideoStatusRequest,
    hostSelection = false
  ): Promise<ResearchVideoPresentationStatus> => {
    const { checkReadiness, ...request } = researchVideoStatusRequestSchema.parse(rawRequest)
    const key = scopeKey(request)
    const current = active?.key === key ? active : undefined
    if (current?.blockedStatus) return current.blockedStatus
    const held = draining.get(sessionKey(request))
    if (held && held.status === states.get(key))
      return { ...held.status, result: held.status.result ?? knownFilms.get(key) }
    const readKey = `${hostSelection}:${key}`
    const pending = statusReads.get(readKey)
    if (!checkReadiness) {
      if (pending) return pending
      const deadline = new AbortController()
      const timer = setTimeout(
        () => deadline.abort(new Error(RESEARCH_VIDEO_STATUS_TIMEOUT_MESSAGE)),
        RESEARCH_VIDEO_STATUS_TIMEOUT_MS
      )
      const read = readStatus(request, deadline.signal, hostSelection).finally(() => {
        clearTimeout(timer)
        statusReads.delete(readKey)
      })
      const bounded = waitForFilmStep(deadline.signal, () => read)
      statusReads.set(readKey, bounded)
      return bounded
    }
    const readiness = readinessReads.get(readKey)
    if (readiness) return readiness
    // A readiness retry must not bypass a stalled read of the same scope.
    if (pending) {
      await pending
      return status(rawRequest, hostSelection)
    }
    let started = false
    const preflight: FilmPreflightTrace = {
      requestId: randomUUID(),
      started: performance.now(),
      phase: 'session',
      activeBranchId: request.branchId
    }
    const bounded = checkFilmReadiness((signal) => {
      started = true
      return readStatus(request, signal, hostSelection, preflight).finally(() =>
        readinessReads.delete(readKey)
      )
    }).catch((error: unknown) => {
      if (!started) readinessReads.delete(readKey)
      logPreflightFailure(request, preflight, error)
      if (!(error instanceof FilmReadinessTimeoutError)) throw error
      return { preflightError: error.message }
    })
    readinessReads.set(readKey, bounded)
    return bounded
  }

  const run = async (
    request: ResearchVideoPresentationRequest,
    key: string,
    callerSignal: AbortSignal,
    installNarration: boolean,
    resume: boolean,
    prepared: () => void,
    reportActivity: (working: boolean) => void,
    surface: 'electron' | 'web',
    speechRequest: { hostSelection: boolean; expected?: string; local?: string },
    park: (error: Error, status: ResearchVideoPresentationStatus, kind: 'disk' | 'build') => void
  ): Promise<void> => {
    const reviewPlayer = surface === 'web' ? options.webPlayer?.review : options.reviewPlayer
    const verifyScenePlayer =
      surface === 'web' ? options.webPlayer?.verifyScene : options.verifyScenePlayer
    const diskController = new AbortController()
    const signal = AbortSignal.any([callerSignal, diskController.signal])
    const invocationId = randomUUID()
    const locale =
      filmLanguageSchema.safeParse(options.currentLocale?.().split('-')[0]).data ?? 'en'
    const reportOutcome = (outcome: 'completed' | 'failed', originId: string): void => {
      options.onOutcome?.({
        originId,
        projectId: request.projectId,
        sessionId: request.sessionId,
        outcome
      })
    }
    const startedAt = Date.now()
    const started = performance.now()
    const stageMs: Record<string, number> = {}
    let stage = 'preparing',
      stageStarted = started
    let saved: PendingFilm | undefined
    let activeBranchId = request.branchId
    const context = (): Record<string, string | number | undefined> => ({
      invocationId,
      operationId: saved?.id,
      attempt: saved?.attempt,
      sessionId: request.sessionId,
      activeBranchId,
      surface,
      mode: request.mode ?? 'research-explanation'
    })
    let base: string | undefined
    let writes = Promise.resolve()
    let filmStep = 1
    let replayStep = 0
    let diskFailure: Error | undefined
    const markDiskStalled = (): void => {
      if (diskFailure) return
      diskFailure = new FilmDiagnosticError(
        'disk-timeout',
        'Film is still waiting for the disk. Try again after the disk responds.'
      )
      const status: ResearchVideoPresentationStatus = completedResult
        ? { result: completedResult }
        : {
            filmStep,
            progress: { phase: 'failed', startedAt, endedAt: Date.now() },
            error: diskFailure.message
          }
      park(diskFailure, status, 'disk')
      log.warn('film disk operation stalled', {
        ...context(),
        phase: stage,
        filmStep,
        ...filmFailureFields(diskFailure)
      })
      diskController.abort(diskFailure)
    }
    const diskStep = async <T>(work: () => Promise<T>, finishing = false): Promise<T> => {
      if (!finishing) signal.throwIfAborted()
      const timer = setTimeout(markDiskStalled, FILM_DISK_TIMEOUT_MS)
      let cancelTimer: ReturnType<typeof setTimeout> | undefined
      const onCancel = (): void => {
        cancelTimer = setTimeout(markDiskStalled, FILM_DISK_CANCEL_GRACE_MS)
      }
      signal.addEventListener('abort', onCancel, { once: true })
      if (signal.aborted) onCancel()
      try {
        // A timeout ends visible progress, but the attempt keeps its file ownership.
        const value = await work()
        if (!finishing) signal.throwIfAborted()
        return value
      } finally {
        clearTimeout(timer)
        clearTimeout(cancelTimer)
        signal.removeEventListener('abort', onCancel)
      }
    }
    const record = (step: number, completed?: number, total?: number): void => {
      if (signal.aborted) return
      filmStep = step
      if (
        step < replayStep ||
        (step === 3 && replayStep === 3 && (completed ?? 0) < (saved?.completed ?? 0))
      )
        return
      if (
        !saved ||
        !base ||
        (saved.step === step && saved.completed === completed && saved.total === total)
      )
        return
      Object.assign(saved, { step, completed, total, updatedAt: Date.now() })
      const snapshot = { ...saved },
        destination = base
      writes = writes.then(() =>
        signal.aborted ? undefined : diskStep(() => savePendingFilm(destination, snapshot))
      )
      void writes.catch(() => {})
    }
    const measure = (next: string): void => {
      if (next === stage) return
      const now = performance.now()
      stageMs[stage] = (stageMs[stage] ?? 0) + now - stageStarted
      stage = next
      stageStarted = now
      if (
        [
          'narration-install',
          'writing',
          'animations',
          'voice',
          'verifying',
          'repairing',
          'publishing'
        ].includes(next)
      )
        log.info('film stage started', { ...context(), phase: next })
    }
    let repairRound: number | undefined
    const report = (step: ResearchVideoStep): void => {
      if (signal.aborted) return
      measure(step.phase)
      if (
        step.phase === 'repairing' &&
        step.repairRound !== undefined &&
        step.repairRound !== repairRound
      ) {
        repairRound = step.repairRound
        log.info('film visual repair round', {
          ...context(),
          phase: step.phase,
          repairRound,
          maxRepairRounds: step.maxRepairRounds
        })
      }
      record(
        step.phase === 'preparing'
          ? 1
          : step.phase === 'writing'
            ? 2
            : ['build', 'verifying', 'repairing', 'publishing'].includes(step.phase)
              ? 5
              : 4
      )
      states.set(key, {
        filmStep,
        progress: { ...step, startedAt, modelWait: states.get(key)?.progress?.modelWait }
      })
    }
    let external: import('@aipoch/research-film').RemoteSpeechConfig | undefined
    let localVoice: KokoroVoice | undefined
    let narrationLanguage: import('@aipoch/research-film').FilmLanguage = 'en'
    let narrationIdentity: string | undefined
    let admitted = false
    let lease: Awaited<ReturnType<LocalModelOwner['acquireUse']>> | undefined
    let job: string | undefined
    let checkpointStarted = false
    let completedResult: ResearchVideoPresentation | undefined
    let cancelled = false
    let terminalFailure: Record<string, unknown> | undefined
    log.info('film invocation started', {
      ...context(),
      phase: stage,
      resumeRequested: resume,
      installNarration
    })
    try {
      const session = await checkFilmReadiness(
        () => options.loadSession(request.projectId, request.sessionId),
        signal
      )
      signal.throwIfAborted()
      if (!session)
        throw new FilmDiagnosticError('session-unavailable', 'Research session is unavailable.')
      const block = researchVideoGenerationBlock(session, request)
      if (block)
        throw new Error(
          block === 'busy'
            ? 'Wait for the current response to finish before generating.'
            : block === 'awaiting-reply'
              ? 'Wait for a completed response before generating.'
              : block === 'empty'
                ? 'Add conversation content before generating.'
                : 'Research session is unavailable.'
        )
      let source =
        request.mode === 'operation-replay'
          ? operationReplaySource(
              session,
              request,
              await checkFilmReadiness(
                () =>
                  options.loadReplayRecords?.(session) ??
                  Promise.resolve({ reviews: [], jobs: [] }),
                signal
              )
            )
          : researchVideoSessionSource(session, request)
      activeBranchId = source.provenance.branchId
      const scope = { ...request, branchId: activeBranchId }
      const resolvedKey = scopeKey(scope)
      if (active?.key === key && resolvedKey !== key) {
        const initial = states.get(key)
        states.delete(key)
        if (initial) states.set(resolvedKey, initial)
        active.key = resolvedKey
        active.request = scope
        key = resolvedKey
      }
      const conversation = filmConversationDigest(source)
      if (request.mode === 'scene-video' && options.loadReplayRecords) {
        const records = await checkFilmReadiness(() => options.loadReplayRecords!(session), signal)
        source.researchEvidence = sceneResearchEvidence(session, request, records)
      }
      activeBranchId = source.provenance.branchId
      const checksums: string[] = []
      measure('images')
      await checkFilmReadiness(async (preparation) => {
        await stageResearchVideoSessionImages(
          source,
          session,
          options.dataRoot(),
          undefined,
          preparation,
          checksums,
          options.uploadVersions
        )
        preparation.throwIfAborted()
        if (request.mode === 'scene-video') {
          source = await stageSceneVideoSource(
            source,
            session,
            options.dataRoot(),
            undefined,
            preparation,
            options.loadSceneFiles
          )
          if (!source.scene)
            throw new FilmDiagnosticError('scene-required', RESEARCH_FILM_SCENE_REQUIRED)
        }
        measure('readiness')
        if (!resume || installNarration) await options.checkReadiness?.(preparation)
      }, signal)
      signal.throwIfAborted()
      const speechModels = speechRequest.hostSelection ? options.speechModels : undefined
      if (installNarration) {
        const selected: NarrationSelection = speechModels
          ? await checkFilmReadiness(() => speechModels.selection('film'), signal)
          : { kind: 'local' }
        if (
          speechRequest.expected ||
          selected.kind !== 'local' ||
          selected.identity !== speechRequest.local
        )
          throw new Error(SPEECH_CHANGED)
        if (active?.key === key) active.narration = selected
        installingKey = key
        states.delete(key)
        reportActivity(true)
        prepared()
        measure('narration-install')
        // The model owner retains its writer while an aborted download drains. Film owns no
        // checkpoint or model lease here, so cancellation can release Film admission immediately.
        const snapshot = await waitForFilmStep(signal, () => {
          const install = modelsFor(selected.language === 'zh')
            .installForUse(signal)
            .finally(() => {
              narrationInstall = undefined
            })
          narrationInstall = install
          return install
        })
        signal.throwIfAborted()
        if (snapshot.availability !== 'ready' || snapshot.updateAvailable) {
          terminalFailure = { failureCode: 'narration-install-incomplete' }
          states.set(key, { error: 'Narration installation did not finish. Retry to continue.' })
          reportOutcome('failed', invocationId)
          return
        }
        const scope = { ...request, branchId: source.provenance.branchId }
        await checkFilmReadiness(async (preparation) => {
          const latest = await options.loadSession(scope.projectId, scope.sessionId)
          preparation.throwIfAborted()
          if (researchVideoGenerationBlock(latest, scope))
            throw new FilmDiagnosticError('session-unavailable', 'Research session is unavailable.')
          await options.checkReadiness?.(preparation)
        }, signal)
        signal.throwIfAborted()
      }
      const existingBase = await diskStep(() => directory(scopeKey(scope)))
      const previous = existingBase
        ? await diskStep(() => readPendingFilm(existingBase))
        : undefined
      // Only old checkpoints used a Chinese-prose flag in their source fingerprint.
      const legacyFingerprint =
        resume && previous && !(previous.version === 2 && previous.subtitleLocale)
      const fingerprint = digestFilmInput(
        JSON.stringify([
          conversation,
          checksums,
          ...(legacyFingerprint && needsChineseFilmCaptions(source)
            ? ['required-chinese-captions-v1']
            : []),
          ...(request.mode === 'operation-replay' ? [REPLAY_RUNTIME_VERSION] : []),
          ...(request.mode === 'scene-video'
            ? [
                'session-scene-v1',
                SCENE_VIDEO_ALIGNMENT_ENGINE,
                source.scene,
                ...(source.materials?.length ? [{ materials: source.materials }] : []),
                ...(source.researchEvidence?.length
                  ? [{ researchEvidence: source.researchEvidence }]
                  : [])
              ]
            : [])
        ])
      )
      let corruptLatest = false
      const published = existingBase
        ? await diskStep(() =>
            readResearchFilmReceipt(existingBase).catch((error: unknown) => {
              if (!(error instanceof CorruptResearchFilmReceiptError)) throw error
              corruptLatest = true
              return knownFilms.get(scopeKey(scope))
            })
          )
        : undefined
      let newPending = false
      const resumable =
        resume &&
        previous?.source === fingerprint &&
        previous.id !== published?.id &&
        (previous.mode ?? 'research-explanation') === (request.mode ?? 'research-explanation')
          ? previous
          : undefined
      const pending =
        resumable?.built && (await diskStep(() => filmPathInfo(join(existingBase!, 'pending'))))
      const hasBuiltOutput =
        resumable?.built &&
        (resumable.visualChecked ||
          (request.mode === 'scene-video'
            ? !verifyScenePlayer
            : request.mode === 'operation-replay' || !reviewPlayer)) &&
        resumable.outputFingerprint &&
        resumable.outputFingerprint ===
          (await diskStep(() =>
            filmOutputFingerprint(join(existingBase!, pending ? 'pending' : resumable.id), signal)
          ))
      if (!hasBuiltOutput) {
        // Only a new synthesis needs credentials. Publishing a checked film never does.
        const target = speechModels
          ? await checkFilmReadiness(
              () => speechModels.resolve('film').catch(() => ({ kind: 'unavailable' as const })),
              signal
            )
          : { kind: 'local' as const }
        if (target.kind === 'unavailable') throw new Error(SPEECH_UNAVAILABLE)
        if (
          (target.kind === 'external' ? target.revision : undefined) !== speechRequest.expected ||
          (target.kind === 'external' && speechRequest.local)
        )
          throw new Error(SPEECH_CHANGED)
        if (target.kind === 'external') {
          external = target.speech
          narrationLanguage = external.language ?? 'en'
          narrationIdentity = remoteSpeechIdentity(external)
          if (active?.key === key)
            active.narration = {
              kind: 'external',
              label: target.label,
              language: external.language ?? 'en',
              revision: target.revision,
              identity: narrationIdentity
            }
        } else {
          narrationLanguage = target.language ?? 'en'
          localVoice = target.voice ?? localKokoroVoice(target.language ?? 'en')
          narrationIdentity = localNarrationIdentity(localVoice)
          if (narrationIdentity !== speechRequest.local) throw new Error(SPEECH_CHANGED)
          if (active?.key === key)
            active.narration = {
              kind: 'local',
              language: narrationLanguage,
              identity: narrationIdentity
            }
        }
        // Never send a previously authored draft to a different endpoint or voice on resume.
        if (
          resume &&
          previous &&
          (previous.version === 2 ? previous.narrationIdentity : undefined) !== narrationIdentity
        )
          throw new Error(SPEECH_CHANGED)
      }
      // Language is bound to the draft, not the current display locale on resume.
      if (!hasBuiltOutput) {
        const plan = resumable
          ? resumable.version === 2
            ? resumable.languagePlan
            : undefined
          : { spoken: narrationLanguage }
        if ((plan?.spoken ?? 'en') !== narrationLanguage) throw new Error(SPEECH_CHANGED)
        if (plan) source.languagePlan = plan
        const subtitleLocale = resumable
          ? resumable.version === 2
            ? resumable.subtitleLocale
            : undefined
          : locale
        if (subtitleLocale) source.subtitleLocale = subtitleLocale
        if (active?.key === key) active.languagePlan = plan
      }
      // Publishing a verified checkpoint does not start a generator.
      if (resume && !hasBuiltOutput) {
        options.checkGenerationAdmission?.()
        if (!installNarration)
          await checkFilmReadiness(
            async (preparation) => options.checkReadiness?.(preparation),
            signal
          )
      }
      if (!hasBuiltOutput && !external) {
        measure('narration-acquire')
        await checkFilmReadiness(async (preparation) => {
          const acquired = await modelsFor(localVoice === 'zm_009').acquireUse()
          if (preparation.aborted) {
            acquired.release()
            preparation.throwIfAborted()
          }
          lease = acquired
        }, signal)
        signal.throwIfAborted()
      }
      const model = lease?.assets.find(
        (asset) => asset.file === kokoroWeightsFile(localVoice ?? 'af_heart')
      )
      if (!hasBuiltOutput && !external && !model)
        throw new FilmDiagnosticError(
          'narration-model-missing',
          'Install the research narration model before generating.'
        )
      installingKey = undefined
      admitted = true
      report({ phase: 'preparing' })
      reportActivity(true)
      prepared()
      base = existingBase ?? (await diskStep(() => directory(scopeKey(scope), true)))!
      if (surface === 'web' && !hasBuiltOutput) {
        if (!options.webPlayer)
          throw new FilmDiagnosticError(
            'renderer-unavailable',
            'The Web Film renderer is unavailable.'
          )
        await waitForFilmStep(signal, options.webPlayer.prepare)
      }
      const publishBase = base
      job = join(base, 'pending')
      if (resumable) {
        saved = { ...resumable, attempt: resumable.attempt + 1 }
        if (saved.version === 2) {
          delete saved.terminalPhase
          delete saved.outputLimit
          delete saved.providerFailure
          delete saved.animationFailure
        }
        replayStep = resumable.step
      } else {
        await diskStep(() => removePendingPointer(publishBase))
        await diskStep(() => rm(job!, { recursive: true, force: true }))
        saved = {
          version: 2,
          mode: request.mode ?? 'research-explanation',
          id: randomUUID(),
          source: fingerprint,
          ...(narrationIdentity && { narrationIdentity }),
          ...(source.subtitleLocale && { subtitleLocale: source.subtitleLocale }),
          ...(source.languagePlan && { languagePlan: source.languagePlan }),
          conversation,
          attempt: 1,
          step: 1,
          startedAt,
          updatedAt: startedAt
        }
        newPending = true
      }
      checkpointStarted = Boolean(saved.built) || (resume && previous?.id === saved.id)
      let outputJob = join(publishBase, saved.id)
      if (saved.built && !hasBuiltOutput) {
        // A crash can leave the unpublished job already renamed. Move it back to reuse units.
        if (!pending) {
          const moved = await diskStep(() => filmPathInfo(outputJob))
          if (moved && !corruptLatest) await diskStep(() => rename(outputJob, job!))
          else if (moved) {
            // The damaged index cannot prove this directory was never published.
            saved.id = randomUUID()
            outputJob = join(publishBase, saved.id)
            newPending = true
          }
        }
        delete saved.built
        delete saved.visualChecked
        delete saved.outputFingerprint
        saved.step = 1
        delete saved.completed
        delete saved.total
        replayStep = 0
        await diskStep(() => mkdir(job!, { recursive: true, mode: 0o700 }))
        await diskStep(() => savePendingFilm(publishBase, saved!))
      }
      const id = saved.id
      log.info('film attempt started', {
        ...context(),
        step: String(saved.step),
        outcome: resume && saved.attempt > 1 ? 'resumed' : 'started'
      })

      if (!saved.built) {
        await diskStep(() => mkdir(job!, { recursive: true, mode: 0o700 }))
        if (!(await diskStep(() => lstat(job!))).isDirectory())
          throw new Error('Unsafe research presentation directory.')
        await diskStep(() =>
          writeDurableJsonFile(join(job!, 'session.json'), JSON.stringify(source))
        )
        // Resuming an older checkpoint does not opt it into startup cleanup.
        if (newPending) {
          const { projectId, sessionId, branchId } = source.provenance
          await diskStep(() =>
            savePendingFilmOwner(job!, { id, projectId, sessionId, branchId, mode: request.mode })
          )
        }
        await diskStep(async () => {
          await savePendingFilm(publishBase, saved!)
          // The disk step checks cancellation again after the write. Record the durable checkpoint
          // first so that a cancellation during this write cannot remove it in finally.
          checkpointStarted = true
        })
        for (const file of [
          'files',
          'anims',
          'libs',
          'video.json',
          'output',
          'best-layout',
          'scene.html',
          'tour.json'
        ])
          await diskStep(() => rm(join(job!, file), { recursive: true, force: true }))
        await diskStep(() => mkdir(join(job!, 'files')))
        const stagedChecksums: string[] = []
        source = await diskStep(() =>
          stageResearchVideoSessionImages(
            source,
            session,
            options.dataRoot(),
            join(job!, 'files'),
            signal,
            stagedChecksums,
            options.uploadVersions
          )
        )
        if (JSON.stringify(checksums) !== JSON.stringify(stagedChecksums))
          throw new FilmDiagnosticError(
            'asset-changed',
            'Research files changed during preparation.'
          )
        const modelWaits = new Map<string, NonNullable<ResearchVideoStep['modelWait']>>()
        const attemptContext = {
          operationId: id,
          attempt: saved.attempt,
          invocationId,
          onModelWait(requestId: string, wait: ResearchVideoStep['modelWait']): void {
            if (signal.aborted) return
            if (wait) modelWaits.set(requestId, wait)
            else if (!modelWaits.delete(requestId)) return
            const status = states.get(key)
            if (!status?.progress) return
            const reasons = [...modelWaits.values()]
            states.set(key, {
              ...status,
              progress: {
                ...status.progress,
                modelWait: reasons.includes('retry') ? 'retry' : reasons[0]
              }
            })
          }
        }
        const checkpoint = filmAuthoringCheckpoint(job, (outcome, unit, reviewStatus) =>
          log.info('film authoring unit', {
            ...context(),
            phase: stage,
            outcome,
            unit,
            reviewStatus
          })
        )
        if (request.mode === 'scene-video' && source.scene) {
          const selected = source.scene
          const materials = source.materials
          source = await diskStep(() =>
            stageSceneVideoSource(
              source,
              session,
              options.dataRoot(),
              job!,
              signal,
              options.loadSceneFiles
            )
          )
          if (
            !source.scene ||
            source.scene.sha256 !== selected.sha256 ||
            source.scene.artifactId !== selected.artifactId
          )
            throw new FilmDiagnosticError(
              'asset-changed',
              'Research scene changed during preparation.'
            )
          if (JSON.stringify(materials) !== JSON.stringify(source.materials))
            throw new Error('Research evidence changed during preparation.')
          if (options.inspectScene)
            Object.assign(
              source.scene,
              await waitForFilmStep(signal, () =>
                options.inspectScene!(job!, source.scene!, signal, surface)
              )
            )
        }
        let sessionAppMode: 'drawn' | 'live' | undefined
        if (
          surface === 'electron' &&
          options.confirmSessionApp &&
          (request.mode === undefined || request.mode === 'research-explanation')
        )
          sessionAppMode = await stageFilmSessionApp(
            source,
            session,
            options.dataRoot(),
            job!,
            checkpoint,
            signal,
            options.confirmSessionApp
          )
        await diskStep(() =>
          writeDurableJsonFile(join(job!, 'session.json'), JSON.stringify(source))
        )
        const repairIdentity = {
          operationId: id,
          source: digestFilmInput(
            JSON.stringify([
              FILM_OUTPUT_VERSION,
              saved.source,
              filmConversationDigest(source),
              external || !narrationIdentity
                ? (narrationIdentity ?? lease!.revision)
                : [narrationIdentity, lease!.revision],
              sessionAppMode
            ])
          )
        }
        const repairCandidate =
          resumable &&
          reviewPlayer &&
          (request.mode === undefined || request.mode === 'research-explanation')
            ? await diskStep(() =>
                readFilmRepairCandidate(job!, repairIdentity, source!.messages.length, signal)
              )
            : undefined
        if (!repairCandidate)
          await diskStep(() =>
            rm(join(job!, REPAIR_CANDIDATE_DIRECTORY), { recursive: true, force: true })
          )
        if (repairCandidate)
          log.info('film repair candidate reused', { ...context(), phase: 'repairing' })
        const generated = await filmAttempt.run(attemptContext, () =>
          generateResearchFilm({
            source,
            drawnSessionApp: sessionAppMode === 'drawn',
            directory: job!,
            author: options,
            signal,
            checkpoint: {
              read: (key) => diskStep(() => checkpoint.read(key)),
              save: (key, value) => diskStep(() => checkpoint.save(key, value))
            },
            repairCheckpoint: reviewPlayer && {
              resume: repairCandidate,
              save: async (directory, draft) => {
                await diskStep(() =>
                  saveFilmRepairCandidate(job!, repairIdentity, directory, draft, signal)
                )
                log.info('film repair candidate saved', { ...context(), phase: 'repairing' })
              }
            },
            onVoiceNormalized: () =>
              log.info('film narration defaults restored', { ...context(), phase: stage }),
            onPreviewOmitted: (field) =>
              log.info('film optional preview omitted', {
                ...context(),
                phase: stage,
                field: field === 'start_file' ? 'start_file' : 'scene.file'
              }),
            onScreenplayAssetError: (category, validationAttempt) =>
              log.warn('film screenplay asset rejected', {
                ...context(),
                phase: stage,
                failureCode:
                  category === 'invalid-path'
                    ? 'asset-reference-invalid'
                    : 'asset-reference-unstaged',
                validationAttempt
              }),
            onAnimationSyntaxError: (
              { animationFile, role, completed, total, category },
              attempt,
              syntaxContext
            ) =>
              log.info('film animation syntax rejected', {
                syntaxContext,
                ...context(),
                phase: stage,
                animationFile,
                animationRole: role,
                validationAttempt: attempt,
                index: completed,
                totalUnits: total,
                errorCategory: category
              }),
            onAnimationRepairFallback: (animationFile, errorCategory) =>
              log.warn('film animation repair retained previous script', {
                ...context(),
                phase: 'repairing',
                animationFile,
                errorCategory
              }),
            onAnimations(completed, total) {
              if (signal.aborted) return
              log.info('film animation progress', {
                ...context(),
                phase: 'animations',
                index: completed,
                totalUnits: total
              })

              measure('animations')
              if (!total) return
              record(3, completed, total)
              states.set(key, {
                filmStep,
                progress: {
                  phase: 'writing',
                  startedAt,
                  modelWait: states.get(key)?.progress?.modelWait,
                  completed,
                  total
                }
              })
            },
            generate: options.generate,
            reviewPlayer,
            ...(external
              ? { speech: external, modelRevision: narrationIdentity! }
              : {
                  modelDirectory: dirname(model!.path),
                  modelRevision: lease!.revision,
                  localVoice
                }),
            engineDirectory: options.engineDirectory,
            onProgress: report
          })
        )
        if (request.mode === 'scene-video' && verifyScenePlayer) {
          report({ phase: 'verifying' })
          await waitForFilmStep(signal, () => verifyScenePlayer(generated.playerPath, signal))
          saved.visualChecked = true
        }
        if (source.sessionApp) sessionAppMode = generated.usedSessionApp ? 'live' : 'drawn'
        if (source.sessionApp && !generated.usedSessionApp)
          await diskStep(() => rm(join(job!, 'libs'), { recursive: true, force: true }))
        saved.outputFingerprint = await diskStep(() => filmOutputFingerprint(job!, signal))
        if (!saved.outputFingerprint)
          throw new FilmDiagnosticError(
            'output-missing',
            'Missing or empty research presentation output.'
          )
        saved.built = {
          id,
          title: generated.title,
          duration: generated.duration,
          ...(generated.languagePlan && { languagePlan: generated.languagePlan }),
          ...(generated.subtitleFallback && { subtitleFallback: true }),
          scriptScore: generated.scriptScore,
          visualIssueCount: generated.visualIssueCount,
          sessionAppMode
        }
        if (reviewPlayer && (request.mode === undefined || request.mode === 'research-explanation'))
          saved.visualChecked = true
        saved.step = 5
        await writes
        await diskStep(() => savePendingFilm(publishBase, saved!))
      }
      signal.throwIfAborted()
      // Recheck existence after the long job; deleting a session must not publish an orphan result.
      const currentSession = await checkFilmReadiness(
        () => options.loadSession(request.projectId, request.sessionId),
        signal
      )
      signal.throwIfAborted()
      if (!currentSession)
        throw new FilmDiagnosticError(
          'session-unavailable',
          'Research session was removed during generation.'
        )
      report({ phase: 'publishing' })
      await writes
      const pendingDirectory = await diskStep(() => filmPathInfo(job!))
      if (!(await diskStep(() => hasResearchFilmOutputs(pendingDirectory ? job! : outputJob))))
        throw new FilmDiagnosticError(
          'output-missing',
          'Missing or empty research presentation output.'
        )
      await diskStep(() =>
        rm(join(pendingDirectory ? job! : outputJob, REPAIR_CANDIDATE_DIRECTORY), {
          recursive: true,
          force: true
        })
      )
      if (pendingDirectory) await diskStep(() => rename(job!, outputJob))
      const receipt = JSON.stringify(saved.built!)
      signal.throwIfAborted()
      await diskStep(() => writeDurableJsonFile(join(publishBase, 'latest.json'), receipt), true)
      completedResult = {
        ...saved.built!,
        playerPath: join(outputJob, 'output', 'player.html'),
        sourcePath: join(outputJob, 'output', 'sources.zip')
      }
      reportOutcome('completed', completedResult.id)
      // Publication already committed. Do not start more I/O after a timeout.
      if (diskFailure) {
        states.delete(key)
        return
      }
      await diskStep(() => removePendingPointer(publishBase), true).catch(() =>
        log.info('film cleanup deferred', { ...context(), phase: 'publishing' })
      )
      if (diskFailure) {
        states.delete(key)
        return
      }
      await diskStep(async () => {
        for (const name of await readdir(outputJob)) {
          if (name.startsWith('unit-') || name === 'speech' || name === PENDING_FILM_OWNER)
            await rm(join(outputJob, name), { recursive: true, force: true })
        }
      }, true).catch(() => log.info('film cleanup deferred', { ...context(), phase: 'publishing' }))
      if (published && options.withUnusedFilmFiles && !diskFailure) {
        await diskStep(
          () =>
            pruneStoredResearchFilms(
              options.dataRoot(),
              scope,
              id,
              published.id,
              options.withUnusedFilmFiles!
            ),
          true
        ).catch(() => log.info('film retention deferred', { ...context(), phase: 'publishing' }))
      }
    } catch (error) {
      const buildUnconfirmed = saved && error instanceof ResearchVideoBuildCleanupError
      const cleanupUnconfirmed =
        buildUnconfirmed || (saved && error instanceof ResearchVideoSpeechCleanupError)
      cancelled = callerSignal.aborted && !cleanupUnconfirmed && !diskFailure
      const reported =
        diskFailure ??
        (external && error instanceof ResearchVideoWorkerError && error.workerRole === 'speech'
          ? new Error(
              /HTTP (401|403|400|404|422)|API key rejected|speech configuration rejected/.test(
                error.message
              )
                ? SPEECH_UNAVAILABLE
                : /WAV|audio|too large/i.test(error.message)
                  ? SPEECH_FORMAT
                  : SPEECH_FAILURE
            )
          : error)
      const providerFailure =
        reported instanceof ResearchFilmProviderError ? reported.failure : undefined
      const animationFailure =
        reported instanceof ResearchFilmAnimationSyntaxError ? reported.failure : undefined
      if (saved?.version === 2) {
        saved.terminalPhase = cancelled && !closed ? 'cancelled' : undefined
        saved.outputLimit =
          !cancelled && reported instanceof ResearchFilmOutputLimitError ? true : undefined
        saved.providerFailure = cancelled ? undefined : providerFailure
        if (animationFailure)
          saved.animationFailure = {
            ...animationFailure,
            syntaxMessage: animationFailure.syntaxMessage.slice(0, 400)
          }
      }
      if (cleanupUnconfirmed && lease) {
        const held = lease
        lease = undefined
        void error.exited.then(() => held.release())
      }
      const interruptedProgress = states.get(key)?.progress
      const failureStatus: ResearchVideoPresentationStatus =
        !admitted && !cancelled
          ? {
              preflightError: reported instanceof Error ? reported.message : String(reported)
            }
          : {
              filmStep,
              progress: {
                phase: cancelled ? 'cancelled' : 'failed',
                startedAt,
                endedAt: Date.now(),
                ...(filmStep === 3 && {
                  completed: interruptedProgress?.completed,
                  total: interruptedProgress?.total
                })
              },
              ...(!cancelled
                ? {
                    error:
                      animationFailure?.syntaxMessage ??
                      (reported instanceof Error ? reported.message : String(reported)),
                    ...(providerFailure && { providerFailure }),
                    ...(animationFailure && { animationFailure })
                  }
                : {})
            }
      if (!diskFailure) states.set(key, failureStatus)
      reportActivity(false)
      if ((admitted || installingKey === key) && !cancelled && !completedResult)
        reportOutcome('failed', invocationId)
      if (buildUnconfirmed) {
        park(error, failureStatus, 'build')
        // The thread can still touch the pending job. Keep the lifecycle reservation alive so
        // session deletion and a new attempt cannot race a late write.
        await error.exited
      }
      await writes.catch(() => {})
      if (base && saved && !diskFailure && (checkpointStarted || !cancelled || closed)) {
        if (!saved.built && checkpointStarted) {
          saved.step = filmStep
          saved.completed = filmStep === 3 ? interruptedProgress?.completed : undefined
          saved.total = filmStep === 3 ? interruptedProgress?.total : undefined
        }
        saved.updatedAt = Date.now()
        await diskStep(() => savePendingFilm(base!, saved!), true).catch(() =>
          log.info('film checkpoint write failed', { ...context(), phase: stage })
        )
      }
      const failure = reported instanceof ResearchVideoWorkerError ? reported.cause : reported
      const failureCode: FilmFailureCode | undefined =
        reported instanceof ResearchFilmOutputLimitError
          ? 'output-limit'
          : animationFailure
            ? 'animation-syntax'
            : providerFailure
              ? 'provider-inference'
              : reported instanceof ResearchFilmScreenplayAssetError
                ? reported.category === 'invalid-path'
                  ? 'asset-reference-invalid'
                  : 'asset-reference-unstaged'
                : undefined
      terminalFailure = cancelled
        ? { reason: closed ? 'application-closing' : 'cancelled' }
        : {
            ...filmFailureFields(failure),
            ...(failureCode && { failureCode }),
            ...(animationFailure && {
              animationFile: animationFailure.animationFile,
              animationRole: animationFailure.role
            }),
            ...(providerFailure && {
              modelPhase: providerFailure.phase,
              purpose: providerFailure.purpose,
              providerFailureCategory: providerFailure.category,
              providerHttpStatus: providerFailure.httpStatus,
              modelUnavailable: providerFailure.modelUnavailable
            }),
            ...(error instanceof ResearchVideoWorkerError
              ? { workerRole: error.workerRole, lane: error.lane, exitCode: error.exitCode }
              : cleanupUnconfirmed
                ? {
                    workerRole: buildUnconfirmed ? 'generation' : 'speech',
                    errorCategory: 'exit-unconfirmed'
                  }
                : {})
          }
    } finally {
      if (installingKey === key) installingKey = undefined
      prepared()
      const finalPhase = stage
      measure('finished')
      log.info('generation timing', {
        ...context(),
        phase: finalPhase,
        filmStep,
        ...(completedResult
          ? {
              filmDurationSeconds: completedResult.duration,
              visualIssueCount: completedResult.visualIssueCount
            }
          : terminalFailure),
        outcome: completedResult ? 'completed' : cancelled ? 'cancelled' : 'failed',
        totalMs: Math.round(performance.now() - started),
        stagesMs: Object.fromEntries(
          Object.entries(stageMs).map(([name, ms]) => [name, Math.round(ms)])
        )
      })
      if (
        base &&
        job &&
        !completedResult &&
        !checkpointStarted &&
        cancelled &&
        !closed &&
        !diskFailure
      ) {
        await diskStep(() => rm(job!, { recursive: true, force: true }), true).catch((error) =>
          log.info('film cleanup deferred', {
            ...context(),
            phase: 'cleanup',
            ...filmFailureFields(error)
          })
        )
        await diskStep(() => removePendingPointer(base!), true).catch((error) =>
          log.info('film cleanup deferred', {
            ...context(),
            phase: 'cleanup',
            ...filmFailureFields(error)
          })
        )
      }
      lease?.release()
      if (completedResult && !diskFailure) states.delete(key)
    }
  }
  return {
    async isSceneVideoFile({ projectId, sessionId, path }) {
      const root = await realpath(options.dataRoot())
      const parts = relative(root, path).split(sep)
      const scope = { projectId, sessionId, mode: 'scene-video' as const }
      let film: ResearchVideoPresentation | undefined
      if (
        parts.length === 5 &&
        parts[0] === 'research-video-presentations' &&
        parts[3] === 'output' &&
        parts[4] === 'player.html'
      ) {
        const session = await options.loadSession(projectId, sessionId)
        if (!session) return false
        const scopes = [
          undefined,
          ...(session.conversationGraph?.branches.map((branch) => branch.id) ?? [])
        ]
        const match = scopes
          .map((branchId) => ({ ...scope, branchId }))
          .find((request) => scopeKey(request) === parts[1])
        if (match) film = await readStoredResearchFilm(root, match)
      } else if (
        parts.length === 6 &&
        parts[0] === 'artifacts' &&
        parts[1] === projectId &&
        parts[2] === sessionId &&
        parts[3] === '.scene-video-films' &&
        parts[5] === 'player.html'
      ) {
        film = await options.loadImportedFilm?.(scope, { filmId: parts[4] })
      }
      return !!film && (await realpath(film.playerPath)) === path
    },
    activeSessions,
    status,
    async start(
      rawRequest: ResearchVideoStartRequest,
      surface: 'electron' | 'web' = 'electron',
      hostSelection = false
    ): Promise<ResearchVideoPresentationStatus> {
      const {
          installNarration = false,
          expectedNarrationRevision,
          expectedLocalVoice,
          resume = false,
          ...request
        } = researchVideoStartRequestSchema.parse(rawRequest),
        key = scopeKey(request)
      if (removing) throw new Error('Research film deletion is in progress.')
      if (closed) throw new Error('Research presentation generation is closed.')
      const session = sessionKey(request)
      const held = draining.get(session)
      if (held) throw held.error
      if (active) {
        const previousFailure = states.get(active.key)
        if (previousFailure?.progress?.phase === 'failed' && previousFailure.error)
          throw new Error(previousFailure.error)
        if (active.key === key || active.inputKey === key) {
          await active.prepared
          return status(request, hostSelection)
        }
        throw new Error(RESEARCH_FILM_BUSY_MESSAGE)
      }
      if (installNarration && narrationInstall)
        throw new Error('Local model management is in progress.')
      if (!resume) options.checkGenerationAdmission?.()
      operationRevision++
      const controller = new AbortController()
      let finishPreparation!: () => void
      const prepared = new Promise<void>((resolve) => {
        finishPreparation = resolve
      })
      const activity = { projectId: request.projectId, sessionId: request.sessionId }
      const reportActivity = (working: boolean): void =>
        setActivity(controller, working ? activity : undefined)
      const park = (
        error: Error,
        status: ResearchVideoPresentationStatus,
        kind: 'disk' | 'build'
      ): void => {
        if (active?.controller !== controller) return
        active.blockedStatus = status
        states.set(active.key, status)
        // A parked attempt is no longer generating, even when it retains the admission slot.
        reportActivity(false)
        // At most one stalled disk attempt can release its slot. Further stalls still throttle
        // admission, so repeated retries cannot build up hung I/O and model leases indefinitely.
        if ([...draining.values()].some((attempt) => attempt.kind === kind)) return
        draining.set(session, { error, status, kind })
        active = undefined
        finishPreparation()
      }
      const operation = options.lifecycle
        ? options.lifecycle.run(request.projectId, request.sessionId, (signal) =>
            run(
              request,
              key,
              AbortSignal.any([signal, controller.signal]),
              installNarration,
              resume,
              finishPreparation,
              reportActivity,
              surface,
              { hostSelection, expected: expectedNarrationRevision, local: expectedLocalVoice },
              park
            )
          )
        : run(
            request,
            key,
            controller.signal,
            installNarration,
            resume,
            finishPreparation,
            reportActivity,
            surface,
            { hostSelection, expected: expectedNarrationRevision, local: expectedLocalVoice },
            park
          )
      const done = operation
        .catch((error) => {
          log.info('film lifecycle failed', {
            sessionId: request.sessionId,
            ...filmFailureFields(error)
          })
          states.set(key, { error: error instanceof Error ? error.message : String(error) })
        })
        .finally(() => {
          finishPreparation()
          draining.delete(session)
          reportActivity(false)
          if (active?.controller === controller) active = undefined
          attempts.delete(done)
        })
      attempts.add(done)
      active = { key, inputKey: key, request, controller, prepared }
      await prepared
      return status(request, hostSelection)
    },
    async remove(rawRequest) {
      const request = researchVideoPresentationRequestSchema.parse(rawRequest)
      const held = draining.get(sessionKey(request))
      if (held) throw held.error
      if (closed || active || removing)
        throw new Error('Wait for the current research film operation to finish.')
      operationRevision++
      removing = true
      const work = async (): Promise<ResearchVideoPresentationStatus> => {
        const session = await options.loadSession(request.projectId, request.sessionId)
        if (!session || researchVideoGenerationBlock(session, request) === 'unavailable')
          throw new FilmDiagnosticError('session-unavailable', 'Research session is unavailable.')
        const graph = session.conversationGraph
        const branchId =
          request.branchId ??
          graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
        const scope = { ...request, branchId }
        const imported =
          session.packageOrigin || session.forkOrigin
            ? await options.loadImportedFilm?.(scope, { includeUnavailable: true })
            : undefined
        const base = await directory(scopeKey(scope))
        if (base) {
          await rm(join(base, 'pending'), { recursive: true, force: true })
          await removePendingPointer(base)
        }
        await deleteStoredResearchFilms(options.dataRoot(), scope, imported?.id)
        states.delete(scopeKey(request))
        states.delete(scopeKey(scope))
        knownFilms.delete(scopeKey(scope))
        knownFilms.delete(scopeKey({ ...scope, branchId: undefined }))
        return status(request)
      }
      try {
        return await (options.mutate ? options.mutate(request, work) : work())
      } finally {
        removing = false
      }
    },
    cancelObserved(request, expectedStartedAt) {
      const key = scopeKey(request)
      if (
        !active ||
        active.key !== key ||
        !active.activity ||
        states.get(key)?.progress?.startedAt !== expectedStartedAt
      )
        return false
      active.controller.abort(new Error('Research explanation cancelled.'))
      setActivity(active.controller)
      return true
    },
    cancel(rawRequest: ResearchVideoPresentationRequest): void {
      const key = scopeKey(researchVideoPresentationRequestSchema.parse(rawRequest))
      if (active && (active.key === key || active.inputKey === key)) {
        const { controller } = active
        controller.abort(new Error('Research explanation cancelled.'))
        setActivity(controller)
      }
    },
    async close(): Promise<void> {
      operationRevision++
      closed = true
      if (active) {
        const { controller } = active
        controller.abort(new Error('Application is closing.'))
        setActivity(controller)
      }
      await Promise.all(attempts)
    }
  }
}
