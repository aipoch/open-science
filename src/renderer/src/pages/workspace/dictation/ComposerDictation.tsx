import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useStore } from 'zustand'
import { useWorkspaceComposerDrafts } from '../workspace-composer-drafts'
import { writeComposerDraft } from '../composer-draft-storage'
import type { DictationResult, DictationTarget } from './draft-delivery'
import { createRollingPreview } from './rolling-preview'
import { useTranslation } from 'react-i18next'
import { Loader2, Mic, Square, X } from 'lucide-react'
import { localModelErrorDescription } from '@/lib/local-model-error'
import { errorDetail } from '@/lib/error-detail'
import { isDesktopRenderer } from '@/lib/interface-scale'
import { useSettingsStore } from '@/stores/settings-store'
import {
  observeDictationInstall,
  pendingDictationInstallId,
  requestedDictationLanguage
} from '@/lib/dictation-language'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverPanel } from '@/components/ui/popover'
import { DownloadProgressLine } from '@/components/DownloadProgressLine'
import { Alert } from '@/components/ui/alert'
import {
  DICTATION_BUSY,
  DICTATION_TIMEOUT,
  localModelDownloadProgress,
  type LocalModelSnapshot
} from '../../../../../shared/local-models'
import type { DictationInsertion } from '../composer/ComposerEditor'
import { insertDictationText, type ComposerDoc } from '../composer/composer-doc'
import type { MicrophoneAccess } from '../../../../../shared/window-controls'
import {
  WEB_EVENT_CONNECTION_STATE_EVENT,
  type WebEventConnectionState
} from '../../../../../shared/web-event-connection'
import { captureDictation, MicrophoneDisconnected } from './capture'

const capability = 'speech-recognition'
const startCancelDelayMs = 250
const isReady = (model?: LocalModelSnapshot): boolean =>
  model?.availability === 'ready' && !model.updateAvailable && !model.error
type Phase = 'idle' | 'checking' | 'install' | 'permission' | 'recording' | 'transcribing'

type Feedback = {
  message: string
  action?: 'settings' | 'retry' | 'start'
  informational?: boolean
}

export function ComposerDictation({
  editor,
  doc,
  target,
  onBusyChange
}: {
  editor: RefObject<DictationInsertion | null>
  doc: ComposerDoc
  target?: DictationTarget
  onBusyChange: (busy: boolean) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const { dictation, draftsRef, versionsRef, deletedDraftKeysRef } = useWorkspaceComposerDrafts()
  const pending = useStore(dictation.pending, (rows) =>
    rows.find((row) => row.scope === target?.scope)
  )
  const [supported, setSupported] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [showStartCancel, setShowStartCancel] = useState(false)
  const [snapshot, setSnapshot] = useState<LocalModelSnapshot>()
  const [feedback, setFeedback] = useState<Feedback>()
  const [maskHost, setMaskHost] = useState<HTMLFormElement | null>(null)
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null)
  const showingBar = phase === 'recording' || phase === 'transcribing'
  const maskButton = useRef<HTMLButtonElement>(null)
  const masked = !!maskHost && showingBar
  useLayoutEffect(() => {
    if (masked) maskButton.current?.focus()
  }, [masked])
  const meter = useRef<SVGPathElement>(null)
  const active = useRef<AbortController | undefined>(undefined)
  const stop = useRef<(() => void) | undefined>(undefined)
  const leave = useRef<(() => boolean) | undefined>(undefined)
  const mic = useRef<HTMLButtonElement>(null)
  const api = window.api.localModels
  const desktop = isDesktopRenderer()
  useEffect(() => {
    let mounted = true
    const refresh = (): void => {
      void api
        .getSnapshot(capability)
        .then((model) => {
          if (mounted) setSupported(Boolean(model.recommendedRevision))
        })
        .catch(() => undefined)
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      mounted = false
    }
  }, [api])
  const nativeWindow = window.api.window
  const mac = desktop && window.api.platform === 'darwin'
  const permissionIssue = useCallback(
    (status: MicrophoneAccess): Feedback | undefined => {
      if (status === 'granted') return
      if (status === 'denied')
        return { message: t('Allow microphone access in System Settings.'), action: 'settings' }
      if (status === 'restricted') return { message: t('This Mac restricts microphone access.') }
      return { message: t('Could not start recording.'), action: 'retry' }
    },
    [t]
  )

  const showingSettings = feedback?.action === 'settings'
  useEffect(() => {
    if (!showingSettings) return
    let live = true
    const refresh = async (): Promise<void> => {
      try {
        const status = await nativeWindow.microphoneAccess!(false)
        if (!live || status === 'denied') return
        if (status === 'granted' || status === 'not-determined') {
          setFeedback((current) =>
            current?.action === 'settings'
              ? { message: t('Start dictation'), action: 'start' }
              : current
          )
        } else setFeedback(permissionIssue(status))
      } catch {
        // Keep the settings action available if the native query fails.
      }
    }
    window.addEventListener('focus', refresh)
    return () => {
      live = false
      window.removeEventListener('focus', refresh)
    }
  }, [showingSettings, nativeWindow, permissionIssue, t])
  const working = phase !== 'idle' && phase !== 'install'
  const starting = phase === 'checking' || phase === 'permission'
  const canCancelStart = starting && showStartCancel

  useLayoutEffect(() => {
    return () => {
      if (!leave.current?.()) active.current?.abort()
      leave.current = undefined
      stop.current = undefined
      active.current = undefined
      onBusyChange(false)
    }
  }, [onBusyChange])

  useEffect(() => {
    if (
      !target ||
      !pending ||
      pending.failed ||
      pending.manualOnly ||
      working ||
      target.hasLeft() ||
      !target.exists()
    )
      return
    if (
      dictation.epoch(target.draftKey) !== pending.epoch ||
      (versionsRef.current[target.draftKey] ?? 0) !== pending.version ||
      JSON.stringify(doc.nodes) !== JSON.stringify(pending.original.nodes)
    )
      return
    if (dictation.take(pending))
      target.changeDoc(insertDictationText(doc, pending.caret, pending.text), pending.caret)
  }, [target, pending, working, doc, versionsRef, dictation])
  useLayoutEffect(() => {
    if (!active.current) {
      setPhase('idle')
      setFeedback(undefined)
    }
  }, [doc])

  const cancel = useCallback((): void => {
    active.current?.abort()
    leave.current = undefined
    active.current = undefined
    stop.current = undefined
    onBusyChange(false)
    setPhase('idle')
    setFeedback(undefined)
    requestAnimationFrame(() => mic.current?.focus())
  }, [onBusyChange])
  useEffect(() => {
    if (!working) return
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      cancel()
    }
    window.addEventListener('keydown', escape, !desktop)
    return () => window.removeEventListener('keydown', escape, !desktop)
  }, [working, cancel, desktop])

  async function openSettings(): Promise<void> {
    let message: string
    try {
      await nativeWindow.openMicrophoneSettings!()
      message = t('If access is already enabled, quit and reopen the app.')
    } catch {
      message = t('Open System Settings → Privacy & Security → Microphone.')
    }
    setFeedback((current) => (current && current === feedback ? { ...current, message } : current))
  }

  async function activate(): Promise<void> {
    if (active.current) return
    const insert = editor.current?.capture()
    if (!insert) return
    const controller = new AbortController()
    const { signal } = controller
    const id = crypto.randomUUID()
    const interrupt = (): void => {
      insert.clear()
      void api.cancelTranscription!(id).catch(() => undefined)
    }
    let prepared = false
    let capturing = false
    let startTimer: ReturnType<typeof setTimeout> | undefined
    // Leave time for a full 60-second recording before the server reclaims an idle Web job.
    const startDeadline = Date.now() + 60_000
    const expireStart = (): void => {
      if (active.current !== controller || signal.aborted) return
      cancel()
      setFeedback({ message: t('Request timed out'), action: 'retry' })
    }
    const connectionChanged = (event: Event): void => {
      const { phase } = (event as CustomEvent<WebEventConnectionState>).detail
      if (
        (detached || active.current === controller) &&
        (phase === 'reconnecting' ||
          phase === 'reload-required' ||
          phase === 'authorization-required')
      ) {
        if (detached) controller.abort()
        else cancel()
      }
    }
    let rolling: ReturnType<typeof createRollingPreview> | undefined
    let detached = false
    let finalizing = false
    const version = target ? (versionsRef.current[target.draftKey] ?? 0) : 0
    const epoch = target ? dictation.epoch(target.draftKey) : undefined
    const originUnchanged = (): boolean =>
      !!target &&
      dictation.epoch(target.draftKey) === epoch &&
      (versionsRef.current[target.draftKey] ?? 0) === version
    const deliver = (text: string, failed = false, manualOnly = false): void => {
      if (!target || !epoch || !target.exists() || deletedDraftKeysRef.current.has(target.draftKey))
        return
      const row: DictationResult = {
        draftKey: target.draftKey,
        scope: target.scope,
        caret: insert.caret,
        original: doc,
        text,
        version,
        epoch,
        failed,
        manualOnly
      }
      const parked = draftsRef.current[target.draftKey]
      if (
        !failed &&
        !manualOnly &&
        target.hasLeft() &&
        parked &&
        target.matchesParked(parked) &&
        originUnchanged() &&
        JSON.stringify(parked.doc.nodes) === JSON.stringify(doc.nodes)
      ) {
        const updated = { ...parked, doc: insertDictationText(parked.doc, insert.caret, text) }
        dictation.parkedUndo.set(updated.doc, { before: parked.doc, caret: insert.caret })
        draftsRef.current[target.draftKey] = updated
        versionsRef.current[target.draftKey] = version + 1
        writeComposerDraft(target.projectId, target.draftKey, updated)
      } else dictation.pending.setState((rows) => [...rows, row], true)
    }
    leave.current = () => {
      if (!target?.hasLeft() || (!stop.current && !finalizing)) return false
      detached = true
      rolling?.stop()
      insert.clear()
      stop.current?.()
      return true
    }
    active.current = controller
    setFeedback(undefined)
    setShowStartCancel(false)
    setPhase('checking')
    const cancelHintTimer = setTimeout(() => {
      if (!signal.aborted) setShowStartCancel(true)
    }, startCancelDelayMs)
    try {
      if (!desktop) {
        window.addEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, connectionChanged)
        startTimer = setTimeout(expireStart, Math.max(0, startDeadline - Date.now()))
        const base = await api.getSnapshot(capability)
        signal.throwIfAborted()
        if (!isReady(base)) {
          setSnapshot(base)
          setPhase('install')
          return
        }
      }
      let selected = desktop ? requestedDictationLanguage() : ('auto' as const)
      if (selected !== 'auto') {
        const observedId = pendingDictationInstallId()
        const pack = await api.getSnapshot('speech-recognition-whisper')
        signal.throwIfAborted()
        observeDictationInstall(pack, observedId)
        selected = requestedDictationLanguage()
        if (selected !== 'auto' && !isReady(pack)) {
          setFeedback({
            message: pack.error
              ? localModelErrorDescription(t, pack.error)
              : t('Install the dictation language in Settings.')
          })
          return
        }
      }
      signal.throwIfAborted()
      onBusyChange(true)
      signal.addEventListener('abort', interrupt, { once: true })
      try {
        await api.prepareTranscription!(id, selected)
      } catch (error) {
        signal.throwIfAborted()
        const base = await api.getSnapshot(capability)
        signal.throwIfAborted()
        if (!isReady(base)) {
          setSnapshot(base)
          setPhase('install')
          return
        }
        if (selected !== 'auto') {
          const pack = await api.getSnapshot('speech-recognition-whisper')
          signal.throwIfAborted()
          if (!isReady(pack)) {
            setFeedback({
              message: pack.error
                ? localModelErrorDescription(t, pack.error)
                : t('Install the dictation language in Settings.')
            })
            return
          }
        }
        throw error
      }
      prepared = true
      signal.throwIfAborted()
      setPhase('permission')
      capturing = true
      if (mac) {
        const status = await nativeWindow.microphoneAccess!(true)
        signal.throwIfAborted()
        const issue = permissionIssue(status)
        if (issue) {
          setFeedback(issue)
          return
        }
      }
      const form = mic.current?.form ?? null
      setToolbar(mic.current?.closest<HTMLElement>('[data-composer-toolbar]') ?? null)
      const levels: number[] = []
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
      setMaskHost(desktop && selected === 'auto' ? null : form)
      if (desktop && selected === 'auto')
        rolling = createRollingPreview(
          (chunk) =>
            api.transcribe!(
              id,
              new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).toBase64(),
              selected,
              'preview'
            ),
          (text) => {
            if (!signal.aborted && !detached) insert.preview(text)
          },
          () => {
            if (!signal.aborted && !detached) {
              insert.clear()
              setMaskHost(form)
            }
          }
        )
      const pcm = await captureDictation(signal, {
        onReady: (finish) => {
          clearTimeout(cancelHintTimer)
          clearTimeout(startTimer)
          if (!desktop && Date.now() >= startDeadline) {
            expireStart()
            return
          }
          stop.current = () => {
            if (finalizing) return
            finalizing = true
            finish()
          }
          setPhase('recording')
        },
        onChunk: rolling?.append,
        onLevel: (level) => {
          const path = meter.current
          if (!path || reducedMotion?.matches) return
          levels.push(level)
          if (levels.length > 72) levels.shift()
          const width = path.ownerSVGElement?.clientWidth ?? 0
          const count = Math.floor(width / 7)
          const lines = []
          for (let i = 0; i < count; i++) {
            const age = Math.round(((count - 1 - i) * 71) / Math.max(1, count - 1))
            const amplitude = 8 * Math.sqrt(levels.at(-1 - age) ?? 0)
            lines.push(`M${4 + i * 7} ${12 - amplitude}v${2 * amplitude + 0.01}`)
          }
          path.setAttribute('d', lines.join(' '))
        }
      })
      signal.throwIfAborted()
      finalizing = true
      rolling?.stop()
      capturing = false
      if (!pcm.length) {
        if (!detached) setFeedback({ message: t('No speech detected'), informational: true })
        return
      }
      if (!detached) setPhase('transcribing')
      const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      const text = await api.transcribe!(id, bytes.toBase64(), selected)
      signal.throwIfAborted()
      prepared = false
      if (text.trim()) {
        if (detached || target?.hasLeft()) {
          deliver(text)
          return
        }
        // Remove the mask's inertness before restoring the saved selection and keyboard focus.
        flushSync(() => setMaskHost(null))
        signal.throwIfAborted()
        if ((target && !originUnchanged()) || !insert.commit(text)) deliver(text, false, true)
      } else if (!detached) setFeedback({ message: t('No speech detected'), informational: true })
    } catch (error) {
      if (detached) {
        if (!signal.aborted) deliver('', true)
        return
      }
      if (!signal.aborted) {
        const detail = errorDetail(error)
        let issue: Feedback
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          if (mac) {
            const status = await nativeWindow.microphoneAccess!(false).catch(
              () => 'unknown' as const
            )
            if (signal.aborted) return
            issue = permissionIssue(status) ?? {
              message: t('Could not start recording.'),
              action: 'retry'
            }
          } else
            issue = {
              message: desktop
                ? t('Microphone access was denied.')
                : t('Allow microphone access in your browser’s site settings, then try again.'),
              action: 'retry'
            }
        } else if (error instanceof MicrophoneDisconnected)
          issue = { message: t('Microphone disconnected.'), action: 'retry' }
        else if (error instanceof DOMException && error.name === 'NotFoundError')
          issue = { message: t('No microphone found.'), action: 'retry' }
        else if (error instanceof DOMException && error.name === 'NotReadableError')
          issue = {
            message: t('Microphone unavailable. Check the input device and try again.'),
            action: 'retry'
          }
        else if (detail?.endsWith(DICTATION_BUSY))
          issue = { message: t('Another dictation is in progress.') }
        else if (detail?.endsWith(DICTATION_TIMEOUT))
          issue = {
            message: t('Transcription timed out. Try a shorter recording.'),
            action: 'retry'
          }
        else
          issue = {
            message: capturing
              ? t('Could not start recording.')
              : t('Voice input failed. Try again.'),
            action: 'retry'
          }
        setFeedback(issue)
      }
    } finally {
      clearTimeout(cancelHintTimer)
      clearTimeout(startTimer)
      if (!desktop) window.removeEventListener(WEB_EVENT_CONNECTION_STATE_EVENT, connectionChanged)
      rolling?.stop()
      insert.clear()
      signal.removeEventListener('abort', interrupt)
      if (prepared && !signal.aborted) interrupt()
      if (active.current === controller) {
        leave.current = undefined
        active.current = undefined
        stop.current = undefined
        onBusyChange(false)
        setPhase((current) => (current === 'install' ? current : 'idle'))
      }
    }
  }

  useEffect(() => {
    if (phase !== 'install') return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async (): Promise<void> => {
      try {
        const next = await api.getSnapshot(capability)
        if (!live) return
        setSnapshot(next)
        if (isReady(next)) return
        timer = setTimeout(
          () => void poll(),
          !desktop && next.availability !== 'installing' ? 2500 : 650
        )
      } catch {
        if (live) {
          setPhase('idle')
          setFeedback({ message: localModelErrorDescription(t) })
        }
      }
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [phase, api, desktop, t])

  const installing = snapshot?.availability === 'installing'
  const ready = isReady(snapshot)
  const recordingBar = (
    <div
      data-dictation-bar=""
      className="absolute inset-x-0 bottom-0 z-10 flex h-8 items-center gap-3 rounded-full bg-bg-100 px-0.5 text-primary"
    >
      <Button
        ref={maskButton}
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 rounded-full text-muted-foreground"
        aria-label={t('Cancel')}
        title={t('Cancel')}
        onClick={cancel}
      >
        <X className="size-4" />
      </Button>
      <div className="relative flex min-w-0 flex-1 items-center justify-center">
        <svg
          aria-hidden="true"
          height="24"
          className={`w-full transition-opacity duration-150 motion-reduce:transition-none ${phase === 'recording' ? 'opacity-100' : 'opacity-0'}`}
        >
          <svg width="100%" height="2" y="11" className="text-muted-foreground/40">
            <line
              x2="100%"
              y1="1"
              y2="1"
              stroke="currentColor"
              strokeWidth="2"
              strokeDasharray="0.1 6.9"
              strokeDashoffset="3"
              strokeLinecap="round"
            />
          </svg>
          <path
            ref={meter}
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            fill="none"
            className="motion-reduce:hidden"
          />
        </svg>
        <span
          role="status"
          className={
            masked && phase === 'transcribing'
              ? 'absolute text-xs text-muted-foreground'
              : 'sr-only'
          }
        >
          {phase === 'recording' ? t('Recording…') : t('Transcribing…')}
        </span>
      </div>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-8 shrink-0 rounded-full bg-primary/10 text-primary disabled:opacity-100"
        disabled={phase !== 'recording'}
        aria-label={phase === 'recording' ? t('Stop dictation') : t('Transcribing…')}
        title={phase === 'recording' ? t('Stop dictation') : undefined}
        onClick={() => stop.current?.()}
      >
        {phase === 'recording' ? (
          <Square className="size-3 fill-current" />
        ) : (
          <Loader2 className="size-4 motion-safe:animate-spin" />
        )}
      </Button>
    </div>
  )
  if (!supported) return null
  return (
    <>
      {pending && !working && target && (
        <div className="flex max-w-full flex-wrap items-center gap-1">
          {pending.failed ? (
            <Alert level="warning" variant="inline" title={t('Voice input failed. Try again.')} />
          ) : (
            <>
              <span className="max-w-64 truncate" title={pending.text}>
                {pending.text}
              </span>
              <Button
                size="sm"
                type="button"
                onClick={() => {
                  if (target.hasLeft() || !target.exists() || !dictation.take(pending)) return
                  target.changeDoc(
                    insertDictationText(
                      doc,
                      { nodeIndex: doc.nodes.length, offset: 0 },
                      pending.text
                    )
                  )
                }}
              >
                {t('Insert dictation')}
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" type="button" onClick={() => dictation.take(pending)}>
            {t('Dismiss')}
          </Button>
        </div>
      )}
      <div className="relative flex size-8 shrink-0">
        <Popover
          open={phase === 'install' || Boolean(feedback)}
          onOpenChange={(open) => {
            if (!open) {
              setFeedback(undefined)
              setPhase('idle')
            }
          }}
        >
          <PopoverAnchor asChild>
            <Button
              ref={mic}
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 rounded-full data-[cancellable=true]:bg-muted"
              data-cancellable={canCancelStart}
              title={canCancelStart ? t('Cancel') : t('Voice input')}
              aria-label={canCancelStart ? t('Cancel') : t('Voice input')}
              aria-busy={starting && !canCancelStart ? true : undefined}
              aria-disabled={starting && !canCancelStart ? true : undefined}
              disabled={showingBar}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => {
                if (working) {
                  if (canCancelStart) cancel()
                } else if (phase === 'install' && !ready) cancel()
                else void activate()
              }}
            >
              {canCancelStart ? (
                <X aria-hidden="true" className="size-4" />
              ) : (
                <Mic aria-hidden="true" className="size-4" />
              )}
            </Button>
          </PopoverAnchor>
          <PopoverPanel
            align="end"
            side="bottom"
            sideOffset={4}
            alignOffset={-8}
            className="w-72"
            bodyClassName="space-y-3 p-4"
            aria-label={t('Offline voice input')}
            onInteractOutside={(event) => {
              if (mic.current?.contains(event.target as Node)) event.preventDefault()
            }}
            onEscapeKeyDown={() => mic.current?.focus()}
          >
            {feedback?.action === 'start' ? (
              <Button size="sm" onClick={() => void activate()}>
                {t('Start dictation')}
              </Button>
            ) : feedback && !feedback.informational ? (
              <Alert
                level="warning"
                variant="inline"
                role="alert"
                description={feedback.message}
                actions={{
                  primary:
                    feedback.action === 'settings'
                      ? {
                          label: t('Open System Settings'),
                          onClick: () => void openSettings()
                        }
                      : feedback.action === 'retry'
                        ? { label: t('Retry'), onClick: () => void activate() }
                        : undefined
                }}
              />
            ) : feedback ? (
              <p role="status" className="text-sm">
                {feedback.message}
              </p>
            ) : snapshot ? (
              <>
                {!ready && (
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold">
                      {installing
                        ? t('Downloading…')
                        : !desktop && snapshot.updateAvailable
                          ? t('Update available')
                          : t('Enable offline dictation')}
                    </h3>
                    {installing ? (
                      <DownloadProgressLine
                        progress={localModelDownloadProgress(snapshot)}
                        compact
                      />
                    ) : (
                      <p className="text-sm leading-snug text-muted-foreground">
                        {t('Dictate offline in Mandarin, English, Cantonese, Japanese and Korean.')}
                      </p>
                    )}
                  </div>
                )}
                {snapshot.error && (
                  <Alert
                    level="warning"
                    variant="inline"
                    description={localModelErrorDescription(t, snapshot.error)}
                  />
                )}
                <div className="flex justify-end gap-1.5">
                  {!ready && !installing && (
                    <Button variant="ghost" size="sm" onClick={cancel}>
                      {t('Later')}
                    </Button>
                  )}
                  {!desktop && !ready ? (
                    <Button
                      size="sm"
                      onClick={() => {
                        setPhase('idle')
                        mic.current?.focus()
                        useSettingsStore.getState().resumeSettingsRoute({
                          panel: 'model',
                          view: { kind: 'local-models' }
                        })
                      }}
                    >
                      {t('Open Settings')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant={installing ? 'ghost' : 'default'}
                      disabled={snapshot.error === 'incompatible' || snapshot.inUse}
                      onClick={() => {
                        if (ready) {
                          void activate()
                          return
                        }
                        void (installing ? api.cancel(capability) : api.install(capability)).catch(
                          () => {
                            setSnapshot((current) => current && { ...current, error: 'download' })
                          }
                        )
                      }}
                    >
                      {ready
                        ? t('Start dictation')
                        : installing
                          ? t('Cancel download')
                          : snapshot.error
                            ? t('Retry')
                            : snapshot.updateAvailable
                              ? t('Update')
                              : snapshot.hasFiles
                                ? t('Retry')
                                : t('Download {{size}} MiB', {
                                    size: Math.ceil(snapshot.downloadBytes / 1048576)
                                  })}
                    </Button>
                  )}
                </div>
              </>
            ) : null}
          </PopoverPanel>
        </Popover>
        {masked
          ? createPortal(
              <div
                data-dictation-mask=""
                className="absolute inset-0 z-20 rounded-[inherit] bg-background/85 backdrop-blur-[2px]"
              >
                <div className="absolute inset-x-3 bottom-2 h-8">{recordingBar}</div>
              </div>,
              maskHost
            )
          : showingBar && (toolbar ? createPortal(recordingBar, toolbar) : recordingBar)}
        <span role="status" className="sr-only">
          {phase === 'permission' ? t('Waiting for microphone access…') : ''}
        </span>
      </div>
    </>
  )
}
