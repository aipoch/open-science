import {
  InterruptedUpdateOpenNotice,
  RuntimeUpdateOutcomeNotice
} from '@/components/runtime-update-outcome-notice'
import { SideChatProvider } from './pages/workspace/use-side-chat-controller'
import { WorkspaceComposerDraftsProvider } from './pages/workspace/workspace-composer-drafts'
import { lazy, memo, Suspense, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { DeferredPresentationOwner } from '@/components/DeferredPresentationOwner'
import { CloseConfirmModal } from '@/components/CloseConfirmModal'
import { ActionToast, ActionToastStack, BottomNoticeStack } from '@/components/ActionToast'
import { ConnectorAuthToast } from '@/components/ConnectorAuthToast'
import { DataRootMissingDialog } from '@/components/DataRootMissingDialog'
import { Alert, AlertSupportLink } from '@/components/ui/alert'
import { LegacyDataMoveDialog } from '@/components/LegacyDataMoveDialog'
import { LifecycleToast } from '@/components/LifecycleToast'
import { LanguageSaveToast } from '@/components/LanguageControls'
import { NotificationLiveToast } from '@/components/NotificationLiveToast'
import { OpenScienceLogoLoader } from '@/components/OpenScienceLogoLoader'
import { useSettingsUndoPortal } from '@/components/use-settings-undo-portal'
import { PermissionUndoSnackbar } from '@/components/PermissionUndoSnackbar'
import { SessionCatalogRecoveryAlert } from '@/components/SessionCatalogRecoveryAlert'
import { SessionPersistenceAlert } from '@/components/SessionPersistenceAlert'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { StorageCleanupToast } from '@/components/StorageCleanupToast'
import { isLocalWebSurface } from '@/lib/session-package-capabilities'
import { WebEventRecoveryDialog } from '@/components/WebEventRecoveryDialog'
import { useApplicationEventBindings } from '@/hooks/useApplicationEventBindings'
import { useApplicationStartup } from '@/hooks/useApplicationStartup'
import { WorkspaceAgentRuntimeProvider } from '@/lib/acp/useWorkspaceAgentRuntime'
import { WorkspaceComputeRecoveryBridge } from '@/lib/compute/WorkspaceComputeRecoveryBridge'
import { HomePage } from '@/pages/home/HomePage'
import { SharingMarketplacePage } from '@/pages/marketplace/SharingMarketplacePage'
import type { SettingsPageHandle } from '@/pages/settings/SettingsPage'
import { NotebookMemoryPressureNotice } from '@/pages/workspace/NotebookMemoryNoticeBridge'
import { EnvStatusBanner } from '@/pages/workspace/EnvStatusBanner'
import {
  WorkspaceMessageQueueProvider,
  WorkspaceMessageQueueRuntimeBridge
} from '@/pages/workspace/workspace-message-queue-controller'

const WorkspacePage = lazy(() =>
  import('@/pages/workspace/WorkspacePage').then(({ WorkspacePage }) => ({
    default: WorkspacePage
  }))
)
const LiteratureLibraryPage = lazy(() =>
  import('@/pages/literature/public/page').then(({ LiteratureLibraryPage }) => ({
    default: LiteratureLibraryPage
  }))
)

const StableLiteratureLibraryPage = memo(LiteratureLibraryPage)

const OnboardingWizard = lazy(() =>
  import('@/pages/onboarding/OnboardingWizard').then(({ OnboardingWizard }) => ({
    default: OnboardingWizard
  }))
)
const SettingsPage = lazy(() =>
  import('@/pages/settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage }))
)
const ComputeApprovalDialog = lazy(() =>
  import('@/pages/settings/ComputeApprovalDialog').then(({ ComputeApprovalDialog }) => ({
    default: ComputeApprovalDialog
  }))
)
const ConnectorApprovalDialog = lazy(() =>
  import('@/pages/settings/ConnectorApprovalDialog').then(({ ConnectorApprovalDialog }) => ({
    default: ConnectorApprovalDialog
  }))
)
const ConnectorCredentialDialog = lazy(() =>
  import('@/pages/settings/ConnectorCredentialDialog').then(({ ConnectorCredentialDialog }) => ({
    default: ConnectorCredentialDialog
  }))
)
const SkillImportApprovalDialog = lazy(() =>
  import('@/pages/settings/SkillImportApprovalDialog').then(({ SkillImportApprovalDialog }) => ({
    default: SkillImportApprovalDialog
  }))
)

const GlobalSearchDialog = lazy(() =>
  import('@/components/global-search/GlobalSearchDialog').then(({ GlobalSearchDialog }) => ({
    default: GlobalSearchDialog
  }))
)
const UpdateDialog = lazy(() =>
  import('@/components/UpdateDialog').then(({ UpdateDialog }) => ({ default: UpdateDialog }))
)

const StartupIssueDialog = lazy(() =>
  import('@/components/startup-issue-dialog').then(({ StartupIssueDialog }) => ({
    default: StartupIssueDialog
  }))
)

const ApplicationPresentationHost = (): React.JSX.Element => {
  const startup = useApplicationStartup()
  return (
    <SideChatProvider
      persistence={{
        ready: startup.sessions.isReady,
        blockedSessionIds: startup.sessions.persistenceBlockedSessionIds
      }}
    >
      <ApplicationPresentationContent startup={startup} />
    </SideChatProvider>
  )
}

const ApplicationPresentationContent = ({
  startup
}: {
  startup: ReturnType<typeof useApplicationStartup>
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [settingsIssueOpen, setSettingsIssueOpen] = useState(false)
  const [discardTarget, setDiscardTarget] = useState<{ target: string; title: string }>()
  const [discardBusy, setDiscardBusy] = useState(false)
  const [discardError, setDiscardError] = useState(false)
  const settingsPageRef = useRef<SettingsPageHandle>(null)
  const closeActiveSettingsPane = useCallback(() => settingsPageRef.current?.closeActivePane(), [])
  const requestSettingsLeave = useCallback((leave: () => void) => {
    if (settingsPageRef.current) settingsPageRef.current.requestLeave(leave)
    else leave()
  }, [])
  const events = useApplicationEventBindings({
    startupView: startup.settings.startupView,
    sessionPersistence: startup.sessions,
    hasDataRootRecovery: startup.storageRecovery.missingDataRoot !== undefined,
    hasLegacyDataMove: startup.storageRecovery.legacyMove !== undefined,
    closeActiveSettingsPane,
    requestSettingsLeave
  })
  const { sessions } = startup
  const { presentation } = events
  const undoPortal = useSettingsUndoPortal(
    <PermissionUndoSnackbar allowsArchiveShortcut={events.allowsArchiveUndoShortcut} />
  )

  if (
    !startup.settings.isLoaded ||
    (startup.settings.startupView === 'onboarding' && startup.settings.isLoading)
  ) {
    if (startup.settings.loadError) {
      return (
        <main className="flex min-h-svh items-center justify-center bg-background p-6 text-foreground">
          <Alert
            role="alert"
            level="warning"
            variant="page"
            title={t('Settings could not be loaded')}
            description={t('Open-Science could not load settings. Retry to continue.')}
            diagnostics={{
              mode: 'disclosure',
              text: startup.settings.loadFailure
                ? `SETTINGS_${startup.settings.loadFailure.toUpperCase().replaceAll('-', '_')}`
                : undefined
            }}
            footer={
              <AlertSupportLink
                label={t('Report this error')}
                tooltip={t('Report this error')}
                onClick={() => setSettingsIssueOpen(true)}
              />
            }
            actions={{
              primary: {
                label: startup.settings.isLoading ? t('Retrying…') : t('Retry'),
                onClick: () => void startup.settings.retry(),
                loading: startup.settings.isLoading
              }
            }}
          />
          {settingsIssueOpen ? (
            <Suspense fallback={null}>
              <StartupIssueDialog
                error={{
                  code: `SETTINGS_${(startup.settings.loadFailure ?? 'unknown').toUpperCase().replaceAll('-', '_')}`,
                  message: 'Open-Science could not load settings. Retry to continue.',
                  retryable: true,
                  diagnostics: `stage=settings-load; reason=${startup.settings.loadFailure ?? 'unknown'}; attempt=${startup.settings.loadAttempt}; revision=${startup.settings.snapshotRevision}`
                }}
                onClose={() => setSettingsIssueOpen(false)}
              />
            </Suspense>
          ) : null}
        </main>
      )
    }

    return (
      <main
        data-testid="settings-startup-loading"
        role="status"
        className="flex min-h-svh items-center justify-center bg-background text-foreground"
      >
        <div className="flex flex-col items-center gap-14">
          <OpenScienceLogoLoader />
          <span className="text-sm text-muted-foreground">{t('Loading settings…')}</span>
        </div>
      </main>
    )
  }

  if (startup.settings.startupView === 'onboarding') {
    return (
      <>
        {/* Render the real landing page immediately, but keep it inactive until setup closes. */}
        <div inert aria-hidden="true">
          <HomePage
            isActive={false}
            canDeleteProjects={false}
            hasCompleteSessionCatalog={sessions.hasCompleteSessionCatalog}
            catalogRecovery={sessions.catalogRecovery}
            onOpenGlobalSearch={events.globalSearch.open}
          />
        </div>
        <EnvStatusBanner
          ui={startup.environment.ui}
          onRetry={startup.environment.retry}
          statusError={startup.environment.statusError}
        />
        <div className="fixed inset-0 z-40 overflow-y-auto">
          <Suspense
            fallback={
              <main className="flex min-h-svh items-center justify-center bg-transparent text-foreground">
                <OpenScienceLogoLoader />
              </main>
            }
          >
            <OnboardingWizard loadStorageInfo={startup.storageRecovery.loadInfo} showWelcome />
          </Suspense>
        </div>
        {isLocalWebSurface() && sessions.isHydrated && (
          <WebEventRecoveryDialog
            deferInitialConnection
            active={events.webEventConnectionPhase !== 'live'}
            phase={events.webEventConnectionPhase}
          />
        )}
      </>
    )
  }

  // Session hydration may be waiting behind the missing-root write gate. Keep recovery reachable
  // before the session-loading branch so reconnect/relocate/accept-empty can release that gate.
  if (startup.storageRecovery.missingDataRoot !== undefined && !startup.sessions.isHydrated) {
    return (
      <DataRootMissingDialog
        open
        dataRoot={startup.storageRecovery.missingDataRoot}
        onResolved={startup.storageRecovery.resolveMissingDataRoot}
      />
    )
  }

  const isHomeRoute = events.navigation.view === 'home'
  const canShowHomeDuringSessionStartup =
    isHomeRoute && startup.storageRecovery.missingDataRoot === undefined

  if (!sessions.isHydrated && sessions.isLoading && !canShowHomeDuringSessionStartup) {
    return (
      <main
        data-testid="session-persistence-startup-loading"
        role="status"
        className="flex min-h-svh items-center justify-center bg-background text-foreground"
      >
        <div className="flex flex-col items-center gap-14">
          <OpenScienceLogoLoader />
          <span className="text-sm text-muted-foreground">{t('Loading saved conversations…')}</span>
        </div>
      </main>
    )
  }

  if (!sessions.isHydrated && sessions.loadError) {
    return (
      <main
        data-testid="session-persistence-startup-error"
        className="flex min-h-svh items-center justify-center bg-background p-6 text-foreground"
      >
        <SessionPersistenceAlert
          title={t('Saved conversations could not be loaded')}
          message={sessions.loadError}
          inline
          className="max-w-md"
          onRetry={sessions.retryLoad}
        />
      </main>
    )
  }

  const activePresentation = presentation.active
  const isBasePresentationActive = activePresentation === 'base' || activePresentation === 'preview'
  const checkingStorage = !sessions.writeError && sessions.isCheckingWrites
  const writeErrorAlert =
    sessions.writeError || checkingStorage ? (
      <SessionPersistenceAlert
        variant={checkingStorage ? 'info' : 'error'}
        title={
          checkingStorage
            ? t('Checking conversation storage…')
            : sessions.writeErrorRetryable
              ? t('Conversation storage needs attention')
              : t('Conversation storage limit reached')
        }
        message={
          checkingStorage
            ? t(
                'The connection changed while saving. Checking which conversation changes were saved.'
              )
            : sessions.writeError!
        }
        onDismiss={sessions.writeErrorRetryable ? sessions.dismissWriteWarning : undefined}
        onRetry={
          !checkingStorage && sessions.writeErrorRetryable ? sessions.retryWrites : undefined
        }
        retrying={sessions.isRetryingWrites}
        onAction={
          checkingStorage || sessions.writeErrorRetryable
            ? undefined
            : () => {
                sessions.startNewConversationAfterSizeLimit()
              }
        }
        actionLabel={
          checkingStorage || sessions.writeErrorRetryable ? undefined : t('New conversation')
        }
      >
        {sessions.writeIssues?.length > 0 ? (
          <div
            className="flex flex-col items-start gap-1"
            data-testid="session-persistence-targets"
          >
            <p className="text-sm font-medium">{t('Affected conversations')}</p>
            {sessions.writeIssues.map((issue) =>
              issue.sessionId && issue.projectId ? (
                <div
                  key={issue.target}
                  className="flex w-full min-w-0 flex-wrap items-start gap-x-2 gap-y-1"
                >
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto min-w-0 max-w-full justify-start whitespace-normal px-0 text-left [overflow-wrap:anywhere]"
                    aria-label={t('Open conversation: {{title}}', {
                      title: issue.title || issue.sessionId
                    })}
                    onClick={() =>
                      events.navigation.openSession(issue.projectId!, issue.sessionId!)
                    }
                  >
                    {issue.title || issue.sessionId}
                  </Button>
                  {issue.canDiscard ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ml-auto h-auto max-w-full whitespace-normal text-xs"
                      aria-label={t('Discard retained changes for {{title}}', {
                        title: issue.title || issue.sessionId
                      })}
                      onClick={() => {
                        setDiscardError(false)
                        setDiscardTarget({
                          target: issue.target,
                          title: issue.title || issue.sessionId!
                        })
                      }}
                    >
                      {t('Discard retained changes…')}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <span key={issue.target} className="text-sm">
                  {t('Conversation selection')}
                </span>
              )
            )}
          </div>
        ) : null}
      </SessionPersistenceAlert>
    ) : null
  const quitPersistenceAlert = startup.quitPersistence.notice ? (
    <SessionPersistenceAlert
      className="z-[70]!"
      title={t('Quit was canceled')}
      message={
        startup.quitPersistence.notice.reason === 'conflict'
          ? t('A conversation changed elsewhere and could not be saved safely.')
          : t('Some changes have not been saved.')
      }
      onDismiss={startup.quitPersistence.dismissNotice}
      onRetry={() => {
        sessions.retryWrites()
        if (startup.quitPersistence.notice?.reason === 'conflict') {
          startup.quitPersistence.dismissNotice()
          return
        }
        void startup.quitPersistence.retryPersistence().catch(() => undefined)
      }}
    />
  ) : null

  return (
    <>
      <WorkspaceAgentRuntimeProvider onSessionSizeLimit={sessions.reportSessionSizeLimit}>
        <WorkspaceComposerDraftsProvider>
          <WorkspaceMessageQueueProvider>
            <div
              className="contents"
              inert={!isBasePresentationActive}
              aria-hidden={isBasePresentationActive ? undefined : true}
            >
              <WorkspaceMessageQueueRuntimeBridge
                persistenceBlockedSessionIds={sessions.persistenceBlockedSessionIds}
              />
              <Suspense fallback={null}>
                {events.navigation.view === 'home' ? (
                  <HomePage
                    canDeleteProjects={sessions.isHydrated && sessions.canDeleteSessionsAndProjects}
                    hasCompleteSessionCatalog={
                      sessions.isHydrated && sessions.hasCompleteSessionCatalog
                    }
                    catalogRecovery={sessions.catalogRecovery}
                    onOpenGlobalSearch={events.globalSearch.open}
                  />
                ) : events.navigation.view === 'marketplace' ? (
                  <SharingMarketplacePage />
                ) : events.navigation.view === 'library' ? (
                  <StableLiteratureLibraryPage />
                ) : (
                  <WorkspacePage
                    isSessionPersistenceHydrated={sessions.isHydrated}
                    isSessionPersistenceReady={sessions.isReady}
                    sessionLoadErrorsBySession={sessions.sessionLoadErrorsBySession}
                    retrySessionLoad={sessions.retrySessionLoad}
                    persistenceBlockedSessionIds={sessions.persistenceBlockedSessionIds}
                    persistenceWriteIssues={sessions.writeIssues}
                    onReviewPersistence={sessions.reviewWriteIssues}
                    onSessionSizeLimit={sessions.reportSessionSizeLimit}
                    canDeleteConversations={sessions.canDeleteSessionsAndProjects}
                    isPreviewPresentationActive={isBasePresentationActive}
                  />
                )}
              </Suspense>
              <ActionToastStack>
                <InterruptedUpdateOpenNotice platform="darwin" />
                {sessions.catalogRecovery.kind !== 'ready' ? null : sessions.loadError ? (
                  <SessionPersistenceAlert
                    title={t('Saved conversations could not be loaded')}
                    message={sessions.loadError}
                    onRetry={sessions.retryLoad}
                  />
                ) : startup.quitPersistence.notice ? null : writeErrorAlert ? (
                  writeErrorAlert
                ) : sessions.loadWarning ? (
                  <SessionPersistenceAlert
                    title={t('Saved conversation data was damaged')}
                    message={sessions.loadWarning}
                    variant="warning"
                    onDismiss={sessions.dismissLoadWarning}
                  />
                ) : null}
                {sessions.catalogRecovery.kind !== 'ready' && !startup.quitPersistence.notice
                  ? writeErrorAlert
                  : null}
                <LifecycleToast
                  notice={events.lifecycle.notice}
                  onDismiss={events.lifecycle.dismissNotice}
                  onView={events.lifecycle.viewNotice}
                />
                <ConnectorAuthToast />
                <StorageCleanupToast />
                {events.notification.unavailableToken !== undefined ? (
                  <ActionToast
                    key={events.notification.unavailableToken}
                    title={t('This session was deleted or is unavailable.')}
                    dismissLabel={t('Close')}
                    onDismiss={events.notification.dismissUnavailable}
                    autoDismissMs={6000}
                    testId="notification-target-unavailable-toast"
                  />
                ) : null}
                {isBasePresentationActive ? <LanguageSaveToast /> : null}
                {undoPortal.background}
              </ActionToastStack>
            </div>
            <BottomNoticeStack>
              <div
                className="contents"
                inert={!isBasePresentationActive}
                aria-hidden={isBasePresentationActive ? undefined : true}
              >
                <InterruptedUpdateOpenNotice platform="linux" />
                <EnvStatusBanner
                  ui={startup.environment.ui}
                  onRetry={startup.environment.retry}
                  statusError={startup.environment.statusError}
                  onOpenRuntimes={events.settings.openRuntimes}
                />
                {sessions.catalogRecovery.kind !== 'ready' ? (
                  <SessionCatalogRecoveryAlert
                    recovery={sessions.catalogRecovery}
                    onRetry={sessions.retryLoad}
                    onOpenRecoveryFolder={window.api.sessions.openRecoveryFolder}
                    onDeleteRecoveryFile={window.api.sessions.deleteRecoveryFile}
                  />
                ) : null}
                <NotebookMemoryPressureNotice />
                <WorkspaceComputeRecoveryBridge enabled={sessions.isReady} />
                <NotificationLiveToast />
              </div>
            </BottomNoticeStack>
            {quitPersistenceAlert}
          </WorkspaceMessageQueueProvider>
        </WorkspaceComposerDraftsProvider>
      </WorkspaceAgentRuntimeProvider>
      <ConfirmActionDialog
        open={discardTarget !== undefined && isBasePresentationActive}
        title={t('Discard unsaved changes?')}
        description={t(
          'Discard retained changes for “{{title}}” and reload its saved version? This cannot be undone.',
          { title: discardTarget?.title ?? '' }
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={t('Discard changes')}
        loading={discardBusy}
        destructive
        testId="session-write-discard-dialog"
        onCancel={() => {
          if (!discardBusy) setDiscardTarget(undefined)
        }}
        onConfirm={() => {
          if (!discardTarget || discardBusy) return
          setDiscardBusy(true)
          setDiscardError(false)
          void sessions
            .discardWrite(discardTarget.target)
            .then(
              () => setDiscardTarget(undefined),
              () => setDiscardError(true)
            )
            .finally(() => setDiscardBusy(false))
        }}
      >
        {discardError ? (
          <Alert
            level="warning"
            variant="inline"
            role="alert"
            description={t(
              'Could not reload the saved conversation. Retained changes were kept. Please try again.'
            )}
          />
        ) : null}
      </ConfirmActionDialog>
      <WebEventRecoveryDialog
        active={activePresentation === 'webEventRecovery'}
        phase={events.webEventConnectionPhase}
      />
      <Suspense fallback={null}>
        <SettingsPage
          ref={settingsPageRef}
          undoHostRef={undoPortal.settingsHostRef}
          open={activePresentation === 'settings'}
          onClose={events.settings.close}
          onOpenSession={events.settings.openSession}
          canDeleteProjects={sessions.canDeleteSessionsAndProjects}
          hasCompleteSessionCatalog={sessions.hasCompleteSessionCatalog}
          catalogRecovery={sessions.catalogRecovery}
          onRetryCatalogRecovery={sessions.retryLoad}
          sessionLoadError={sessions.loadError}
        />
      </Suspense>
      <Suspense fallback={null}>
        <ConnectorApprovalDialog
          active={activePresentation === 'connectorApproval'}
          blockedSessionIds={events.blockedApprovalSessionIds}
        />
      </Suspense>
      <Suspense fallback={null}>
        <ConnectorCredentialDialog active={activePresentation === 'credentialRequest'} />
      </Suspense>
      <Suspense fallback={null}>
        <ComputeApprovalDialog
          active={activePresentation === 'computeApproval'}
          blockedSessionIds={events.blockedApprovalSessionIds}
        />
      </Suspense>
      <DeferredPresentationOwner active={activePresentation === 'skillImportApproval'}>
        {(active) => (
          <SkillImportApprovalDialog
            active={active}
            blockedSessionIds={events.blockedApprovalSessionIds}
          />
        )}
      </DeferredPresentationOwner>
      <RuntimeUpdateOutcomeNotice />
      <DeferredPresentationOwner active={activePresentation === 'update'}>
        {(active) => <UpdateDialog active={active} />}
      </DeferredPresentationOwner>
      <CloseConfirmModal
        active={activePresentation === 'closeConfirmation'}
        onOpenChange={events.closeConfirmation.setOpen}
      />
      {activePresentation === 'globalSearch' ? (
        <Suspense fallback={null}>
          <GlobalSearchDialog
            open
            onOpenChange={events.globalSearch.setOpen}
            isSessionPersistenceReady={sessions.isReady}
            onOpenRecovery={
              sessions.catalogRecovery.kind !== 'ready'
                ? events.globalSearch.openRecovery
                : undefined
            }
          />
        </Suspense>
      ) : null}
      <DataRootMissingDialog
        open={activePresentation === 'dataRootRecovery'}
        dataRoot={startup.storageRecovery.missingDataRoot ?? ''}
        onResolved={startup.storageRecovery.resolveMissingDataRoot}
      />
      {startup.storageRecovery.legacyMove ? (
        <LegacyDataMoveDialog
          active={activePresentation === 'legacyDataMove'}
          currentDataRoot={startup.storageRecovery.legacyMove.currentDataRoot}
          defaultDataRoot={startup.storageRecovery.legacyMove.defaultDataRoot}
          onDismiss={startup.storageRecovery.dismissLegacyMove}
        />
      ) : null}
    </>
  )
}

export { ApplicationPresentationHost }
