import { useManualUpdate, type ManualUpdateController } from './use-manual-update'
import { RuntimeUpdateDialog } from './RuntimeUpdateDialog'
import { ManualUpdateFailure, ManualUpdateGuide, ManualUpdateLinks } from './ManualUpdate'
import { Alert } from '@/components/ui/alert'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Download, ExternalLink, RefreshCw, X } from 'lucide-react'
import * as Dialog from '@/components/ui/dialog'
import { Trans, useTranslation } from 'react-i18next'

import { DownloadProgressLine } from '@/components/DownloadProgressLine'
import { ExternalTextLink } from '@/components/ExternalTextLink'
import { UpdateReleaseNotes } from './UpdateReleaseNotes'
import { progressStates, recoveryStates, runtimeUpdateState } from './runtime-update-view'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { cn } from '@/lib/utils'
import { useUpdateStore } from '@/stores/update-store'
import { APP } from '../../../shared/app-config'
import { formatBytes, UPDATE_INSTALLATION_REQUIRED } from '../../../shared/update'

const UPDATE_BACKGROUND_PROCESS_ERROR =
  'Could not stop background processes before updating. Please try again.'
const UPDATE_BACKGROUND_PROCESS_DEGRADED_ERROR =
  'Could not fully stop background processes before updating. Please try again.'
const UPDATE_SETTINGS_INSTALL_ERROR =
  'An Agent Runtime is still installing. Wait for it to finish before restarting to update.'

// Update confirmation dialog: shows the target version and release notes so the user can decide
// before a large download. Opened from the external capsule and the settings About section. When the
// manifest carries no notes, it links to the matching GitHub release so the user can still read them.
const LegacyUpdateDialog = ({
  active = true,
  manual
}: {
  active?: boolean
  manual: ManualUpdateController
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const status = useUpdateStore((state) => state.status)
  const isOpen = useUpdateStore((state) => state.isDialogOpen)
  const closeDialog = useUpdateStore((state) => state.closeDialog)
  const download = useUpdateStore((state) => state.download)
  const apply = useUpdateStore((state) => state.apply)

  const open = Boolean(active && isOpen && status.latest)
  const dialogStatus = useRetainedDialogValue(open ? status : undefined)
  const failureNotice = useRef<HTMLDivElement>(null)
  const [recoveryToken, setRecoveryToken] = useState<string>()
  useEffect(() => {
    if (open && dialogStatus?.error) {
      failureNotice.current?.scrollIntoView({ block: 'start' })
    }
  }, [open, dialogStatus?.error])
  const isInstallationRequired = dialogStatus?.error === UPDATE_INSTALLATION_REQUIRED
  const isDownloading = dialogStatus?.state === 'downloading'
  const isReady = dialogStatus?.state === 'ready'
  const isApplying = dialogStatus?.state === 'applying'
  const legacyRecovery = dialogStatus?.legacyShellRecovery
  // Synchronous mirror of the confirmation state, set in the click handler and cleared wherever
  // the token clears: the Dialog root's onOpenChange below must not close the update dialog while
  // the recovery confirmation is modal on top, even when Radix's nested-layer listener races route
  // the Escape there before the onEscapeKeyDown guard's closure has caught up.
  const recoveryOpenRef = useRef(false)
  const closeRecoveryConfirmation = (): void => {
    recoveryOpenRef.current = false
    setRecoveryToken(undefined)
  }
  const recoverUpdate = (): void => {
    if (legacyRecovery) {
      recoveryOpenRef.current = true
      setRecoveryToken(legacyRecovery.token)
    }
  }
  const recoveryConfirmationOpen = Boolean(
    open && isReady && recoveryToken && recoveryToken === legacyRecovery?.token
  )
  // Radix can retain the initial Escape callback through forwardRef (facebook/react#34818).
  // Keep its guard current before the confirmation's autofocus and listener handoff.
  const recoveryConfirmationOpenRef = useRef(recoveryConfirmationOpen)
  useLayoutEffect(() => {
    recoveryConfirmationOpenRef.current = recoveryConfirmationOpen
  }, [recoveryConfirmationOpen])
  const isInstallerUnavailable =
    dialogStatus?.state === 'available' &&
    dialogStatus.applyKind === 'installer' &&
    !dialogStatus.download
  const isBackgroundProcessError =
    dialogStatus?.error === UPDATE_BACKGROUND_PROCESS_ERROR ||
    dialogStatus?.error === UPDATE_BACKGROUND_PROCESS_DEGRADED_ERROR
  const isForceableGateError =
    dialogStatus?.error ===
      'Research work is still running. Stop it before restarting to update.' ||
    dialogStatus?.error ===
      'Subagents are still running. Return to their tasks and stop them before restarting to update.' ||
    dialogStatus?.error === UPDATE_SETTINGS_INSTALL_ERROR
  const forceUpdate = (): void => {
    if (
      window.confirm(
        t('Force update will interrupt active tasks and may lose unsaved work. Continue?')
      )
    ) {
      void apply({ force: true })
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(open) => {
        if (!open && manual.guideOpenRef.current) {
          manual.closeGuide()
          return
        }
        if (!open && recoveryOpenRef.current) {
          // A dismissal while the recovery confirmation is open is the confirmation being escaped
          // (the nested layer's listener can lose the race that routes Escape to this root): close
          // only the confirmation and keep the update dialog open.
          closeRecoveryConfirmation()
          return
        }
        if (!open && !isApplying) {
          setRecoveryToken(undefined)
          // Radix's document Escape listener can still see the previous render immediately
          // after reopening confirmation. Recheck ownership at the controlled state boundary.
          if (!recoveryConfirmationOpen) closeDialog()
        }
      }}
    >
      {dialogStatus ? (
        <Dialog.Portal>
          <Dialog.Overlay className={cn(dialogOverlayClassName, 'z-[60]')} />
          <Dialog.Content
            {...(manual.guideOpen
              ? {
                  'aria-label': t('Installation instructions'),
                  'aria-labelledby': undefined,
                  'aria-describedby': undefined
                }
              : {})}
            onInteractOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (manual.guideOpenRef.current) {
                event.preventDefault()
                manual.closeGuide()
                return
              }
              // The nested layer may not have registered its Escape listener yet.
              if (recoveryConfirmationOpenRef.current) {
                event.preventDefault()
                closeRecoveryConfirmation()
              }
            }}
            className={dialogPanelClassName(
              'z-[60] flex max-h-[calc(100svh-2rem)] flex-col w-[min(560px,calc(100vw-2rem))] overflow-hidden p-0'
            )}
          >
            {manual.guideOpen ? <ManualUpdateGuide manual={manual} status={status} /> : null}
            <div hidden={manual.guideOpen} className={manual.guideOpen ? 'hidden' : 'contents'}>
              <div className={cn(dialogHeaderClassName, 'shrink-0')}>
                <div>
                  <Dialog.Title className={dialogTitleClassName}>
                    {t('Update available')}
                  </Dialog.Title>
                  <Dialog.Description
                    className={cn(dialogDescriptionClassName, 'text-xs tabular-nums')}
                  >
                    {t('v{{current}} → v{{latest}}', {
                      current: dialogStatus.current,
                      latest: dialogStatus.latest
                    })}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('Close')}
                    disabled={isApplying}
                    className={dialogCloseButtonClassName}
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                </Dialog.Close>
              </div>

              <ScrollArea className="grid min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:h-auto [&>[data-slot=scroll-area-viewport]]:min-h-0">
                <div className={dialogBodyClassName}>
                  {dialogStatus.error ? (
                    <div ref={failureNotice}>
                      <Alert
                        level="warning"
                        role="alert"
                        className="mt-3"
                        actions={{
                          primary:
                            legacyRecovery && isReady
                              ? {
                                  label: t('Back up records and retry'),
                                  testId: 'legacy-update-recovery',
                                  onClick: recoverUpdate
                                }
                              : undefined
                        }}
                        description={
                          isInstallationRequired
                            ? t(
                                'Open-Science is running on a read-only disk. Drag it to Applications, quit this copy, and reopen it from Applications before updating.'
                              )
                            : legacyRecovery
                              ? t('Old Shell launch records are blocking this update.')
                              : dialogStatus.error === UPDATE_BACKGROUND_PROCESS_ERROR
                                ? t(
                                    'Could not stop background processes before updating. Please try again.'
                                  )
                                : dialogStatus.error === UPDATE_BACKGROUND_PROCESS_DEGRADED_ERROR
                                  ? t(
                                      'Could not fully stop background processes before updating. Please try again.'
                                    )
                                  : dialogStatus.error === UPDATE_SETTINGS_INSTALL_ERROR
                                    ? t(
                                        'An Agent Runtime is still installing. Wait for it to finish before restarting to update.'
                                      )
                                    : dialogStatus.error ===
                                        'Research work is still running. Stop it before restarting to update.'
                                      ? t(
                                          'Research work is still running. Stop it before restarting to update.'
                                        )
                                      : dialogStatus.error ===
                                          'Subagents are still running. Return to their tasks and stop them before restarting to update.'
                                        ? t(
                                            'Subagents are still running. Return to their tasks and stop them before restarting to update.'
                                          )
                                        : dialogStatus.error ===
                                            'The installer is missing or has changed. Download the update again.'
                                          ? t(
                                              'The installer is missing or has changed. Download the update again.'
                                            )
                                          : (dialogStatus.error ?? t('Update failed'))
                        }
                      >
                        {legacyRecovery ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            {t(
                              'Recovery will back up old Shell launch records and retry the update. Project data and settings are preserved.'
                            )}
                          </p>
                        ) : isBackgroundProcessError ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            <Trans
                              i18nKey="Cancel this update, then use Reveal in Settings → General → Diagnostics to locate the log file. Quit and reopen Open-Science, then try the update again. If the problem returns, review the log for local file paths and give it to a developer or <issueLink>open a GitHub issue</issueLink>."
                              components={{
                                issueLink: (
                                  <ExternalTextLink href={APP.links.githubIssues}>
                                    {''}
                                  </ExternalTextLink>
                                )
                              }}
                            />
                          </p>
                        ) : null}
                        <ManualUpdateFailure manual={manual} status={dialogStatus} />
                        {isForceableGateError && isReady ? (
                          <button
                            type="button"
                            onClick={forceUpdate}
                            className="mt-2 block text-xs text-destructive underline"
                          >
                            {t('Continue with force update')}
                          </button>
                        ) : null}
                      </Alert>
                    </div>
                  ) : null}
                  <UpdateReleaseNotes status={dialogStatus} />

                  {isApplying ? (
                    <div className="mt-4 rounded-lg border border-border bg-muted/50 px-3 py-3 text-xs text-muted-foreground">
                      {dialogStatus.applyKind === 'installer'
                        ? t('Verifying installer…')
                        : t(
                            "Open-Science is stopping background tasks and will close to finish installing. The update may take a moment; please don't reopen the app during this step. The updated app will reopen automatically."
                          )}
                    </div>
                  ) : null}

                  {isInstallerUnavailable ? (
                    <p className="mt-3 text-xs text-muted-foreground">
                      {t(
                        'An installer is not available for this platform. Download manually to check other installation options.'
                      )}
                    </p>
                  ) : null}
                </div>
              </ScrollArea>
              {isDownloading ? (
                <div className="shrink-0 px-5 pb-5">
                  <DownloadProgressLine
                    progress={
                      dialogStatus.downloadProgress ?? {
                        phase: 'downloading',
                        transferred: dialogStatus.downloadedBytes ?? 0,
                        total: dialogStatus.totalBytes,
                        percent: dialogStatus.progress ?? 0,
                        bytesPerSecond: 0,
                        attempt: 0
                      }
                    }
                  />
                </div>
              ) : null}
              <div
                data-testid="manual-update-footer"
                className="shrink-0 border-t border-border-300/90 px-5 py-3.5"
              >
                <ManualUpdateLinks manual={manual} align="end" />
                <div
                  data-testid="manual-update-controls"
                  className={cn(dialogFooterClassName, 'mt-3 border-t-0 px-0 py-0 flex-wrap')}
                >
                  <button
                    type="button"
                    onClick={() => closeDialog()}
                    disabled={isApplying}
                    className={cn(
                      dialogCancelButtonClassName,
                      'rounded-lg px-3 py-1.5 text-sm font-medium text-foreground transition-colors'
                    )}
                  >
                    {isReady ? t('Close') : t('Cancel')}
                  </button>
                  {isApplying ? (
                    <button
                      type="button"
                      disabled
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground opacity-70"
                    >
                      <RefreshCw className="size-4 animate-spin" aria-hidden="true" />
                      {dialogStatus.applyKind === 'installer'
                        ? t('Verifying installer…')
                        : t('Preparing update…')}
                    </button>
                  ) : isInstallationRequired ? (
                    <button
                      type="button"
                      onClick={() => void download()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                    >
                      <ExternalLink className="size-4" aria-hidden="true" />
                      {t('Show installation steps')}
                    </button>
                  ) : isReady ? (
                    <button
                      type="button"
                      onClick={() => void apply()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                    >
                      {dialogStatus.applyKind === 'restart' ? (
                        <>
                          <RefreshCw className="size-4" aria-hidden="true" />
                          {dialogStatus?.retryInstallation ? t('Retry') : t('Restart to update')}
                        </>
                      ) : (
                        <>
                          <ExternalLink className="size-4" aria-hidden="true" />
                          {t('Open installer')}
                        </>
                      )}
                    </button>
                  ) : isInstallerUnavailable ? (
                    <ExternalTextLink href={APP.update.downloadPage}>
                      {t('Download manually')}
                    </ExternalTextLink>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void download()}
                      disabled={isDownloading}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                    >
                      <Download className="size-4" aria-hidden="true" />
                      {isDownloading
                        ? t('Downloading {{percent}}%', { percent: dialogStatus.progress ?? 0 })
                        : dialogStatus.totalBytes
                          ? t('Download update ({{size}})', {
                              size: formatBytes(dialogStatus.totalBytes)
                            })
                          : t('Download update')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      ) : null}
      <ConfirmActionDialog
        open={recoveryConfirmationOpen}
        title={t('Back up records and retry')}
        description={t(
          'Open-Science cannot verify whether commands from an earlier session are still running. If they are, their results may be lost during the update. Back up the old launch records and retry?'
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Back up records and retry')}
        destructive
        onCancel={closeRecoveryConfirmation}
        onConfirm={() => {
          if (!recoveryConfirmationOpen) return
          closeRecoveryConfirmation()
          void apply({ legacyShellRecoveryToken: recoveryToken })
        }}
        onCloseAutoFocus={(event) => {
          const trigger = failureNotice.current?.querySelector<HTMLButtonElement>(
            '[data-testid="legacy-update-recovery"]'
          )
          if (open && isReady && trigger) {
            event.preventDefault()
            trigger.focus()
          }
        }}
      />
    </Dialog.Root>
  )
}

const UpdateDialog = ({ active = true }: { active?: boolean }): React.JSX.Element | null => {
  const status = useUpdateStore((state) => state.status)
  const isOpen = useUpdateStore((state) => state.isDialogOpen)
  const runtimeLifecycle =
    status.reason || status.recovery || status.cliConfirmation || status.outcome
  const hasUpdateState = ['available', 'downloading', 'ready', 'applying', 'error'].includes(
    status.state
  )
  const useRuntime = Boolean(
    runtimeLifecycle ||
    ((hasUpdateState || status.state === 'checking') &&
      status.applyKind === 'restart' &&
      (!status.error || (status.state === 'error' && !status.blockedBy?.length)) &&
      status.error !== UPDATE_INSTALLATION_REQUIRED &&
      !status.legacyShellRecovery)
  )
  const runtimeId = runtimeUpdateState(status)
  const manual = useManualUpdate(
    Boolean(
      active &&
      !status.outcome &&
      (useRuntime
        ? isOpen || recoveryStates.has(runtimeId) || progressStates.has(runtimeId)
        : isOpen && hasUpdateState && status.latest)
    )
  )
  return useRuntime ? (
    <RuntimeUpdateDialog active={active} manual={manual} />
  ) : (
    <LegacyUpdateDialog active={active && hasUpdateState} manual={manual} />
  )
}

export { UpdateDialog }
