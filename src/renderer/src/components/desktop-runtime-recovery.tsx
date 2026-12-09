import { desktopRecoveryLayer } from '@/components/ui/overlay-layer'
import { useEffect, useRef, useState } from 'react'
import { Unplug, LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import {
  useDesktopRuntimeRecoveryStore,
  waitForDesktopSessionRecovery,
  refreshDesktopRecoveryReaders
} from '@/stores/desktop-runtime-recovery-store'
import { useUpdateStore } from '@/stores/update-store'
import { useProjectStore } from '@/stores/project-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useSessionJobStore } from '@/stores/session-job-store'
import { flushComposerDrafts } from '@/pages/workspace/composer-draft-storage'
import { useSessionStore } from '@/stores/session-store'
import { useNavigationStore } from '@/stores/navigation-store'
import * as Dialog from '@/components/ui/dialog'
import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { Button } from '@/components/ui/button'

/** Keeps the application mounted: recovery must never discard editors or composer drafts. */
export function DesktopRuntimeRecovery({
  saveDiagnostics
}: {
  saveDiagnostics: (text: string) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const state = useDesktopRuntimeRecoveryStore()
  const updating = useUpdateStore((store) => store.status.state === 'applying')
  const previousFocus = useRef<HTMLElement | null>(null)
  const beforeRecovery = useRef(new Map<string, string | undefined>())
  const announcedGeneration = useRef<string | undefined>(undefined)
  const [interrupted, setInterrupted] = useState<{ id: string; projectId: string }[]>([])
  const [diagnosticResult, setDiagnosticResult] = useState<'downloaded' | 'failed' | undefined>()
  useEffect(() => {
    const api = window.api.desktopRuntime
    if (!api) return
    let live = true
    const apply = (next: typeof state): void => {
      if (!live) return
      if (
        next.phase !== 'connected' &&
        useDesktopRuntimeRecoveryStore.getState().phase === 'connected'
      ) {
        // Recovery subscribers can disable the composer and blur it before the dialog mounts.
        previousFocus.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        beforeRecovery.current = new Map(
          useSessionStore
            .getState()
            .sessions.map((session) => [session.id, session.resumeRecovery?.promptMessageId])
        )
      }
      if (next.phase !== 'connected') flushComposerDrafts()
      useDesktopRuntimeRecoveryStore.setState(next)
    }
    let receivedEvent = false
    const remove = api.onStateChanged((next) => {
      receivedEvent = true
      apply(next)
    })
    void api
      .getState()
      .then((next) => {
        if (!receivedEvent) apply(next)
      })
      .catch(() => undefined)
    return () => {
      live = false
      remove()
    }
  }, [])
  useEffect(() => {
    if (state.phase !== 'reconciling') return
    let live = true
    void Promise.all([
      waitForDesktopSessionRecovery(state.epoch),
      refreshDesktopRecoveryReaders(),
      useProjectStore
        .getState()
        .loadProjects()
        .then(() => {
          if (useProjectStore.getState().loadError) throw new Error('Project refresh failed.')
        }),
      useSettingsStore
        .getState()
        .load({ force: true })
        .then((loaded) => {
          if (!loaded) throw new Error('Settings refresh failed.')
        }),
      useSessionJobStore.getState().hydrateForRecovery()
    ]).then(
      () => {
        if (live) void window.api.desktopRuntime?.reconciled(state.epoch, true)
      },
      () => {
        if (live) void window.api.desktopRuntime?.reconciled(state.epoch, false)
      }
    )
    return () => {
      live = false
    }
  }, [state.epoch, state.phase])
  useEffect(() => {
    if (state.phase !== 'connected') return
    if (state.restartedGeneration && announcedGeneration.current !== state.restartedGeneration) {
      announcedGeneration.current = state.restartedGeneration
      // Only synchronized, durable app-restart recovery records prove interruption. A new
      // process or a failed request alone cannot distinguish interruption from completed work.
      setInterrupted(
        useSessionStore
          .getState()
          .sessions.filter(
            (session) =>
              session.resumeRecovery?.cause === 'app-restart' &&
              (!beforeRecovery.current.has(session.id) ||
                beforeRecovery.current.get(session.id) !== session.resumeRecovery.promptMessageId)
          )
          .map(({ id, projectId }) => ({ id, projectId }))
      )
    }
  }, [state.phase, state.restartedGeneration])
  if (state.closing && updating) return null
  if (
    state.phase === 'connected' &&
    !state.shutdownProgress &&
    !interrupted.length &&
    !diagnosticResult
  )
    return null
  const busy = state.phase === 'reconnecting' || state.phase === 'reconciling'
  const connected = state.phase === 'connected'
  const title = state.shutdownProgress
    ? t('Closing Open-Science…')
    : connected
      ? interrupted.length
        ? t('Local service restarted')
        : t('Diagnostics')
      : busy
        ? state.reason === 'process-exited'
          ? t('Restarting local service…')
          : t('Restoring local service connection…')
        : state.reason === 'crash-limit'
          ? t('Local service keeps stopping')
          : state.reason === 'recovery-timeout'
            ? t('Unable to restore the local service connection')
            : state.reason === 'service-stopped'
              ? t('Local service stopped')
              : t('Local service connection lost')
  const notice = (
    <ErrorNotice
      inline
      icon={busy || state.shutdownProgress ? LoaderCircle : Unplug}
      iconClassName={
        busy || state.shutdownProgress ? 'animate-spin motion-reduce:animate-none' : undefined
      }
      tone={
        !busy && (state.reason === 'crash-limit' || state.reason === 'recovery-timeout')
          ? 'red'
          : 'amber'
      }
      role="status"
      title={title}
      description={
        state.shutdownProgress
          ? t('Saving changes and closing the app…')
          : connected
            ? interrupted.length
              ? t('Some tasks were interrupted. Open them to resume.')
              : undefined
            : !busy && state.reason === 'crash-limit'
              ? t(
                  'Automatic recovery has paused. Your drafts, projects and saved records are kept. You can retry now.'
                )
              : !busy && state.reason === 'service-stopped'
                ? t(
                    'Your windows and drafts are kept. The local service will not restart automatically. Reconnect to check task status.'
                  )
                : t(
                    'Your local drafts remain open. Submitted operations may have completed; they will not be retried.'
                  )
      }
      dismissButton={
        connected && !state.shutdownProgress
          ? {
              label: t('Dismiss'),
              onClick: () => {
                setInterrupted([])
                setDiagnosticResult(undefined)
              }
            }
          : undefined
      }
      secondaryButton={
        !connected && !state.shutdownProgress
          ? {
              label: t('Quit', { context: 'verb', ns: 'common' }),
              onClick: () => {
                void window.api.desktopRuntime?.quit()
              }
            }
          : undefined
      }
      primaryButton={
        connected && interrupted.length && !state.shutdownProgress
          ? {
              label: t('View task'),
              onClick: () => {
                const session = interrupted[0]!
                useNavigationStore.getState().openSession(session.projectId, session.id, 'user')
              }
            }
          : !connected && !busy && !state.shutdownProgress
            ? {
                label: t('Retry'),
                onClick: () => {
                  void window.api.desktopRuntime?.reconnect()
                }
              }
            : undefined
      }
    >
      {!connected && !state.shutdownProgress ? (
        <details className="mt-3 text-sm">
          <summary>{t('Diagnostics')}</summary>
          <pre className="my-2 max-h-36 overflow-auto whitespace-pre-wrap break-all text-xs">
            {state.diagnostics ??
              JSON.stringify(
                { phase: state.phase, reason: state.reason, epoch: state.epoch },
                null,
                2
              )}
          </pre>
          <Button
            variant="outline"
            onClick={() => {
              try {
                saveDiagnostics(state.diagnostics ?? JSON.stringify(state, null, 2))
                setDiagnosticResult('downloaded')
              } catch {
                setDiagnosticResult('failed')
              }
            }}
          >
            {t('Save diagnostics')}
          </Button>
        </details>
      ) : null}
      {diagnosticResult ? (
        <p className="mt-2 text-sm">
          {diagnosticResult === 'downloaded'
            ? t('Diagnostics download started.')
            : t('Could not save diagnostics.')}
        </p>
      ) : null}
    </ErrorNotice>
  )
  // Quit owns its confirmation dialog while closing. Connected notifications stay non-modal.
  if (connected || state.closing) {
    return (
      <div
        className="fixed bottom-4 right-4 z-50 w-[min(520px,calc(100vw-2rem))] rounded-lg border bg-background p-4 shadow-lg"
        data-testid="local-service-recovery"
      >
        {notice}
      </div>
    )
  }
  return (
    <Dialog.Root open layer={desktopRecoveryLayer}>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName('w-[min(520px,calc(100vw-2rem))]')}
          data-testid="local-service-recovery"
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onKeyDown={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            // A planned shutdown may have kept an update or quit dialog active until now.
            const focused = document.activeElement
            if (focused instanceof HTMLElement && focused !== document.body)
              previousFocus.current = focused
            if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (useDesktopRuntimeRecoveryStore.getState().phase !== 'connected') return
            if (previousFocus.current?.isConnected) previousFocus.current.focus()
            previousFocus.current = null
          }}
        >
          <Dialog.Title hidden>{title}</Dialog.Title>
          {notice}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
