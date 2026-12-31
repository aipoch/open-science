import { BrowserSurface } from '@/components/browser/BrowserSurface'
import type { ManagedPreviewResource } from '../../../shared/preview-resources'
import {
  FILM_LANGUAGE_ERROR,
  RESEARCH_VIDEO_PLAYER_SIZE_ERROR
} from '@aipoch/research-film/contracts'
import { filmLanguageName } from '@/lib/film-language'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from './ui/dropdown-menu'
import {
  SPEECH_CHANGED,
  SPEECH_UNAVAILABLE,
  SPEECH_FAILURE,
  SPEECH_FORMAT,
  RESEARCH_VIDEO_STATUS_TIMEOUT_MS,
  RESEARCH_VIDEO_STATUS_TIMEOUT_MESSAGE,
  RESEARCH_FILM_BUSY_MESSAGE,
  RESEARCH_FILM_SCENE_REQUIRED,
  RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE,
  RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE,
  researchVideoFilename
} from '../../../shared/research-video-presentation'
import { dialogBodyClassName, dialogFooterClassName } from './ui/dialog-chrome'
import { WorkflowDialogFrame } from './ui/workflow-dialog-frame'
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  Video,
  Loader2,
  Play,
  Clock3,
  AudioLines,
  RotateCcw,
  MoreHorizontal,
  Trash2,
  BookOpen,
  ListVideo,
  MessageSquare,
  Terminal,
  FileCheck2,
  Box,
  Copy
} from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import { Alert } from '@/components/ui/alert'
import { DownloadProgressLine } from './DownloadProgressLine'
import { ResearchVideoProgressLine } from './research-video-progress'
import { assertResearchVideoPlayerSize } from '@aipoch/research-film/contracts'
import {
  RESEARCH_FILM_CHINESE_CAPTION_REQUIRED,
  RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED
} from '@aipoch/research-film/contracts'
import {
  compatibleEnglishNarration,
  localModelDownloadProgress,
  type LocalModelSnapshot
} from '../../../shared/local-models'
import type {
  FilmClientResult as ResearchVideoPresentation,
  ResearchVideoPresentationRequest,
  FilmClientStatus as ResearchVideoPresentationStatus,
  ResearchFilmMode
} from '../../../shared/research-video-presentation'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSettingsStore } from '@/stores/settings-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'

import { researchFilmReadyNotificationId } from '../../../shared/notifications'
import { useNotificationInboxStore } from '@/stores/notification-inbox-store'
import { runNotificationTask } from './notification-safety'
import {
  copyMessageToClipboard,
  messageClipboardHtml
} from '@/pages/workspace/composer/message-clipboard'
import { docToText } from '@/pages/workspace/composer/composer-doc'
import type { MessagePart } from '../../../shared/session-persistence'

export type ResearchVideoTriggerState = { label: string; disabledReason?: string }

const missingModel = 'Select a model in Settings before generating a research film.'
const missingRuntime =
  'Set up the selected agent runtime in Settings before generating a research film.'

const localVoiceId = (s: ResearchVideoPresentationStatus): string | undefined =>
  s.narration?.kind === 'local' ? s.narration.identity : undefined
const narrationCapability = (
  s: ResearchVideoPresentationStatus
): 'kokoro-zh' | 'research-narration' =>
  s.narration?.kind === 'local' && s.narration.language === 'zh'
    ? 'kokoro-zh'
    : 'research-narration'
const narrationReady = (model: LocalModelSnapshot | undefined, language?: string): boolean =>
  model?.availability === 'ready' &&
  (!model.updateAvailable ||
    ((language ?? 'en') === 'en' &&
      compatibleEnglishNarration(model.installedRevision, model.recommendedRevision)))

const filmInProgress = (status: ResearchVideoPresentationStatus | undefined): boolean =>
  !!(
    status?.narrationDownload ||
    (status?.progress && !['completed', 'failed', 'cancelled'].includes(status.progress.phase))
  )

// Keep the settled deadline until the actual desktop request settles, including across remounts.
const filmStatusReads = new Map<
  string,
  { checkReadiness: boolean; result: Promise<ResearchVideoPresentationStatus> }
>()
function readFilmStatus(
  request: ResearchVideoPresentationRequest,
  checkReadiness = false
): Promise<ResearchVideoPresentationStatus> {
  const scope = JSON.stringify([
    request.projectId,
    request.sessionId,
    request.branchId,
    request.mode ?? 'research-explanation'
  ])
  const existing = filmStatusReads.get(scope)
  if (existing)
    return checkReadiness && !existing.checkReadiness
      ? existing.result.then(() => readFilmStatus(request, true))
      : existing.result
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_, reject) => {
    // Let the backend report its own timeout first when the transport is responding.
    timer = setTimeout(
      () => reject(new Error(RESEARCH_VIDEO_STATUS_TIMEOUT_MESSAGE)),
      RESEARCH_VIDEO_STATUS_TIMEOUT_MS + 1000
    )
  })
  const read = Promise.resolve()
    .then(() =>
      window.api.researchVideo.status(checkReadiness ? { ...request, checkReadiness } : request)
    )
    .finally(() => {
      clearTimeout(timer)
      filmStatusReads.delete(scope)
    })
  const bounded = Promise.race([read, deadline])
  filmStatusReads.set(scope, { checkReadiness, result: bounded })
  return bounded
}

function SceneSkillPrompt({ projectId }: { projectId: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const parts: MessagePart[] = [
    { type: 'skill', id: '3d-assets', name: '3D Assets' },
    {
      type: 'text',
      text:
        ' ' + t('Create a film-ready scene from this conversation and publish it as an artifact.')
    }
  ]
  const text = docToText({ nodes: parts })
  return (
    <div className="space-y-2">
      <p>{t('Send this in the conversation, then return once the scene is ready.')}</p>
      <p
        className="select-all rounded-md bg-muted px-3 py-2"
        onCopy={(event) => {
          const selection = event.currentTarget.ownerDocument.getSelection()
          if (
            !selection ||
            selection.rangeCount !== 1 ||
            selection.toString() !== text ||
            !event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)
          )
            return
          const html = messageClipboardHtml(text, parts, projectId)
          if (!html) return
          event.clipboardData.setData('text/plain', text)
          event.clipboardData.setData('text/html', html)
          event.preventDefault()
        }}
      >
        {text}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={async () => {
          try {
            await copyMessageToClipboard(text, parts, projectId)
            setStatus('copied')
          } catch {
            setStatus('failed')
          }
        }}
      >
        <Copy aria-hidden="true" />
        <span className="button-feedback" key={status}>
          {status === 'copied' ? t('Copied') : t('Copy prompt')}
        </span>
      </Button>
      {status === 'failed' && (
        <p role="status">{t('Could not copy the draft. Select the text and copy it manually.')}</p>
      )}
    </div>
  )
}

function FilmErrorNotice({
  summary,
  detail,
  hint
}: {
  summary: string
  detail: string
  hint?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  return (
    <>
      <Alert
        level="warning"
        variant="inline"
        role="alert"
        title={summary}
        description={hint}
        diagnostics={{ mode: 'disclosure', label: t('Details'), text: detail }}
        className="[&_pre]:max-h-40 [&_pre]:overflow-auto [&_pre]:overscroll-contain [&_pre]:select-text"
        actions={{
          secondary: {
            variant: 'ghost',
            label: copyStatus === 'copied' ? t('Copied') : t('Copy error'),
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(detail)
                setCopyStatus('copied')
              } catch {
                setCopyStatus('failed')
              }
            }
          }
        }}
      />
      {copyStatus === 'failed' && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('Could not copy details. Select the text and copy it manually.')}
        </p>
      )}
    </>
  )
}

type FilmButtonProps = ResearchVideoPresentationRequest & {
  pollWhenIdle?: boolean
  preferSavedFilm?: boolean
  renderTrigger?: (
    open: (() => void) | undefined,
    state: ResearchVideoTriggerState
  ) => React.ReactNode
}

const filmModes = ['research-explanation', 'operation-replay', 'scene-video'] as const

function FilmModeIllustration({ mode }: { mode: ResearchFilmMode }): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="flex h-24 items-center justify-center rounded-md border border-border bg-card px-3 text-primary"
    >
      {mode === 'research-explanation' ? (
        <span className="grid w-full max-w-40 grid-cols-2 items-center gap-3">
          <span className="flex h-14 items-end justify-center gap-1.5 border-b border-border pb-1">
            <span className="h-1/3 w-2.5 rounded-t-sm bg-primary/25" />
            <span className="h-3/5 w-2.5 rounded-t-sm bg-primary/45" />
            <span className="h-full w-2.5 rounded-t-sm bg-primary/70" />
          </span>
          <span className="grid gap-2">
            <span className="h-1.5 w-3/4 rounded-full bg-primary/60" />
            <span className="h-1 rounded-full bg-muted-foreground/25" />
            <span className="h-1 w-2/3 rounded-full bg-muted-foreground/25" />
          </span>
        </span>
      ) : mode === 'operation-replay' ? (
        <span className="relative grid w-full max-w-36 gap-1.5">
          <span className="absolute inset-y-2 left-[9px] w-px bg-primary/30" />
          {[MessageSquare, Terminal, FileCheck2].map((Icon, index) => (
            <span key={index} className="relative flex items-center gap-2">
              <Icon className="size-[18px] rounded bg-card p-0.5" />
              <span className="flex h-4 flex-1 items-center rounded-sm bg-muted px-2">
                <span className="h-1 w-3/4 rounded-full bg-muted-foreground/30" />
              </span>
            </span>
          ))}
        </span>
      ) : (
        <span className="grid w-full max-w-36 place-items-center gap-2">
          <Box className="size-12 stroke-[1.4]" aria-hidden="true" />
          <span className="h-1.5 w-3/4 rounded-full bg-primary/45" />
          <span className="h-1 w-1/2 rounded-full bg-muted-foreground/25" />
        </span>
      )}
    </span>
  )
}

function filmRequest(
  projectId: string,
  sessionId: string,
  branchId: string | undefined,
  mode: ResearchFilmMode
): ResearchVideoPresentationRequest {
  return {
    projectId,
    sessionId,
    branchId,
    ...(mode !== 'research-explanation' ? { mode } : {})
  }
}

export function ResearchVideoButton(props: FilmButtonProps): React.JSX.Element | null {
  return (
    <ResearchVideoModeButton
      key={JSON.stringify([props.projectId, props.sessionId, props.branchId])}
      {...props}
    />
  )
}

export function ResearchVideoDialog(
  props: ResearchVideoPresentationRequest & { onDismiss: () => void }
): React.JSX.Element {
  return <ResearchVideoModeButton {...props} renderTrigger={() => null} />
}

function RemoteFilmPlayer({
  scope,
  film,
  onClose
}: {
  scope: ResearchVideoPresentationRequest
  film: ResearchVideoPresentation
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [player, setPlayer] = useState<ManagedPreviewResource>()
  const [failed, setFailed] = useState(false)
  const { projectId, sessionId, branchId, mode = 'research-explanation' } = scope
  useEffect(() => {
    let closed = false
    let id: string | undefined
    const release = (): void => {
      if (id) void window.api.previewResources.release({ resourceId: id }).catch(() => {})
      id = undefined
    }
    void window.api.researchVideo
      .acquirePreview({ projectId, sessionId, branchId, mode, filmId: film.id })
      .then((resource) => {
        id = resource.id
        if (closed) return release()
        assertResearchVideoPlayerSize(resource.size)
        if (!resource.application) throw Error()
        setPlayer(resource)
      })
      .catch(() => {
        release()
        if (!closed) setFailed(true)
      })
    return () => {
      closed = true
      release()
    }
  }, [projectId, sessionId, branchId, mode, film.id])
  return (
    <WorkflowDialogFrame
      title={film.title}
      onClose={onClose}
      busy={false}
      footer={null}
      className="w-[min(1200px,95vw)]"
    >
      {failed ? (
        <Alert level="warning" title={t("HTML couldn't be read for preview")} />
      ) : (
        <div className="h-[70vh] w-full">
          {player && (
            <BrowserSurface
              key={player.id}
              resource={player}
              onClose={onClose}
              item={{
                type: 'file',
                id: player.id,
                sessionId,
                title: film.title,
                name: 'player.html',
                path: 'player.html',
                format: 'html'
              }}
            />
          )}
        </div>
      )}
    </WorkflowDialogFrame>
  )
}

function ResearchVideoModeButton({
  pollWhenIdle = true,
  preferSavedFilm = false,
  onDismiss,
  renderTrigger,
  projectId,
  sessionId,
  branchId,
  mode: initialMode = 'research-explanation'
}: FilmButtonProps & { onDismiss?: () => void }): React.JSX.Element | null {
  const { t } = useTranslation()
  const [statuses, setStatuses] = useState<
    Partial<Record<ResearchFilmMode, ResearchVideoPresentationStatus>>
  >({})
  const [selectedMode, setMode] = useState<ResearchFilmMode>()
  const [viewedFilm, setViewedFilm] = useState<ResearchVideoPresentationRequest>()
  const viewedBranchId = viewedFilm ? viewedFilm.branchId : branchId
  const preferredMode = selectedMode ?? initialMode
  const runningMode = filmInProgress(statuses[preferredMode])
    ? preferredMode
    : filmModes.find((candidate) => filmInProgress(statuses[candidate]))
  const mode =
    runningMode ??
    selectedMode ??
    (preferSavedFilm && !statuses[initialMode]?.result
      ? (filmModes.find((candidate) => statuses[candidate]?.result) ?? initialMode)
      : initialMode)

  const [open, setOpen] = useState(Boolean(onDismiss))
  const request = filmRequest(projectId, sessionId, viewedBranchId, mode)
  const readinessScope = JSON.stringify([viewedBranchId, mode])
  const [checkedReadiness, setCheckedReadiness] = useState<string>()
  const checkingReadiness = checkedReadiness !== readinessScope
  const deletionScope = mode
  const [deletionTarget, setDeletionTarget] = useState<string>()
  const confirmDeletion = deletionTarget === deletionScope
  const setConfirmDeletion = (confirm: boolean): void =>
    setDeletionTarget(confirm ? deletionScope : undefined)
  const [confirmRegeneration, setConfirmRegeneration] = useState(false)
  const deleteTriggerRef = useRef<HTMLButtonElement>(null)
  const cancelDeletionRef = useRef<HTMLButtonElement>(null)
  const wasDeleting = useRef(false)
  useLayoutEffect(() => {
    if (confirmDeletion) cancelDeletionRef.current?.focus()
    else if (wasDeleting.current) deleteTriggerRef.current?.focus()
    wasDeleting.current = confirmDeletion
  }, [confirmDeletion])
  const confirmationDescriptionId = useId()
  const languageHintId = useId()
  const modeDescriptionId = useId()
  const status = statuses[mode] ?? {}
  const statusLoaded = statuses[mode] !== undefined
  const [localModel, setModel] = useState<{ snapshot: LocalModelSnapshot; identity?: string }>()
  const model =
    (status.narration && status.narration.kind !== 'local') ||
    localModel?.identity !== localVoiceId(status)
      ? undefined
      : localModel?.snapshot
  const speechRevision =
    status.narration?.kind === 'external' ? status.narration.revision : undefined

  const [pending, setPending] = useState(false)
  const installing = Boolean(status.narrationDownload)
  const [errors, setErrors] = useState<Partial<Record<ResearchFilmMode, string>>>({})
  const [readErrors, setReadErrors] = useState<Partial<Record<ResearchFilmMode, string>>>({})
  const setError = (next: string | undefined): void =>
    setErrors((current) => ({ ...current, [mode]: next }))
  const triggerRef = useRef<HTMLSpanElement>(null)
  const regenerateRef = useRef<HTMLButtonElement>(null)
  const cancelRegenerationRef = useRef<HTMLButtonElement>(null)
  const wasRegenerating = useRef(false)
  useLayoutEffect(() => {
    if (confirmRegeneration) cancelRegenerationRef.current?.focus()
    else if (wasRegenerating.current) regenerateRef.current?.focus()
    wasRegenerating.current = confirmRegeneration
  }, [confirmRegeneration])
  const settingsAfterClose = useRef(false)
  const statusVersion = useRef<Record<ResearchFilmMode, number>>({
    'research-explanation': 0,
    'operation-replay': 0,
    'scene-video': 0
  })
  const live = useRef(true)
  const resetFilmScope = (): void => {
    for (const candidate of filmModes) statusVersion.current[candidate]++
    setStatuses({})
    setErrors({})
    setReadErrors({})
    setModel(undefined)
    setCheckedReadiness(undefined)
  }
  const setStatus = (next: ResearchVideoPresentationStatus): void => {
    statusVersion.current[mode]++
    setReadErrors((current) =>
      current[mode] === undefined ? current : { ...current, [mode]: undefined }
    )
    setStatuses((current) => ({ ...current, [mode]: next }))
  }
  const busy =
    status.progress && !['completed', 'failed', 'cancelled'].includes(status.progress.phase)
  const playableResult = busy || installing || pending ? undefined : status.result
  const duration = Math.max(0, Math.round(playableResult?.duration ?? 0))
  const blockMessages = {
    unavailable: t('This session is unavailable.'),
    empty: t('Add conversation content before generating.'),
    'awaiting-reply': t('Wait for a completed response before generating.'),
    busy: t('Wait for the current response to finish before generating.')
  }
  const preflightMessages: Record<string, string> = {
    [SPEECH_UNAVAILABLE]: t('Check the speech service and API key in Settings.'),
    [SPEECH_CHANGED]: t('Narration settings changed. Check your selection and start again.'),
    [RESEARCH_FILM_SCENE_REQUIRED]: t('This branch needs a film-ready 3D scene.'),
    [RESEARCH_FILM_BUSY_MESSAGE]: t('Another film is being generated. Wait for it to finish.'),
    [missingModel]: t('Select a model in Settings before generating a research film.'),
    'The selected provider credentials are unavailable. Check them in Settings.': t(
      'The selected provider credentials are unavailable. Check them in Settings.'
    ),
    'The selected model is unavailable. Select another model in Settings.': t(
      'The selected model is unavailable. Select another model in Settings.'
    ),
    "This provider isn't compatible with the active agent framework.": t(
      "This provider isn't compatible with the active agent framework."
    ),
    'The selected model input limit cannot fit the research film instructions. Select a model with a larger input limit.':
      t(
        'The selected model input limit cannot fit the research film instructions. Select a model with a larger input limit.'
      ),
    [missingRuntime]: t(
      'Set up the selected agent runtime in Settings before generating a research film.'
    ),
    'Check the selected model and credentials in Settings before generating a research film.': t(
      'Check the selected model and credentials in Settings before generating a research film.'
    )
  }
  const filmErrors: Record<string, string> = {
    [FILM_LANGUAGE_ERROR]: t(
      'The narration or subtitles do not match the selected language. Try again.'
    ),
    [SPEECH_UNAVAILABLE]: preflightMessages[SPEECH_UNAVAILABLE],
    [SPEECH_CHANGED]: preflightMessages[SPEECH_CHANGED],
    [SPEECH_FORMAT]: t('The speech service did not return usable WAV audio.'),
    [SPEECH_FAILURE]: t(
      'Speech synthesis failed. Check the service before retrying. Retries may incur charges.'
    ),
    [RESEARCH_FILM_CHINESE_CAPTION_REQUIRED]: t(
      'The draft is missing Chinese subtitles. Try generating the film again.'
    ),
    [RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED]: t(
      'Research films require English captions and narration for the audio track. Add an English translation for the Chinese caption and try again.'
    ),
    [RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE]: t('Model request timed out. Try again.'),
    'Research film readiness check timed out. Try again.': t(
      'Generation preparation timed out. Try again.'
    ),
    'Research film model setup timed out. Try again.': t('Model setup timed out. Try again.'),
    [RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE]: t(
      'The model reached its output limit. Increase the limit or select another model.'
    ),
    'Research film generation stopped before completing (cancelled). Try again or select another model.':
      t('The model stopped before completing this step. Try again.'),
    'Restricted inference was cancelled.': t(
      'The model stopped before completing this step. Try again.'
    ),
    'Research film generation stopped before completing (refusal). Try again or select another model.':
      t('The model declined to generate this content.'),
    'Film is still waiting for the disk. Try again after the disk responds.': t(
      'Waiting for storage. Try again after it responds.'
    ),
    [RESEARCH_VIDEO_PLAYER_SIZE_ERROR]: t(
      'The film exceeds 200 MiB. Shorten it or use smaller media.'
    ),
    'Shorten the film to fit the narration audio limit.': t(
      'Shorten the film to fit the narration audio limit.'
    ),
    'The model returned no research film content. Try again or select another model.': t(
      'The model returned no film content.'
    ),
    'Research film generation stopped before completing (max_turn_requests). Try again or select another model.':
      t('The model reached a generation limit before completing this step.'),
    'Narration installation did not finish. Retry to continue.': t(
      'Narration installation did not finish. Retry to continue.'
    )
  }
  const failure = status.sourceChanged ? undefined : errors[mode] || status.error
  const statusReadFailure = !failure && readErrors[mode]
  const preflight =
    status.preflightError ??
    (status.narration?.kind === 'unavailable' ? SPEECH_UNAVAILABLE : undefined)
  const knownPreflight = preflight && Object.hasOwn(preflightMessages, preflight)
  const ownRunningFilm =
    status.blockingSession?.projectId === projectId &&
    status.blockingSession.sessionId === sessionId
  const blocked = status.generationBlock
    ? blockMessages[status.generationBlock]
    : ownRunningFilm
      ? t('Research film in progress')
      : preflight && (knownPreflight ? preflightMessages[preflight] : t('Research video failed'))
  const diagnostic = blocked
    ? !busy && !status.generationBlock && !knownPreflight && preflight
    : failure || statusReadFailure
  const providerFailure = failure && !blocked ? status.providerFailure : undefined
  const modelFailureTitle =
    providerFailure?.phase === 'screenplay'
      ? providerFailure.purpose === 'visual-repair'
        ? t('The model failed while revising the script after visual review.')
        : t('The model failed while writing the film script.')
      : undefined
  const providerHint = providerFailure?.modelUnavailable
    ? t('The selected model is unavailable. Select another model in Settings.')
    : providerFailure?.category === 'auth'
      ? t('Check the model provider API key or credentials, then retry.')
      : providerFailure?.category === 'quota'
        ? t('Check the model provider plan, quota or account balance, then retry.')
        : undefined
  const animationFailure = failure && !blocked ? status.animationFailure : undefined
  const animationDetail = animationFailure
    ? animationFailure.role === 'shared'
      ? t('Shared animation {{file}} could not be compiled ({{completed}}/{{total}} complete).', {
          file: animationFailure.animationFile,
          completed: animationFailure.completed,
          total: animationFailure.total
        })
      : t('Scene animation {{file}} could not be compiled ({{completed}}/{{total}} complete).', {
          file: animationFailure.animationFile,
          completed: animationFailure.completed,
          total: animationFailure.total
        })
    : undefined
  const diagnosticDetail = [modelFailureTitle, providerHint, animationDetail, diagnostic]
    .filter(Boolean)
    .join('\n')
  const needsScene = !status.generationBlock && preflight === RESEARCH_FILM_SCENE_REQUIRED
  const showGenerationAction =
    !needsScene &&
    (Boolean(status.result || status.canResume) ||
      (!blocked && (!model || narrationReady(model, status.languagePlan?.spoken))))
  const formatLanguageHint = (
    plan: NonNullable<ResearchVideoPresentationStatus['languagePlan']>
  ): string => {
    const language = filmLanguageName(plan.spoken, t)
    return plan.auxiliary
      ? t('Narration: {{language}} · Bilingual subtitles: {{captions}}', {
          language,
          captions: `${filmLanguageName(plan.auxiliary, t)} / ${language}`
        })
      : t('Narration: {{language}}', { language })
  }
  const generationLanguageHint =
    blocked || !status.languagePlan
      ? undefined
      : formatLanguageHint({ spoken: status.languagePlan.spoken })
  const resumeLanguageHint =
    status.canResume &&
    !status.generationBlock &&
    !status.publishOriginal &&
    status.resumeLanguagePlan
      ? formatLanguageHint(status.resumeLanguagePlan)
      : undefined
  // Regeneration has a separate confirmation. Its plan may differ from the playable film.
  const actionLanguageHint = status.canResume
    ? resumeLanguageHint
    : status.result
      ? undefined
      : generationLanguageHint
  const modelSettingsAvailable =
    !needsScene &&
    !status.generationBlock &&
    preflight &&
    preflight !== missingRuntime &&
    preflight !== RESEARCH_FILM_BUSY_MESSAGE &&
    knownPreflight
  const blockingSession =
    !status.generationBlock && !ownRunningFilm && preflight === RESEARCH_FILM_BUSY_MESSAGE
      ? status.blockingSession
      : undefined
  const loadingTrigger =
    !statusLoaded ||
    (preferSavedFilm &&
      !selectedMode &&
      !status.result &&
      filmModes.some((candidate) => statuses[candidate] === undefined))
  const triggerState: ResearchVideoTriggerState = {
    label: loadingTrigger
      ? t('Loading…')
      : busy || installing || pending
        ? t('View generation progress')
        : status.result
          ? t('View research film')
          : t('Generate research film'),
    disabledReason: loadingTrigger ? t('Loading…') : undefined
  }
  const renderSettingsButton = (label?: string): React.JSX.Element => (
    <button
      type="button"
      className="cursor-pointer rounded-sm text-left text-primary underline underline-offset-2 focus-visible:outline-ring"
      onClick={() => {
        settingsAfterClose.current = true
        setOpen(false)
      }}
    >
      {label}
    </button>
  )
  const remote = isRemoteWebSurface()
  const [remoteFilm, setRemoteFilm] = useState<{
    film: ResearchVideoPresentation
    scope: ResearchVideoPresentationRequest
  }>()
  const filmAvailable = Boolean(window.api?.researchVideo?.start)
  const wasInstalling = useEffectEvent((target: ResearchFilmMode) => mode === target && installing)
  const watching = Object.values(statuses).some(filmInProgress)
  const pollingDelay = useEffectEvent((next: ResearchVideoPresentationStatus): number =>
    filmInProgress(next) ? 750 : open ? 5_000 : 30_000
  )
  const followRunningFilm = useEffectEvent((next: ResearchVideoPresentationStatus): boolean => {
    const target = next.blockingSession
    if (!open || target?.projectId !== projectId || target.sessionId !== sessionId) return false
    setMode(target.mode ?? 'research-explanation')
    if (target.branchId === viewedBranchId) return false
    resetFilmScope()
    setViewedFilm(target)
    return true
  })
  const shouldPoll = filmAvailable && (pollWhenIdle || open || watching || pending)
  useEffect(() => {
    if (!shouldPoll) return
    live.current = true
    let subscribed = true
    // Each mode can settle independently. A slow read for one film does not block the other.
    const stopPolling = filmModes.map((target) => {
      let timer: ReturnType<typeof setTimeout>
      let failures = 0
      const targetRequest = filmRequest(projectId, sessionId, viewedBranchId, target)
      const poll = async (): Promise<void> => {
        const version = statusVersion.current[target]
        let delay = 750
        try {
          const next = await readFilmStatus(targetRequest)
          failures = 0
          delay = pollingDelay(next)
          const refreshedModel =
            subscribed &&
            !remote &&
            (!next.narration || next.narration.kind === 'local') &&
            wasInstalling(target) &&
            !next.narrationDownload
              ? await window.api.localModels.getSnapshot(narrationCapability(next))
              : undefined
          if (subscribed && version === statusVersion.current[target] && !followRunningFilm(next)) {
            setReadErrors((current) =>
              current[target] === undefined ? current : { ...current, [target]: undefined }
            )
            if (refreshedModel) setModel({ snapshot: refreshedModel, identity: localVoiceId(next) })
            setStatuses((current) => ({ ...current, [target]: next }))
          }
        } catch (error) {
          delay = Math.min(30_000, 5_000 * 2 ** Math.min(failures++, 3))
          if (subscribed && version === statusVersion.current[target]) {
            setReadErrors((current) => ({
              ...current,
              [target]: error instanceof Error ? error.message : String(error)
            }))
            setStatuses((current) =>
              current[target] === undefined ? { ...current, [target]: {} } : current
            )
          }
        }
        if (subscribed) timer = setTimeout(() => void poll(), delay)
      }
      void poll()
      return () => clearTimeout(timer)
    })
    return () => {
      live.current = false
      subscribed = false
      stopPolling.forEach((stop) => stop())
    }
  }, [projectId, sessionId, viewedBranchId, shouldPoll, open, watching, remote])
  const checkSelectedReadiness = useEffectEvent(() => {
    let current = true
    const version = ++statusVersion.current[mode]
    void readFilmStatus(request, true)
      .then((next) => {
        if (current && version === statusVersion.current[mode] && !followRunningFilm(next)) {
          setStatus(next)
          setError(undefined)
        }
      })
      .catch((error: unknown) => {
        if (current && version === statusVersion.current[mode])
          setReadErrors((previous) => ({
            ...previous,
            [mode]: error instanceof Error ? error.message : String(error)
          }))
      })
      .finally(() => {
        if (current) setCheckedReadiness(readinessScope)
      })
    return () => {
      current = false
    }
  })
  useEffect(() => {
    if (open && filmAvailable) return checkSelectedReadiness()
    return undefined
  }, [open, filmAvailable, viewedBranchId, mode])
  const selectMode = (next: ResearchFilmMode): void => {
    if (next === mode) return
    wasDeleting.current = false
    wasRegenerating.current = false
    setConfirmDeletion(false)
    setConfirmRegeneration(false)
    setModel(undefined)
    setCheckedReadiness(undefined)
    setMode(next)
  }
  const generate = async (regenerate = false, resume = false): Promise<void> => {
    if (pending || busy || installing) {
      setOpen(true)
      return
    }
    setOpen(true)
    setPending(true)
    setError(undefined)
    try {
      const current = await readFilmStatus(request, !resume).catch((caught: unknown) => {
        if (live.current)
          setReadErrors((previous) => ({
            ...previous,
            [mode]: caught instanceof Error ? caught.message : String(caught)
          }))
        return undefined
      })
      if (!live.current || !current) return
      setStatus(current)
      if (
        current.narrationDownload ||
        (current.result && !current.canResume && !regenerate && !resume)
      )
        return
      if (current.generationBlock || (!resume && current.preflightError)) return
      if (
        current.progress &&
        !['completed', 'failed', 'cancelled'].includes(current.progress.phase)
      )
        return
      const revision =
        current.narration?.kind === 'external' ? current.narration.revision : undefined
      if (
        revision !== speechRevision ||
        (statusLoaded && localVoiceId(current) !== localVoiceId(status))
      ) {
        setError(SPEECH_CHANGED)
        return
      }
      const startRequest = revision
        ? { ...request, expectedNarrationRevision: revision }
        : localVoiceId(current)
          ? { ...request, expectedLocalVoice: localVoiceId(current) }
          : request
      // The owner can publish a complete checkpoint without loading the narration model.
      if (resume) {
        if (current.canResume)
          setStatus(await window.api.researchVideo.start({ ...startRequest, resume: true }))
        return
      }
      if (current.narration?.kind === 'unavailable') return
      if (remote || revision) {
        if (!current.canResume || regenerate)
          setStatus(await window.api.researchVideo.start(startRequest))
        return
      }
      const snapshot = await window.api.localModels.getSnapshot(narrationCapability(current))
      if (!live.current) return
      setModel({ snapshot, identity: localVoiceId(current) })
      if (current.canResume && !regenerate) return
      if (narrationReady(snapshot, current.languagePlan?.spoken))
        setStatus(await window.api.researchVideo.start(startRequest))
    } catch (caught) {
      if (live.current) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (live.current) setPending(false)
    }
  }
  const install = async (): Promise<void> => {
    if (blocked) return
    setPending(true)
    setError(undefined)
    try {
      const next = await window.api.researchVideo.start({
        ...request,
        installNarration: true,
        ...(localVoiceId(status) && { expectedLocalVoice: localVoiceId(status) }),
        ...(status.canResume ? { resume: true } : {})
      })
      if (live.current) {
        setStatus(next)
      }
    } catch (caught) {
      if (live.current) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (live.current) setPending(false)
    }
  }
  const cancel = async (): Promise<void> => {
    setPending(true)
    try {
      await window.api.researchVideo.cancel(request)
      if (live.current) {
        setStatus(await readFilmStatus(request))
      }
    } catch (caught) {
      if (live.current) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (live.current) setPending(false)
    }
  }
  const remove = async (): Promise<void> => {
    if (pending || busy || installing) return
    setPending(true)
    setError(undefined)
    try {
      const result = status.result
      const next = await window.api.researchVideo.remove(request)
      if (!live.current) return
      if (result)
        usePreviewWorkbenchStore.getState().removeItem(`research-video-${result.id}-player`)
      setStatus(next)
      setConfirmDeletion(false)
      setOpen(false)
    } catch (caught) {
      if (live.current) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (live.current) setPending(false)
    }
  }
  const preview = (result: ResearchVideoPresentation): void => {
    if (remote) {
      setRemoteFilm({ film: result, scope: request })
      return
    }
    if (!result.playerPath) return
    usePreviewWorkbenchStore.getState().upsertAndActivateItem({
      id: `research-video-${result.id}-player`,
      type: 'file',
      source: 'local',
      projectId,
      sessionId,
      path: result.playerPath,
      researchFilmDuration: result.duration,
      name: researchVideoFilename(result.title, 'html'),
      title: result.title,
      format: 'html'
    })
    setConfirmRegeneration(false)
    setOpen(false)
  }
  const openDialog = (): void => {
    setCheckedReadiness(undefined)
    setMode(mode)
    setOpen(true)
  }
  const visibleFilmId = filmAvailable && open ? playableResult?.id : undefined
  useEffect(() => {
    if (!visibleFilmId) return
    const id = researchFilmReadyNotificationId(projectId, sessionId, visibleFilmId)
    runNotificationTask(() => useNotificationInboxStore.getState().markRead([id]))
  }, [projectId, sessionId, visibleFilmId])

  if (!filmAvailable) return renderTrigger ? <>{renderTrigger(undefined, triggerState)}</> : null
  return (
    <>
      <span ref={triggerRef} className="contents">
        {renderTrigger ? (
          renderTrigger(openDialog, triggerState)
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || Boolean(triggerState.disabledReason)}
            title={triggerState.disabledReason}
            onClick={openDialog}
          >
            {loadingTrigger || busy || installing ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Video className="size-4" aria-hidden="true" />
            )}
            {triggerState.label}
          </Button>
        )}
      </span>
      {open && (
        <WorkflowDialogFrame
          title={t('Research film')}
          stage={statusLoaded ? mode : 'loading'}
          descriptionClassName="truncate"
          busy={false}
          onClose={() => {
            setConfirmRegeneration(false)
            setConfirmDeletion(false)
            setOpen(false)
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (viewedFilm) {
              resetFilmScope()
              setViewedFilm(undefined)
            }
            triggerRef.current?.querySelector('button')?.focus()
            onDismiss?.()
            if (settingsAfterClose.current) {
              useSettingsStore.getState().openSettingsToPanel('model')
              settingsAfterClose.current = false
            }
          }}
          // Let the panel reveal the full layout without shrinking the scroll area mid-transition.
          className="w-[min(720px,calc(100vw-2rem))] *:h-auto *:flex-none"
          footer={
            !statusLoaded ? (
              !diagnostic && (
                <footer className={dialogFooterClassName}>
                  <span
                    role="status"
                    className="inline-flex min-h-8 items-center gap-2 text-sm text-muted-foreground"
                  >
                    <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                    {t('Loading…')}
                  </span>
                </footer>
              )
            ) : (
              <footer className={`${dialogFooterClassName} justify-between gap-2`}>
                {busy || installing ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => void cancel()}
                    >
                      {t('Cancel')}
                    </Button>
                    <Button size="sm" onClick={() => setOpen(false)}>
                      {t('Run in background')}
                    </Button>
                  </>
                ) : confirmDeletion ? (
                  <div
                    className="w-full space-y-3"
                    role="group"
                    aria-label={t('Delete research film?')}
                  >
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {t(
                        'Delete this branch’s film and local generation files? Conversation content and separately saved files will be kept.'
                      )}
                    </p>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        ref={cancelDeletionRef}
                        variant="ghost"
                        disabled={pending}
                        onClick={() => setConfirmDeletion(false)}
                      >
                        {t('Cancel')}
                      </Button>
                      <Button
                        variant="destructive"
                        disabled={pending}
                        onClick={() => void remove()}
                      >
                        {pending && <Loader2 className="animate-spin" aria-hidden="true" />}
                        {t('Delete research film')}
                      </Button>
                    </div>
                  </div>
                ) : confirmRegeneration ? (
                  <div
                    className="w-full space-y-3"
                    role="group"
                    aria-label={t('Generate again?')}
                    aria-describedby={confirmationDescriptionId}
                  >
                    <p
                      id={confirmationDescriptionId}
                      className="text-sm leading-relaxed text-muted-foreground"
                    >
                      {t('Generating a new film may take several minutes. Continue?')}
                    </p>
                    {generationLanguageHint && (
                      <p
                        id={languageHintId}
                        className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        {generationLanguageHint}
                      </p>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        ref={cancelRegenerationRef}
                        variant="ghost"
                        onClick={() => setConfirmRegeneration(false)}
                      >
                        {t('Cancel')}
                      </Button>
                      <Button
                        aria-describedby={generationLanguageHint ? languageHintId : undefined}
                        disabled={pending || checkingReadiness || Boolean(blocked)}
                        onClick={() => {
                          setConfirmRegeneration(false)
                          void generate(true)
                        }}
                      >
                        {t('Start generation')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    {showGenerationAction && actionLanguageHint && (
                      <p
                        id={languageHintId}
                        className="basis-full text-right text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        {actionLanguageHint}
                      </p>
                    )}
                    {needsScene && (
                      <Button
                        className="ml-auto"
                        size="sm"
                        onClick={() =>
                          useNavigationStore
                            .getState()
                            .openSession(projectId, sessionId, 'user', () => setOpen(false))
                        }
                      >
                        {t('Go to conversation')}
                      </Button>
                    )}
                    {showGenerationAction && (
                      <Button
                        ref={regenerateRef}
                        aria-describedby={
                          !status.canResume && actionLanguageHint ? languageHintId : undefined
                        }
                        variant={status.canResume || status.result ? 'ghost' : 'default'}
                        size="sm"
                        disabled={pending || checkingReadiness || Boolean(blocked)}
                        title={blocked}
                        className="ml-auto"
                        onClick={() =>
                          status.canResume || status.result
                            ? setConfirmRegeneration(true)
                            : void generate()
                        }
                      >
                        {pending || checkingReadiness ? (
                          <Loader2 className="animate-spin" aria-hidden="true" />
                        ) : (
                          <RotateCcw aria-hidden="true" />
                        )}
                        {status.canResume || status.result
                          ? t('Generate again')
                          : failure ||
                              status.progress?.phase === 'failed' ||
                              status.progress?.phase === 'cancelled'
                            ? t('Retry', { context: 'step' })
                            : t('Start generation')}
                      </Button>
                    )}
                    {!needsScene && status.canResume && (
                      <Button
                        size="sm"
                        aria-describedby={resumeLanguageHint ? languageHintId : undefined}
                        disabled={pending || Boolean(status.generationBlock)}
                        onClick={() => void generate(false, true)}
                      >
                        {t('Resume generation')}
                      </Button>
                    )}
                    {status.result && !remote && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            ref={deleteTriggerRef}
                            variant="ghost"
                            size="sm"
                            aria-label={t('More actions')}
                            disabled={pending}
                          >
                            <MoreHorizontal aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onSelect={() => {
                              setConfirmRegeneration(false)
                              setConfirmDeletion(true)
                            }}
                          >
                            <Trash2 aria-hidden="true" />
                            {t('Delete research film')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </>
                )}
              </footer>
            )
          }
        >
          <div className={`${dialogBodyClassName} min-h-0 overflow-y-auto`} data-workflow-body>
            <div className="space-y-4" data-workflow-content>
              <div className="grid gap-3 sm:grid-cols-3" role="group" aria-label={t('Film mode')}>
                {filmModes.map((value) => {
                  const isExplanation = value === 'research-explanation'
                  const isReplay = value === 'operation-replay'
                  const label = isExplanation
                    ? t('Research explanation')
                    : isReplay
                      ? t('Operation replay')
                      : t('Scene video')
                  const description = isExplanation
                    ? t('Explains the research question, methods, and findings with visuals.')
                    : isReplay
                      ? t('Replays the conversation, actions, and results in order.')
                      : t(
                          'First use the 3d-assets skill in this branch to create a film-ready 3D scene.'
                        )
                  const Icon = isExplanation ? BookOpen : isReplay ? ListVideo : Box
                  const descriptionId = `${modeDescriptionId}-${value}`
                  return (
                    <button
                      key={value}
                      type="button"
                      disabled={pending || Boolean(busy || installing)}
                      aria-pressed={value === mode}
                      aria-label={label}
                      aria-describedby={descriptionId}
                      className={`flex min-w-0 flex-col gap-2 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60 ${value === mode ? 'border-primary bg-primary/5 text-primary' : 'border-border hover:bg-muted'}`}
                      onClick={() => selectMode(value)}
                    >
                      <FilmModeIllustration mode={value} />
                      <span className="flex items-start gap-1.5 text-sm leading-snug font-medium [overflow-wrap:anywhere]">
                        <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                        {label}
                      </span>
                      <span
                        id={descriptionId}
                        className="text-xs leading-relaxed text-muted-foreground"
                      >
                        {description}
                      </span>
                    </button>
                  )
                })}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(
                  'Generating a film uses your token quota, and its quality depends on the model you select.'
                )}
              </p>
              {status.narration?.kind === 'external' && (
                <p className="text-xs text-muted-foreground break-words">
                  {t('Narration will be sent to {{service}}. Charges may apply.', {
                    service: status.narration.label
                  })}
                </p>
              )}
              {status.narrationChanged && (
                <p role="status" className="text-sm text-muted-foreground">
                  {preflightMessages[SPEECH_CHANGED]}
                </p>
              )}
              {status.publishOriginal && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('Resuming publishes the original audio. Generate again to change the voice.')}
                </p>
              )}
              {blocked && !busy && !diagnostic && (
                <Alert
                  level="warning"
                  variant="inline"
                  actions={{
                    primary: blockingSession && {
                      label: t('Go to conversation'),
                      onClick: () => {
                        useNavigationStore
                          .getState()
                          .openSession(
                            blockingSession.projectId,
                            blockingSession.sessionId,
                            'user',
                            () => setOpen(false)
                          )
                      }
                    }
                  }}
                  title={needsScene ? blocked : undefined}
                  description={
                    needsScene ? (
                      <SceneSkillPrompt projectId={projectId} />
                    ) : modelSettingsAvailable && status.preflightError === missingModel ? (
                      <Trans
                        i18nKey="<chooseModel>Select a model</chooseModel> in Settings before generating a research film."
                        components={{ chooseModel: renderSettingsButton() }}
                      />
                    ) : modelSettingsAvailable ? (
                      renderSettingsButton(blocked)
                    ) : (
                      blocked
                    )
                  }
                />
              )}
              {diagnostic && (
                <FilmErrorNotice
                  key={diagnosticDetail}
                  detail={diagnosticDetail}
                  hint={providerHint}
                  summary={
                    statusReadFailure && diagnostic === statusReadFailure
                      ? t('Could not retrieve generation status.')
                      : (modelFailureTitle ??
                        (Object.hasOwn(filmErrors, diagnostic)
                          ? filmErrors[diagnostic]
                          : t('Research video failed')))
                  }
                />
              )}
              {((!remote &&
                (failure === SPEECH_FAILURE ||
                  failure === SPEECH_FORMAT ||
                  failure === SPEECH_UNAVAILABLE)) ||
                providerFailure?.modelUnavailable ||
                diagnostic === RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE) &&
                renderSettingsButton(t('Open model settings'))}
              {status.sourceChanged && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('The conversation has changed. Start generation to use the latest source.')}
                </p>
              )}
              {playableResult && (
                <section className="space-y-4" aria-label={t('Research film ready')}>
                  <div className="space-y-2">
                    <h3 className="text-lg font-medium leading-snug text-foreground">
                      {playableResult.title}
                    </h3>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5 tabular-nums">
                        <Clock3 className="size-3.5" aria-hidden="true" />
                        {Math.floor(duration / 60)}:{String(duration % 60).padStart(2, '0')}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <AudioLines className="size-3.5" aria-hidden="true" />
                        {playableResult.languagePlan
                          ? formatLanguageHint(playableResult.languagePlan)
                          : t('English narration')}
                      </span>
                      {playableResult.scriptScore !== undefined && (
                        <span>
                          {t('Narration rubric {{score}}/9', { score: playableResult.scriptScore })}
                        </span>
                      )}
                    </div>
                    {playableResult.subtitleFallback && (
                      <p role="status" className="text-xs text-muted-foreground">
                        {t(
                          'The translation was incomplete. Subtitles are available only in the narration language.'
                        )}
                      </p>
                    )}
                    {playableResult.visualIssueCount !== undefined && (
                      <Alert
                        variant="inline"
                        level="warning"
                        description={t('Some labels or graphics may overlap or be cut off.')}
                      />
                    )}
                    {playableResult.sessionAppMode && (
                      <p className="text-xs text-muted-foreground">
                        {playableResult.sessionAppMode === 'live'
                          ? t('Includes the session app in motion.')
                          : t('Uses a drawn illustration of the session app.')}
                      </p>
                    )}
                  </div>
                  <Button
                    className="min-h-10 w-full whitespace-normal"
                    onClick={() => preview(playableResult)}
                  >
                    <Play className="size-4" aria-hidden="true" />
                    {t('Play research film')}
                  </Button>
                </section>
              )}
              {pending && !busy && !installing && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t('Preparing research materials…')}
                </p>
              )}
              {status.narrationDownload ? (
                <DownloadProgressLine
                  progress={localModelDownloadProgress(status.narrationDownload)}
                />
              ) : (
                status.progress &&
                (!status.result || status.progress.phase !== 'completed') && (
                  <ResearchVideoProgressLine
                    progress={status.progress}
                    filmStep={status.filmStep}
                  />
                )
              )}
              {model &&
                !narrationReady(model, status.languagePlan?.spoken) &&
                !installing &&
                !busy &&
                !blocked && (
                  <Alert
                    level="info"
                    variant="inline"
                    description={t(
                      'Install the local Kokoro model ({{size}} MiB) to generate this film. It can be reused for future films.',
                      { size: (model.downloadBytes / 1024 / 1024).toFixed(1) }
                    )}
                    actions={{
                      primary: {
                        label: t('Install and generate'),
                        onClick: () => void install(),
                        loading: pending
                      }
                    }}
                  >
                    {!status.canResume && generationLanguageHint && (
                      <p className="text-xs text-muted-foreground">{generationLanguageHint}</p>
                    )}
                  </Alert>
                )}
            </div>
          </div>
        </WorkflowDialogFrame>
      )}
      {open && remoteFilm && (
        <RemoteFilmPlayer
          film={remoteFilm.film}
          scope={remoteFilm.scope}
          onClose={() => setRemoteFilm(undefined)}
        />
      )}
    </>
  )
}
