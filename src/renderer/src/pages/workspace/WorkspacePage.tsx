import { NotebookSessionRootContext } from './notebook-folder-context'
import { registerSessionHistoryReader } from '@/lib/session-persistence/session-history-visibility'
import {
  createTabDraftSettings,
  DraftSettingsContext,
  useDraftSetting
} from './workspace-draft-settings'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import {
  draftTab,
  emptyWorkspaceTabs,
  openWorkspaceTab,
  replaceWorkspaceTab,
  panePreviewId,
  sessionTab,
  tabId,
  tabPane,
  useWorkspaceTabs,
  type WorkspacePane,
  type WorkspaceTab,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'
import {
  useProjectTabLayout,
  type PreviewOwnerPorts,
  type ResolvePreviewOwner
} from './workspace-tab-presentation'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import {
  useWorkspaceComposerDrafts,
  WorkspaceComposerDraftsProvider
} from './workspace-composer-drafts'
import { usesUploadReferences } from '../../../../shared/uploads'
import { canDownloadArtifacts } from './browser-artifact-download'
import { TEAM_PROVIDER_TYPE } from '../../../../shared/team'
import type { ScheduleSummary } from '../../../../shared/session-schedules'
import { ScheduleStarterPanel } from './schedules/ScheduleStarterPanel'
import { ScheduleRunPanel } from './schedules/ScheduleRunPanel'
import { ImageEditingProvider } from './image-edit/ImageEditingProvider'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import {
  LibraryReferenceActionsContext,
  LibraryPreviewNavigationContext
} from './previews/library-reference-actions'
import { requestComposerFocus } from './composer-focus-events'
import type { LiteratureReference } from '../../../../shared/session-persistence'
import { NotebookMemoryNoticeBridge } from './NotebookMemoryNoticeBridge'
import { SessionDiagnosticsDialog } from './SessionDiagnosticsDialog'
import { sessionDiagnosticsAvailable } from '@/lib/session-diagnostics'
import type { SessionDiagnosticIdentity } from '../../../../shared/session-diagnostics'
import { sideChatBlock, sideChatBlockMessage } from './side-chat-availability'
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useTranslation } from 'react-i18next'
import type { NotebookSessionReference } from '../../../../shared/notebook'
import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import { useWorkspaceAgentRuntime } from '@/lib/acp/useWorkspaceAgentRuntime'
import { useWorkspaceOperationErrors } from '@/lib/acp/workspace-operation-error'
import { useWorkspaceElicitation } from '@/lib/acp/useWorkspaceElicitation'
import { usePreviewPersistence } from '@/lib/preview-persistence/preview-persistence'
import type { SessionWriteIssue } from '@/lib/session-persistence/session-write-recovery'
import {
  hydratePersistedSessionIfPresent,
  loadPersistedSession,
  retryPendingArtifactFinalization,
  saveSessionInOrder
} from '@/lib/session-persistence/session-persistence'
import { forkSession, sessionForkAvailable } from '@/lib/session-fork'
import { ensureSessionContentLoaded } from '@/lib/session-persistence/session-history'
import { exportSessionPackage, sessionPackageExportAvailable } from '@/lib/session-package-export'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import { createSessionActionBindings, isImportedSession } from './session-action-menu'
import { useMemoryStore } from '@/stores/memory-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useSessionPendingInteractions } from '@/hooks/useSessionPendingInteractions'
import type { ComputeResourceTarget } from '@/stores/preview-workbench-contract'
import {
  createNotebookPreviewItem,
  createProjectComputePreviewItem,
  createProjectFilesPreviewItem,
  createProjectLibraryPreviewItem,
  createProjectMarketplacePreviewItem,
  createSessionArtifactsPreviewItem,
  PROJECT_MARKETPLACE_PREVIEW_ID,
  PROJECT_COMPUTE_PREVIEW_ID,
  PROJECT_FILES_PREVIEW_ID,
  PROJECT_LIBRARY_PREVIEW_ID,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  projectSessionActionability,
  resolveWorkspaceElicitation,
  resolveRootPermissionPending,
  sessionAwaitsHistoryReplay
} from '@/stores/session-actionability'
import { toPersistedSession, useSessionStore } from '@/stores/session-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { useSpecialistStore } from '@/stores/specialist-store'
import {
  selectProjectSessionReviewLoadError,
  selectProjectSessionReviewSnapshot,
  selectProjectSessionReviews,
  useReviewStore
} from '@/stores/review-store'
import {
  assembleReviewRunRequest,
  suppressNextAutoReview,
  clearSuppressNextAutoReview
} from '@/lib/acp/workspace-events'
import { resolveEffectiveSpecialistSkills } from '@aipoch/specialists'
import { registerNotebookWhenProjectActive } from './notebook-preview-availability'
import { invalidateSessionNotebookCache } from './session-notebook-data'
import { hasCurrentRunningDelegatedAttempt } from '../../../../shared/delegated-work-projection'
import {
  appendArtifactMention,
  docArtifactCount,
  docIsEmpty,
  MAX_COMPOSER_ARTIFACT_MENTIONS
} from './composer/composer-doc'
import {
  buildSessionComposerHistory,
  buildStarterComposerHistory,
  starterHistorySessionSelector
} from './composer/composer-history'
import { ConversationPanel } from './ConversationPanel'
import { DISCUSSION_DRAFT_CONFLICT } from './workspace-session-actions'
import { useWorkspaceSessionDiscussion } from './workspace-session-discussion'
import { useConversationSubmissions } from './use-conversation-submissions'
import type { LibraryMentionScopeRequest } from './WorkspaceMessageItem'
import { ConversationExportDialog } from './ConversationExportDialog'
import { DeleteSessionDialog } from './DeleteSessionDialog'
import { DownloadProjectArtifactsDialog } from './DownloadProjectArtifactsDialog'
import { DownloadSessionArtifactsDialog } from './DownloadSessionArtifactsDialog'
import { SessionReproducibilityDialog } from './SessionReproducibilityDialog'
import { FilePreviewDialog } from './FilePreviewDialog'
import { PreviewPdfOwnerContext } from './use-pdf-context-action'
import { EditSessionDialog } from './EditSessionDialog'
import { SessionNotebookDialog } from './SessionNotebookDialog'
import { BookmarksProvider } from './bookmarks/BookmarksProvider'
import { PdfAnnotationsProvider } from './pdf-annotations/PdfAnnotationsProvider'
import { JobDetailModal } from '@/components/JobDetailModal'
import { Alert } from '@/components/ui/alert'
import { useProjectFormDialog } from '@/hooks/useProjectFormDialog'
import { startWslSetupConversation } from '@/lib/wsl-support-handoff'
import { ProjectFormDialog } from '../home/ProjectFormDialog'
import { getVisiblePermissionRequests } from './session-permissions'
import { WorkspaceSidebarContainer } from './WorkspaceSidebarContainer'
import { WorkspacePanelLayout } from './workspace-panel-layout'
import type { RestoredPlanResponder } from './session-plan/SessionPlanSurfaces'
import { useWorkspaceComposerController } from './workspace-composer-controller'
import { useAgentAuthenticationRecovery } from './use-agent-authentication-recovery'
import { useWorkspaceConversationController } from './workspace-conversation-controller'
import { useWorkspaceSessionController } from './workspace-session-controller'
import { useWorkspaceBranchSwitchGuard } from './use-workspace-branch-switch-guard'
import { useSideChatController } from './use-side-chat-controller'
import { isSaveAsSkillRunning, resolveSaveAsSkillAvailability } from './save-as-skill-availability'
import { createWorkspaceComputeHostAccessController } from './workspace-compute-host-access-controller'
import { useWorkspaceSessionAgentConfiguration } from './workspace-session-agent-configuration-controller'
import { resolveWorkspaceAgentControlAvailability } from './workspace-agent-control-availability'
import { useWorkspaceSessionDelegationControlOwner } from './workspace-session-delegation-control-owner'
import { VISION_MODEL_NOT_CONFIGURED_MESSAGE } from '../../../../shared/failure/messages'
import { annotationValidationMessage } from './annotations/annotation-validation-message'
import { annotationRequiresImageInput } from '../../../../shared/annotations'

type WorkspacePageProps = {
  isSessionPersistenceHydrated: boolean
  isSessionPersistenceReady: boolean
  sessionLoadErrorsBySession?: Readonly<Record<string, string>>
  retrySessionLoad?: (projectId: string, sessionId: string) => void
  persistenceBlockedSessionIds?: readonly string[]
  persistenceWriteIssues?: readonly SessionWriteIssue[]
  onRetryPersistence?: (target: string) => void
  onContinueAfterSizeLimit?: (target: string) => void
  onDiscardPersistence?: (issue: SessionWriteIssue) => void
  onSessionSizeLimit?: (sessionId: string) => void
  canDeleteConversations: boolean
  isPreviewPresentationActive?: boolean
}

type ManualReviewRequestState = Readonly<{
  pending: boolean
  error: string | null
  errorOccurredAt?: number
}>

const newConversationDraftKeyFor = (projectId: string): string => `new:${projectId}`
const OPEN_DIALOG_SELECTOR =
  '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'
const planProjectionRecoveryPorts = {
  getProjection: (projectId: string, sessionId: string) =>
    window.api.acp.getPlanProjection(projectId, sessionId),
  getSession: (sessionId: string) =>
    useSessionStore.getState().sessions.find((session) => session.id === sessionId),
  setProjection: (
    sessionId: string,
    projection: NonNullable<ChatSession['activePlanProjection']>
  ) => useSessionStore.getState().setActivePlanProjection(sessionId, projection),
  finishRun: (sessionId: string) => useSessionStore.getState().finishRun(sessionId)
}

const persistBookmarkSessionTextSource = async (
  projectId: string,
  sessionId: string
): Promise<void> => {
  const state = useSessionStore.getState()
  const session = state.sessions.find(
    (candidate) => candidate.id === sessionId && candidate.projectId === projectId
  )
  if (!session || session.isPending || session.packageOrigin) {
    throw new Error('Bookmark Session is not available.')
  }
  await saveSessionInOrder(toPersistedSession(session, state.streamingMessages))
}

type ConversationLayoutOptions = {
  isPreviewPanelCollapsed: boolean
  togglePreviewPanel: () => void
  openMobileSidebar: () => void
}
const SecondaryConversation = ({
  render,
  togglePreviewPanel
}: {
  render: (options: ConversationLayoutOptions) => React.JSX.Element
  togglePreviewPanel: () => void
}): React.JSX.Element =>
  render({ isPreviewPanelCollapsed: false, togglePreviewPanel, openMobileSidebar: () => {} })

type OwnerProps = WorkspacePageProps & {
  paneTab?: WorkspaceTab
  primaryPane: WorkspacePane
  layoutTabs: WorkspaceTabs
  ownsMentionTarget: boolean
  onComposerFocus: () => void
  secondary?: boolean
  secondaryConversation?: React.ReactNode
  secondaryTab?: WorkspaceTab
  secondaryPreviewOwner?: PreviewOwner
  registerPreviewOwner?: (owner: PreviewOwner) => () => void
}

type PreviewOwner = {
  tab?: WorkspaceTab
  bind: (isCurrent: () => boolean) => PreviewOwnerPorts
}

const isConversationTab = (
  tab: WorkspaceTab | undefined
): tab is Exclude<WorkspaceTab, `preview:${string}`> =>
  tab !== undefined && !tab.startsWith('preview:')

// Visibility belongs to the workspace, not OS focus. A minimized window can
// still own a conversation while the user reads its results elsewhere.
const publishForegroundSessions = (sessions: string[]): void => {
  void window.api?.acp?.setForegroundSessions?.(sessions).catch(() => {
    // Retention is best effort. An unavailable desktop runtime can still resume normally.
  })
}

const WorkspacePage = (props: WorkspacePageProps): React.JSX.Element => {
  const project = useNavigationStore((state) => state.activeProjectId) ?? ''
  const { layout, selected } = useProjectTabLayout(project, props.isSessionPersistenceHydrated)
  const mobile = useMediaQuery('(max-width: 767px)')
  usePreviewPersistence(project || undefined, props.isSessionPersistenceReady)
  const previewItems = usePreviewWorkbenchStore((state) => state.items)
  const left = layout.conversation.active
  const right = layout.preview.active
  const rightChat = isConversationTab(right) ? right : undefined
  const leftChat = isConversationTab(left) ? left : undefined
  const selectedTab = selected && sessionTab(selected)
  const [lastVisibleChats, setLastVisibleChats] = useState({
    project,
    left: leftChat,
    right: rightChat
  })
  const previousLeft = lastVisibleChats.project === project ? lastVisibleChats.left : undefined
  const previousRight = lastVisibleChats.project === project ? lastVisibleChats.right : undefined
  if (
    lastVisibleChats.project !== project ||
    (leftChat && leftChat !== previousLeft) ||
    (rightChat && rightChat !== previousRight)
  ) {
    setLastVisibleChats({
      project,
      left: leftChat ?? previousLeft,
      right: rightChat ?? previousRight
    })
  }
  // A preview can hide a conversation in either pane. Keep its owner available for the
  // preview and for local message edits when the conversation tab is shown again.
  const hiddenConversation = (
    pane: WorkspacePane,
    active?: WorkspaceTab
  ): WorkspaceTab | undefined => {
    if (mobile || !active?.startsWith('preview:')) return undefined
    const tabs = layout[pane].tabs
    const item = previewItems.find(({ id }) => id === tabId(active))
    const sourceTab = item?.sessionId && sessionTab(item.sessionId)
    if (sourceTab && tabs.includes(sourceTab)) return sourceTab
    const previous = pane === 'conversation' ? previousLeft : previousRight
    if (previous && tabs.includes(previous)) return previous
    if (selectedTab && tabs.includes(selectedTab)) return selectedTab
    return tabs.find(isConversationTab)
  }
  const ownedLeftChat = leftChat ?? hiddenConversation('conversation', left)
  const ownedRightChat = rightChat ?? hiddenConversation('preview', right)
  const primaryPane = !mobile && !ownedLeftChat && ownedRightChat ? 'preview' : 'conversation'
  const singleChat = ownedLeftChat ?? ownedRightChat
  // Runtime admission and recovery can replace the selected identity before layout reconciliation.
  // Use that identity immediately to keep the first-send panel and one-shot draft prefills alive.
  const bindingReplaced = useSessionStore(
    (state) =>
      !!singleChat?.startsWith('session:') &&
      !state.sessions.some((session) => session.id === tabId(singleChat))
  )
  const primary =
    !mobile && ownedLeftChat && ownedRightChat
      ? ownedLeftChat
      : selectedTab &&
          (!singleChat ||
            ((singleChat.startsWith('draft:') || bindingReplaced) &&
              !tabPane(layout, selectedTab)) ||
            mobile)
        ? selectedTab
        : !selected && primaryPane === 'conversation' && !singleChat?.startsWith('draft:')
          ? draftTab(project)
          : (singleChat ?? draftTab(project))
  const { settingsByTab: draftSettings } = useWorkspaceComposerDrafts()
  const settingsFor = (
    tab?: WorkspaceTab
  ): ReturnType<typeof createTabDraftSettings>['store'] | undefined => {
    if (!tab?.startsWith('draft:')) return undefined
    let settings = draftSettings.get(tab)
    if (!settings) {
      settings = createTabDraftSettings(project, newConversationDraftKeyFor(tabId(tab)))
      draftSettings.set(tab, settings)
    }
    return settings.store
  }
  useEffect(() => {
    for (const tab of draftSettings.keys()) {
      if (
        !Object.values(useWorkspaceTabs.getState().projects).some((projectTabs) =>
          tabPane(projectTabs, tab)
        )
      ) {
        draftSettings.get(tab)?.dispose()
        draftSettings.delete(tab)
      }
    }
  }, [draftSettings, layout])
  const revision = useNavigationStore((state) => state.explicitNavigationRevision)
  const [focus, setFocus] = useState<{ tab: WorkspaceTab; revision: number; selected?: string }>()
  const focusedTab =
    focus?.revision === revision &&
    focus.selected === selected &&
    ((focus.tab === primary && (mobile || !left?.startsWith('preview:'))) ||
      focus.tab === rightChat)
      ? focus.tab
      : undefined
  const mentionTarget =
    focusedTab ??
    (!mobile && rightChat && (!leftChat || selectedTab === rightChat) ? rightChat : primary)
  const focusComposer = (tab?: WorkspaceTab): void => {
    if (tab && focusedTab !== tab) setFocus({ tab, revision, selected })
  }
  const [secondaryPreviewOwner, setSecondaryPreviewOwner] = useState<PreviewOwner>()
  const registerPreviewOwner = useCallback((owner: PreviewOwner) => {
    setSecondaryPreviewOwner(owner)
    return () => setSecondaryPreviewOwner((current) => (current === owner ? undefined : current))
  }, [])
  const secondaryTab = !mobile && ownedLeftChat ? ownedRightChat : undefined
  // A replacement desktop service needs the current selection even if no tab changed.
  const connectedEpoch = useDesktopRuntimeRecoveryStore((state) =>
    state.phase === 'connected' ? state.epoch : undefined
  )
  useEffect(() => {
    if (connectedEpoch === undefined) return
    const sessions = new Set<string>()
    for (const tab of [primary, secondaryTab]) {
      if (tab?.startsWith('session:') && (tab === selectedTab || tab === left || tab === right)) {
        sessions.add(tabId(tab))
      }
    }
    publishForegroundSessions([...sessions])
  }, [primary, secondaryTab, selectedTab, left, right, connectedEpoch])
  useEffect(() => () => publishForegroundSessions([]), [])

  const secondaryConversation = secondaryTab ? (
    <DraftSettingsContext.Provider value={settingsFor(secondaryTab)}>
      <WorkspaceComposerDraftsProvider>
        <WorkspaceConversationOwner
          {...props}
          paneTab={secondaryTab}
          ownsMentionTarget={mentionTarget === secondaryTab}
          onComposerFocus={() => focusComposer(secondaryTab)}
          primaryPane="preview"
          layoutTabs={layout}
          registerPreviewOwner={registerPreviewOwner}
          secondary
        />
      </WorkspaceComposerDraftsProvider>
    </DraftSettingsContext.Provider>
  ) : undefined
  return (
    <DraftSettingsContext.Provider value={settingsFor(primary || undefined)}>
      <WorkspaceConversationOwner
        {...props}
        primaryPane={primaryPane}
        ownsMentionTarget={mentionTarget === primary}
        onComposerFocus={() => focusComposer(primary || undefined)}
        layoutTabs={layout}
        paneTab={primary ?? (selected ? sessionTab(selected) : undefined)}
        secondaryConversation={secondaryConversation}
        secondaryTab={secondaryTab}
        secondaryPreviewOwner={secondaryPreviewOwner}
      />
    </DraftSettingsContext.Provider>
  )
}
const WorkspaceConversationOwner = ({
  paneTab,
  primaryPane,
  layoutTabs,
  ownsMentionTarget,
  onComposerFocus,
  secondary = false,
  secondaryConversation,
  secondaryTab,
  secondaryPreviewOwner,
  registerPreviewOwner,
  isSessionPersistenceHydrated,
  isSessionPersistenceReady,
  sessionLoadErrorsBySession = {},
  retrySessionLoad,
  persistenceBlockedSessionIds = [],
  persistenceWriteIssues = [],
  onRetryPersistence,
  onContinueAfterSizeLimit,
  onDiscardPersistence,
  onSessionSizeLimit = () => undefined,
  canDeleteConversations,
  isPreviewPresentationActive = true
}: OwnerProps): React.JSX.Element => {
  const { t } = useTranslation()
  const conversationSubmissions = useConversationSubmissions()
  // The active project scopes which sessions are visible and stamps newly created ones. The workspace
  // is only reachable via openProject/openSession (which set it); '' is a defensive sentinel that
  // matches no session and triggers the redirect below.
  const activeProjectId = useNavigationStore((state) => state.activeProjectId)
  const pendingCustomizePrefill = useNavigationStore((state) =>
    secondary ? undefined : state.pendingCustomizePrefill
  )
  const pendingLiteratureReviewPrefill = useNavigationStore((state) =>
    secondary ? undefined : state.pendingLiteratureReviewPrefill
  )
  const pendingWslSupportPrefill = useNavigationStore((state) =>
    secondary ? undefined : state.pendingWslSupportPrefill
  )

  const consumeCustomizePrefill = useNavigationStore((state) => state.consumeCustomizePrefill)
  const consumeLiteratureReviewPrefill = useNavigationStore(
    (state) => state.consumeLiteratureReviewPrefill
  )
  const consumeWslSupportPrefill = useNavigationStore((state) => state.consumeWslSupportPrefill)
  const consumeArtifactMention = useNavigationStore((state) => state.consumeArtifactMention)
  const setArtifactMentionAvailability = useNavigationStore(
    (state) => state.setArtifactMentionAvailability
  )
  const goHome = useNavigationStore((state) => state.goHome)
  const openSettings = useSettingsStore((state) => state.openSettings)
  const defaultPermissionProfile = useSettingsStore((state) => state.defaultPermissionProfile)
  const settingsSkills = useSettingsStore((state) => state.skills)
  const catalogSkills = useMemo(
    () => settingsSkills.filter((skill) => skill.available !== false),
    [settingsSkills]
  )
  const loadSkills = useSettingsStore((state) => state.loadSkills)
  const pendingCredentialRequests = useSettingsStore((state) => state.pendingCredentialRequests)
  const pendingInteractionFactsBySession = useSessionPendingInteractions()
  const selectedAgentFrameworkId = useSettingsStore((state) => state.agentFrameworkId)
  const agentFrameworks = useSettingsStore((state) => state.agentFrameworks)
  const memoryGloballyEnabled = useMemoryStore((state) => state.enabled)
  const loadMemory = useMemoryStore((state) => state.load)
  const listenForMemoryChanges = useMemoryStore((state) => state.listen)
  // The store starts disabled, so new conversations fail closed until the global setting loads.
  const isGlobalMemoryEnabled = memoryGloballyEnabled
  const scopedProjectId = activeProjectId ?? ''
  const navigationRevision = useNavigationStore((state) => state.explicitNavigationRevision)
  const [scheduleSelection, setScheduleSelection] = useState<{
    task: ScheduleSummary
    navigationRevision: number
  }>()
  const scheduleDetail =
    scheduleSelection?.navigationRevision === navigationRevision
      ? scheduleSelection.task
      : undefined
  const setScheduleDetail = (task?: ScheduleSummary): void =>
    setScheduleSelection(
      task
        ? { task, navigationRevision: useNavigationStore.getState().explicitNavigationRevision }
        : undefined
    )
  const scheduleScope = useNavigationStore((state) => state.scheduleScope)
  const scheduleProject = scheduleScope?.projectId
  const activeProject = useProjectStore((state) =>
    state.projects.find((project) => project.id === scopedProjectId)
  )
  const isProjectListLoaded = useProjectStore((state) => state.isLoaded)
  const projectLoadError = useProjectStore((state) => state.loadError)
  const discardInvalidProject = useNavigationStore((state) => state.discardInvalidProject)

  const specialistItems = useSpecialistStore((state) => state.items)
  const specialistCatalogLoaded = useSpecialistStore((state) => state.isLoaded)
  const loadSpecialists = useSpecialistStore((state) => state.load)
  const selectedSessionId = paneTab?.startsWith('session:') ? tabId(paneTab) : undefined
  useEffect(() => {
    return selectedSessionId ? registerSessionHistoryReader(selectedSessionId) : undefined
  }, [selectedSessionId])
  const newConversationDraftKey = newConversationDraftKeyFor(
    paneTab?.startsWith('draft:') ? tabId(paneTab) : scopedProjectId
  )
  const currentDraftKey = selectedSessionId ?? newConversationDraftKey
  const pendingArtifactMention = useNavigationStore((state) =>
    state.pendingArtifactMentionTarget
      ? state.pendingArtifactMentionTarget === currentDraftKey
        ? state.pendingArtifactMention
        : undefined
      : ownsMentionTarget
        ? state.pendingArtifactMention
        : undefined
  )
  const clearSelection = useSessionStore((state) => state.clearSelection)
  const setAutoReviewEnabled = useSessionStore((state) => state.setAutoReviewEnabled)
  const setFixLoopActive = useSessionStore((state) => state.setFixLoopActive)
  const previewItems = usePreviewWorkbenchStore((state) => state.items)
  const previewPanelState = usePreviewWorkbenchStore((state) => state.panelState)
  const previewOpenRequestVersion = usePreviewWorkbenchStore((state) => state.openRequestVersion)
  const activePreviewItemId = usePreviewWorkbenchStore((state) => state.activeItemId)
  const activePreviewProjectId = usePreviewWorkbenchStore((state) => state.activeProjectId)
  const pendingLibraryMention = useRef<{
    projectId: string
    scope: LibraryMentionScopeRequest
  } | null>(null)
  const fileDialogItem = usePreviewWorkbenchStore((state) => state.fileDialogItem)
  const togglePreviewPanel = usePreviewWorkbenchStore((state) => state.togglePanel)
  const projectFormDialog = useProjectFormDialog()
  const [projectFileCount, setProjectFileCount] = useState<{
    projectId: string
    total: number
    complete: boolean
  } | null>(null)
  const activeProjectFileCount =
    projectFileCount && projectFileCount.projectId === activeProjectId ? projectFileCount : null
  const canCollectProjectArtifacts =
    activeProjectFileCount === null ||
    !activeProjectFileCount.complete ||
    activeProjectFileCount.total > 0
  useEffect(() => {
    const projectFilesApi = window.api?.projectFiles
    if (!activeProjectId || !projectFilesApi) {
      return
    }

    let cancelled = false
    let requestVersion = 0
    const refresh = async (): Promise<void> => {
      const request = ++requestVersion
      try {
        const overview = await projectFilesApi.getOverview({ projectId: activeProjectId })
        if (!cancelled && request === requestVersion) {
          setProjectFileCount({
            projectId: activeProjectId,
            total: overview.totalCount,
            complete: overview.isIndexComplete
          })
        }
      } catch {
        // An unavailable index is not authoritative; leave the menu item in its previous state.
      }
    }
    void refresh()

    const removeChangedListener = projectFilesApi.onChanged((event) => {
      if (event.projectId === activeProjectId) void refresh()
    })

    return () => {
      cancelled = true
      removeChangedListener()
    }
  }, [activeProjectId])

  // The menu item opens the checklist dialog, which owns the collect-then-save orchestration;
  // this state mirrors "download in flight" (reported by the dialog) so the menu item stays
  // disabled as the first defense.
  const [isDownloadingProjectArtifacts, setIsDownloadingProjectArtifacts] = useState(false)
  const [isProjectDownloadOpen, setIsProjectDownloadOpen] = useState(false)
  const [diagnosticSession, setDiagnosticSession] = useState<SessionDiagnosticIdentity>()
  const openDiagnostics = (session: ChatSession): void =>
    setDiagnosticSession({
      projectId: session.projectId,
      sessionId: session.pendingBindingSessionId ?? session.pendingDiagnosticSessionId ?? session.id
    })
  const [checkSession, setCheckSession] = useState<ChatSession>()
  const [artifactFinalizationRetry, setArtifactFinalizationRetry] = useState<{
    sessionId: string
    promptMessageId: string
  }>()
  const [manualReviewRequests, setManualReviewRequests] = useState<
    Record<string, ManualReviewRequestState>
  >({})
  const previewFocusFallbackRef = useRef<HTMLElement>(null)
  const sessionInfoReturnFocusRef = useRef<HTMLElement | null>(null)
  const packageBusy = usePackageOperationStore((state) => packageOperationActive(state.operation))
  const manualReviewPendingSessionIdsRef = useRef(new Set<string>())
  const syncPreviewPanelState = usePreviewWorkbenchStore((state) => state.syncPanelState)
  const runtime = useWorkspaceAgentRuntime()
  const {
    actionError,
    clearActionError,
    pendingPermissions,
    pendingElicitations,
    permissionProfiles,
    permissionGrants,
    contextUsageBySession,
    delegatedWorkUnavailableBySession = {},
    promptInFlightSessionIds = [],
    sendPreparationInFlightSessionIds = [],
    saveAsSkillInFlightSessionIds = [],
    nativeContextCompactionSessionIds,
    sessionCleanups,
    compactContext,
    respondToPermission,
    setPermissionProfile,
    revokePermissionGrant
  } = runtime
  const projectSessionCleanups = Object.values(sessionCleanups).filter(
    (cleanup) => cleanup.projectId === scopedProjectId
  )
  const { respondToElicitation } = useWorkspaceElicitation(
    runtime.resolveSessionRuntimeSelection,
    runtime.respondToElicitation,
    onSessionSizeLimit
  )

  const [permissionOverride, setNewConversationPermissionProfile] = useDraftSetting('permission')
  const newConversationPermissionProfile = permissionOverride ?? defaultPermissionProfile
  const [newConversationAutoReviewEnabled, setNewConversationAutoReviewEnabled] =
    useDraftSetting('autoReview')
  const [newConversationMemoryPreference, setNewConversationMemoryPreference] =
    useDraftSetting('memory')
  const newConversationMemoryEnabled =
    isGlobalMemoryEnabled && (newConversationMemoryPreference ?? true)
  const [newConversationEnabledComputeHosts, setNewConversationEnabledComputeHosts] =
    useDraftSetting('enabledHosts')
  const [newConversationSelectedComputeHosts, setNewConversationSelectedComputeHosts] =
    useDraftSetting('selectedHosts')
  const [notebookReferences, setNotebookReferences] = useState<
    Record<string, NotebookSessionReference>
  >({})

  useEffect(() => {
    if (secondary) return
    void loadMemory()
    return listenForMemoryChanges()
  }, [secondary, listenForMemoryChanges, loadMemory])

  // The selected session is the only conversation rendered in the center panel. Selecting it by
  // id (instead of deriving it from the full list) keeps chunk commits for other sessions from
  // re-rendering the page. In-flight streaming text lives in the store's streaming slice, so pure
  // text-growth ticks keep even the active session's identity stable and this selector bails out.
  const storedActiveSession = useSessionStore((state) => {
    if (activeProject?.archivedAt !== undefined) return undefined
    const selected = state.sessions.find((session) => session.id === selectedSessionId)
    if (!selected || selected.projectId !== scopedProjectId || selected.archivedAt !== undefined) {
      return undefined
    }
    return selected
  })
  const persistedReviewSnapshot = useReviewStore((state) => {
    if (!storedActiveSession) return undefined
    return selectProjectSessionReviewSnapshot(
      state.reviewsBySession,
      storedActiveSession.projectId,
      storedActiveSession.id,
      state.loadedReviewSessions
    )
  })
  const reviewLoadError = useReviewStore((state) =>
    selectProjectSessionReviewLoadError(
      state.loadErrorsBySession,
      storedActiveSession?.projectId,
      storedActiveSession?.id
    )
  )
  const hasPersistedActiveFixLoop = useReviewStore((state) => {
    if (!storedActiveSession) return false
    return selectProjectSessionReviews(
      state.reviewsBySession,
      storedActiveSession.projectId,
      storedActiveSession.id
    ).some(
      (review) =>
        review.lifecycle === 'running' &&
        review.checks.some((check) => check.status === 'warn' || check.status === 'fail')
    )
  })
  const activeSession = useMemo(
    () =>
      storedActiveSession && hasPersistedActiveFixLoop && !storedActiveSession.fixLoopActive
        ? { ...storedActiveSession, fixLoopActive: true }
        : storedActiveSession,
    [hasPersistedActiveFixLoop, storedActiveSession]
  )
  const persistenceIssue =
    activeSession &&
    persistenceWriteIssues.find(
      (issue) =>
        issue.sessionId === activeSession.id &&
        (!issue.projectId || issue.projectId === activeSession.projectId)
    )
  const activeSessionLoadError = activeSession
    ? sessionLoadErrorsBySession[`${activeSession.projectId}\0${activeSession.id}`]
    : undefined
  // Preserve the new composer through its pending-to-durable Session binding. Other
  // selections still remount the panel so local dialogs/details cannot cross Sessions.
  const panelSessionId = activeSession?.id
  const [panelIdentity, setPanelIdentity] = useState(() => ({
    projectId: scopedProjectId,
    sessionId: panelSessionId,
    pendingMessageId: activeSession?.isPending ? activeSession.messages[0]?.id : undefined,
    generation: 0
  }))
  if (panelIdentity.projectId !== scopedProjectId || panelIdentity.sessionId !== panelSessionId) {
    const bindsPendingConversation =
      panelIdentity.pendingMessageId !== undefined &&
      activeSession?.messages[0]?.id === panelIdentity.pendingMessageId &&
      !useSessionStore.getState().sessions.some((session) => session.id === panelIdentity.sessionId)
    const continuesComposer =
      panelIdentity.projectId === scopedProjectId && bindsPendingConversation
    setPanelIdentity({
      projectId: scopedProjectId,
      sessionId: panelSessionId,
      pendingMessageId: activeSession?.isPending ? activeSession.messages[0]?.id : undefined,
      generation: panelIdentity.generation + (continuesComposer ? 0 : 1)
    })
  }
  const isReviewHistoryUnavailable =
    storedActiveSession !== undefined &&
    (persistedReviewSnapshot === undefined || reviewLoadError !== undefined)
  const {
    activeAgentConfiguration,
    agentConfigurationUnavailable,
    supportsImageInput,
    changeAgentConfiguration,
    resetNewConversationConfiguration
  } = useWorkspaceSessionAgentConfiguration(activeSession)
  // Starter history is only consumed when no session is active, so this subscription collapses to
  // a stable empty list while a session is selected — background session updates then never
  // re-render the page through it.
  const hideStarterHistory = activeSession !== undefined || activeProject?.archivedAt !== undefined
  const starterHistorySessions = useSessionStore(
    useShallow(starterHistorySessionSelector(scopedProjectId, hideStarterHistory))
  )
  const composerHistoryEntries = useMemo(
    () =>
      activeSession
        ? buildSessionComposerHistory(activeSession)
        : buildStarterComposerHistory(starterHistorySessions),
    [activeSession, starterHistorySessions]
  )
  // Composer ports are lazy event-time callbacks. The controller does not invoke them while its hook
  // initializes, so the composer owner below is established before any archive/delete action can run.
  const sessionController = useWorkspaceSessionController({
    activeSession,
    selectedSessionId,
    isPersistenceHydrated: isSessionPersistenceHydrated,
    isPersistenceReady: isSessionPersistenceReady,
    canDeleteConversations,
    specialistCatalogLoaded,
    specialistItems,
    loadSpecialists,
    promptInFlightSessionIds,
    sendPreparationInFlightSessionIds,
    saveAsSkillInFlightSessionIds,
    hasUnfinishedTransfers: (sessionId) => composer.lifecycle.hasUnfinishedTransfers(sessionId),
    beginSessionDeletion: (sessionId) => composer.lifecycle.beginSessionDeletion(sessionId),
    settleSessionDeletion: (sessionId, deleted) =>
      composer.lifecycle.settleSessionDeletion(sessionId, deleted),
    deleteSession: runtime.deleteSession,
    onSessionSizeLimit
  })
  const deleteSessionProjectName = useProjectStore(
    (state) =>
      state.projects.find(
        (project) => project.id === sessionController.view.dialogs.delete?.session.projectId
      )?.name
  )
  const exportConversationSessionId = sessionController.view.dialogs.exportConversation?.id
  const currentExportConversationSession = useSessionStore((state) =>
    state.sessions.find((session) => session.id === exportConversationSessionId)
  )
  const historySpecialistId = sessionController.view.specialist.historyId
  const activeSpecialistId = activeSession?.specialistId
  const catalogSkillIds = useMemo(
    () => new Set(catalogSkills.map((skill) => skill.id)),
    [catalogSkills]
  )
  const historyAllowedSkillIds = useMemo(() => {
    if (historySpecialistId === undefined) return undefined
    const specialist = specialistItems.find(
      (item) => item.kind === 'custom' && item.enabled && item.id === historySpecialistId
    )
    if (specialist?.kind !== 'custom') return new Set<string>()
    const effective = resolveEffectiveSpecialistSkills(
      specialist,
      catalogSkills.map((skill) => ({
        id: skill.id,
        frameworkName: skill.source === 'featured' ? skill.id : skill.name,
        displayName: skill.name
      }))
    )
    return effective.kind === 'specialist' ? new Set(effective.skillIds) : new Set<string>()
  }, [catalogSkills, historySpecialistId, specialistItems])
  const activeSpecialistAllowedSkillIds = useMemo(() => {
    if (activeSpecialistId === undefined) return undefined
    const specialist = specialistItems.find(
      (item) => item.kind === 'custom' && item.enabled && item.id === activeSpecialistId
    )
    if (specialist?.kind !== 'custom') return new Set<string>()
    const effective = resolveEffectiveSpecialistSkills(
      specialist,
      catalogSkills.map((skill) => ({
        id: skill.id,
        frameworkName: skill.source === 'featured' ? skill.id : skill.name,
        displayName: skill.name
      }))
    )
    return effective.kind === 'specialist' ? new Set(effective.skillIds) : new Set<string>()
  }, [activeSpecialistId, catalogSkills, specialistItems])
  const activeSessionHasSendPreparation = activeSession
    ? sendPreparationInFlightSessionIds.includes(activeSession.id)
    : false
  const activeSessionSaveAsSkillPending = activeSession
    ? saveAsSkillInFlightSessionIds.includes(activeSession.id)
    : false
  const activeSessionHasRuntimeInteraction = activeSession
    ? promptInFlightSessionIds.includes(activeSession.id) ||
      activeSessionHasSendPreparation ||
      activeSessionSaveAsSkillPending
    : false
  const importedSession = !!activeSession && isImportedSession(activeSession)
  const canEditDraft =
    isSessionPersistenceReady &&
    !importedSession &&
    !activeSessionHasSendPreparation &&
    activeSession?.status !== 'waiting-plan-approval'
  const recoveryPhase = useDesktopRuntimeRecoveryStore((state) => state.phase)
  const [hadPersistenceReady, setHadPersistenceReady] = useState(isSessionPersistenceReady)
  if (isSessionPersistenceReady && !hadPersistenceReady) setHadPersistenceReady(true)
  // The local draft is already scoped and persisted independently of the service. Keep its editor
  // focusable while reconnecting; submission, attachments and session mutations keep their gates.
  const canEditLocalDraft =
    canEditDraft ||
    (hadPersistenceReady &&
      recoveryPhase !== 'connected' &&
      !importedSession &&
      !activeSessionHasSendPreparation &&
      activeSession?.status !== 'waiting-plan-approval')
  const composerHistoryPolicy = useMemo(
    () => ({
      catalogSkillIds,
      allowedSkillIds: historyAllowedSkillIds,
      skillCatalogReady: catalogSkills.length > 0 || !window.api?.settings?.listSkills,
      refreshSkillCatalog: Boolean(window.api?.settings?.listSkills),
      specialistCatalogReady: specialistCatalogLoaded,
      specialistId: historySpecialistId,
      loadSkills,
      loadSpecialists
    }),
    [
      catalogSkillIds,
      catalogSkills.length,
      historyAllowedSkillIds,
      historySpecialistId,
      loadSkills,
      loadSpecialists,
      specialistCatalogLoaded
    ]
  )
  const composer = useWorkspaceComposerController({
    currentDraftKey,
    drivesPreview: !secondary,
    newConversationDraftKey,
    activeProjectId,
    pendingCustomizePrefill,
    pendingWslSupportPrefill,
    onCustomizePrefillApplied: sessionController.actions.resetNewConversationSpecialist,
    onWslSupportPrefillApplied: sessionController.actions.resetNewConversationSpecialist,
    historyEntries: composerHistoryEntries,
    activeSession,
    historyPolicy: composerHistoryPolicy,
    canStageAttachments: canEditDraft,
    supportsImageInput,
    uploadReferencesEnabled: usesUploadReferences(
      activeSession?.agentFrameworkId ?? selectedAgentFrameworkId
    ),
    uploads: window.api.uploads,
    onSessionSizeLimit
  })
  const { doc: draftDoc, error: composerError } = composer.view
  const attachmentError = composerError === DISCUSSION_DRAFT_CONFLICT ? null : composerError
  const {
    changeDoc: changeComposerDraftDoc,
    setError: setAttachmentError,
    setPreviewError
  } = composer.actions
  const savingDiscussion = useWorkspaceSessionDiscussion({
    composer,
    draftKey: currentDraftKey,
    editable: canEditDraft
  })
  const delegationControl = useWorkspaceSessionDelegationControlOwner({
    activeSession,
    selectedSessionId,
    selectedFrameworkId: selectedAgentFrameworkId,
    frameworks: agentFrameworks,
    setError: setAttachmentError,
    onSessionSizeLimit
  })
  const previewAnnotations = {
    activeAnnotations: composer.view.annotations,
    onAddAnnotation: (annotation: Parameters<typeof composer.actions.addAnnotation>[0]) => {
      if (annotationRequiresImageInput(annotation) && supportsImageInput !== true) {
        setPreviewError(VISION_MODEL_NOT_CONFIGURED_MESSAGE)
        return 'visual-model-required' as const
      }
      const error = composer.actions.addAnnotation(annotation)
      setPreviewError(error ? annotationValidationMessage(error, t) : null)
      return error
    },
    onUpdateAnnotationNote: composer.actions.updateAnnotationNote,
    onRemoveAnnotation: composer.actions.removeAnnotation,
    onUndoAnnotation: composer.actions.undo,
    onRedoAnnotation: composer.actions.redo,
    onAnnotationError: (error: Parameters<typeof annotationValidationMessage>[0]) =>
      setPreviewError(
        error === 'visual-model-required'
          ? VISION_MODEL_NOT_CONFIGURED_MESSAGE
          : annotationValidationMessage(error, t)
      ),
    onLinkReadingContext: composer.actions.linkReadingContext,
    onUnlinkReadingContext: composer.actions.unlinkReadingContext
  }

  const sideChat = useSideChatController(
    activeSession ? { sessionId: activeSession.id, projectId: activeSession.projectId } : undefined
  )
  const awaitsHistoryReplay = sessionAwaitsHistoryReplay(activeSession)
  const sideChatDisabledReason =
    sideChatBlockMessage(
      sideChatBlock({
        action: 'send',
        parent: activeSession,
        persistenceReady:
          isSessionPersistenceReady &&
          !persistenceBlockedSessionIds.includes(activeSession?.id ?? '')
      }),
      t
    ) ?? sideChat.unavailableReason

  const canArchiveSession = sessionController.lifecycle.canArchive
  const visiblePermissionRequests = useMemo(
    () =>
      getVisiblePermissionRequests(
        pendingPermissions,
        activeSession?.id,
        activeSession?.conversationGraph
      ),
    [activeSession?.conversationGraph, activeSession?.id, pendingPermissions]
  )
  const visibleCredentialRequests = useMemo(
    () =>
      activeSession
        ? pendingCredentialRequests.filter(
            (request) => request.sessionId === activeSession.id && !request.closed
          )
        : [],
    [activeSession, pendingCredentialRequests]
  )
  const activeSessionActionability = activeSession
    ? projectSessionActionability(activeSession, {
        rootPermissionPending:
          pendingInteractionFactsBySession.get(activeSession.id)?.rootPermissionPending ||
          resolveRootPermissionPending(pendingPermissions, activeSession.id),
        elicitationPending: resolveWorkspaceElicitation(activeSession, pendingElicitations)
          .elicitationPending,
        credentialPending: visibleCredentialRequests.length > 0,
        presentedWaitReason: pendingInteractionFactsBySession.get(activeSession.id)
          ?.rootPermissionPending
          ? 'waiting-permission'
          : visibleCredentialRequests.length > 0
            ? 'waiting-for-user'
            : undefined
      })
    : undefined
  const activeNotebookReference = activeSession ? notebookReferences[activeSession.id] : undefined
  const activePermissionProfile =
    activeSession?.permissionProfile ?? newConversationPermissionProfile
  const activePermissionProfileState = activeSession
    ? permissionProfiles?.[activeSession.id]
    : undefined
  const activePermissionGrants = activeSession ? (permissionGrants?.[activeSession.id] ?? []) : []
  const activeContextUsage = activeSession
    ? (contextUsageBySession?.[activeSession.id] ?? activeSession.contextUsage)
    : undefined
  const activeSessionSupportsNativeCompaction = activeSession
    ? nativeContextCompactionSessionIds?.includes(activeSession.id) === true
    : false
  const activeAutoReviewEnabled = activeSession
    ? activeSession.autoReviewEnabled === true
    : newConversationAutoReviewEnabled
  const activeMemoryEnabled = activeSession
    ? isGlobalMemoryEnabled && activeSession.memoryEnabled !== false
    : newConversationMemoryEnabled
  const computeHostAccess = createWorkspaceComputeHostAccessController({
    activeSession,
    newConversationEnabledComputeHosts,
    newConversationSelectedComputeHosts,
    setNewConversationEnabledComputeHosts,
    setNewConversationSelectedComputeHosts,
    setError: setAttachmentError
  })
  const activeSessionId = activeSession?.id
  const activeManualReviewRequest = activeSessionId
    ? manualReviewRequests[activeSessionId]
    : undefined
  const isManualReviewRequestPending = activeManualReviewRequest?.pending === true
  const isReviewing = useReviewStore((state) => {
    if (!activeSessionId) return false
    const reviews = selectProjectSessionReviews(
      state.reviewsBySession,
      activeSession?.projectId,
      activeSessionId
    )
    return reviews.some((review) => review.lifecycle === 'running')
  })
  const isReviewBusy = isReviewing || isManualReviewRequestPending
  const authenticationOperationError = useWorkspaceOperationErrors((state) =>
    activeSession ? (state.errors[activeSession.id] ?? null) : actionError
  )
  const authenticationOperationErrorValidations = useWorkspaceOperationErrors((state) =>
    activeSession ? state.providerValidations[activeSession.id] : undefined
  )
  const authenticationOperationTarget = useWorkspaceOperationErrors((state) =>
    activeSession ? state.providerTargets[activeSession.id] : undefined
  )
  const authenticationRecovery = useAgentAuthenticationRecovery(
    activeSession,
    currentDraftKey,
    activeAgentConfiguration,
    attachmentError,
    authenticationOperationError,
    {
      composer: composer.view.errorProviderValidations,
      action: authenticationOperationErrorValidations,
      actionTarget: authenticationOperationTarget
    }
  )
  const teamSignInExpired = useSettingsStore((state) => {
    if (state.team?.state !== 'expired') return false
    const providerId = activeAgentConfiguration?.providerId
    return Boolean(
      providerId &&
      state.providers.find((provider) => provider.id === providerId)?.type === TEAM_PROVIDER_TYPE
    )
  })
  const conversation = useWorkspaceConversationController({
    cancelInFlightRun: teamSignInExpired,
    activeSession,
    projectId: scopedProjectId,
    currentDraftKey,
    persistenceBlockedSessionIds,
    isPersistenceReady:
      isSessionPersistenceReady &&
      (!activeSession || !persistenceBlockedSessionIds.includes(activeSession.id)),
    supportsImageInput,
    uploadReferencesEnabled: usesUploadReferences(
      activeSession?.agentFrameworkId ?? selectedAgentFrameworkId
    ),
    agentConfiguration: activeAgentConfiguration,
    agentConfigurationReady: !agentConfigurationUnavailable,
    permissionProfile: activePermissionProfile,
    isReviewing: isReviewBusy,
    isTurnAdmissionBlocked:
      savingDiscussion || isReviewHistoryUnavailable || authenticationRecovery.required,
    promptInFlightSessionIds,
    sendPreparationInFlightSessionIds,
    saveAsSkillInFlightSessionIds,
    actionability: activeSessionActionability,
    hasPendingPermissionRequest: (sessionId) =>
      pendingPermissions.some((request) => request.sessionId === sessionId),
    newConversationAutoReviewEnabled,
    newConversationMemoryEnabled,
    newConversationDelegationPolicyOverride: delegationControl.newConversationPolicyOverride,
    newConversationEnabledComputeHosts,
    newConversationSelectedComputeHosts,
    composer,
    session: sessionController,
    runtime,
    onNewSessionAppended: (message) => {
      if (paneTab?.startsWith('draft:'))
        replaceWorkspaceTab(scopedProjectId, paneTab, sessionTab(message.sessionId))
      const state = useSessionStore.getState()
      if (
        state.selectedSessionId !== message.sessionId ||
        !state.sessions.some((session) => session.id === message.sessionId && session.isPending)
      )
        return
      // Only this panel's own first send may retain its instance. Selecting an
      // unrelated pending Session follows the ordinary remount path above.
      setPanelIdentity((current) =>
        current.projectId === scopedProjectId &&
        current.generation === panelIdentity.generation &&
        !current.sessionId
          ? { ...current, sessionId: message.sessionId, pendingMessageId: message.messageId }
          : current
      )
    },
    sideChat: !sideChatDisabledReason ? { start: sideChat.start } : undefined,
    sideChatOpen: sideChat.view !== undefined,
    resetNewConversationSettings: () => {
      setNewConversationAutoReviewEnabled(false)
      setNewConversationMemoryPreference(undefined)
      delegationControl.resetNewConversation()
      setNewConversationEnabledComputeHosts([])
      setNewConversationSelectedComputeHosts([])
      resetNewConversationConfiguration()
    },
    abortFixLoop: (request) => window.api.reviewer.abortFixLoop(request),
    getSession: (sessionId) =>
      useSessionStore.getState().sessions.find((candidate) => candidate.id === sessionId),
    subscribeSessionChanges: useSessionStore.subscribe,
    onSessionSizeLimit,
    planProjectionRecovery:
      typeof window.api.acp?.getPlanProjection === 'function'
        ? planProjectionRecoveryPorts
        : undefined
  })
  // "Request review" is disabled when:
  //   - there is no active session or no completed agent turn yet, OR
  //   - the last turn already has a NON-STALE review (no duplicate reviews), OR
  //   - any review for this session is currently running (no concurrency).
  // A stale last-turn review (its turn changed after it ran) does NOT disable the button — re-running
  // is the explicit refresh path the stale notice points the user to.
  const isRequestReviewDisabled = useReviewStore((state) => {
    if (!activeSessionId) return true
    if (!activeSession) return true
    if (isReviewHistoryUnavailable) return true
    if (sessionAwaitsHistoryReplay(activeSession)) return true
    const lastAgentMessage = [...activeSession.messages].reverse().find((m) => m.role === 'agent')
    if (!lastAgentMessage) return true
    if (isReviewBusy) return true
    const reviews = selectProjectSessionReviews(
      state.reviewsBySession,
      activeSession.projectId,
      activeSessionId
    )
    // Newest-first, so find() returns the most recent review for the last turn. Only a fresh,
    // completed verdict blocks a new review; a stale one (turn changed) or an errored one must stay
    // retriable so the user isn't stuck without any review entry point.
    const lastTurnReview = reviews.find((r) => r.turnMessageId === lastAgentMessage.id)
    if (lastTurnReview && lastTurnReview.lifecycle === 'complete' && !lastTurnReview.stale) {
      return true
    }
    return false
  })
  const handleReviewUpdate = useReviewStore((state) => state.handleReviewUpdate)
  const canMentionArtifact =
    canEditDraft && docArtifactCount(draftDoc) < MAX_COMPOSER_ARTIFACT_MENTIONS
  useEffect(() => {
    if (!ownsMentionTarget || !activeProjectId) return
    setArtifactMentionAvailability({
      projectId: activeProjectId,
      draftKey: currentDraftKey,
      canMention: canMentionArtifact
    })
    return () => {
      if (useNavigationStore.getState().artifactMentionAvailability?.draftKey === currentDraftKey)
        setArtifactMentionAvailability(undefined)
    }
  }, [
    ownsMentionTarget,
    activeProjectId,
    currentDraftKey,
    canMentionArtifact,
    setArtifactMentionAvailability
  ])

  // Global Search can only request a same-Project mention. Consume it once in the composer owner so
  // a palette never reaches into this page's local draft state or carries a reference across routing.
  useEffect(() => {
    if (!pendingArtifactMention) return
    const file = consumeArtifactMention()
    if (!file || file.projectId !== activeProjectId || !canMentionArtifact) return

    changeComposerDraftDoc(
      appendArtifactMention(draftDoc, {
        id: file.id,
        sourceFileId: file.sourceFileId,
        name: file.name,
        path: file.path,
        source: file.source,
        mimeType: file.mimeType,
        versionId: file.sourceVersionId
      })
    )
  }, [
    activeProjectId,
    canMentionArtifact,
    changeComposerDraftDoc,
    consumeArtifactMention,
    draftDoc,
    pendingArtifactMention
  ])

  useEffect(() => {
    if (
      !pendingLiteratureReviewPrefill ||
      pendingLiteratureReviewPrefill.projectId !== activeProjectId ||
      currentDraftKey !== newConversationDraftKey ||
      !canEditDraft
    ) {
      return
    }

    changeComposerDraftDoc({
      nodes: [
        pendingLiteratureReviewPrefill.scope,
        { type: 'text', text: ` ${pendingLiteratureReviewPrefill.prompt}` }
      ]
    })
    consumeLiteratureReviewPrefill()
  }, [
    activeProjectId,
    canEditDraft,
    changeComposerDraftDoc,
    consumeLiteratureReviewPrefill,
    currentDraftKey,
    newConversationDraftKey,
    pendingLiteratureReviewPrefill
  ])
  const canEditMessage = conversation.availability.revise
  useWorkspaceBranchSwitchGuard(
    activeSession?.id,
    !canEditMessage || activeSessionSaveAsSkillPending || conversation.queue.hasPendingWork
  )
  const agentControlAvailability = resolveWorkspaceAgentControlAvailability(
    isSessionPersistenceReady &&
      !activeSessionHasRuntimeInteraction &&
      !activeSession?.compacting &&
      !conversation.queue.hasPendingWork,
    sessionController.view.specialist.barrierInFlight,
    activeSessionActionability?.actions
  )
  // A created Session can change permissions before its history is replayed on the next send.
  const canChangePermissionProfile =
    isSessionPersistenceReady &&
    !activeSessionHasSendPreparation &&
    !activeSession?.compacting &&
    !activeSession?.isPending &&
    !conversation.queue.hasPendingWork
  const canCompactContext =
    isSessionPersistenceReady &&
    !isReviewHistoryUnavailable &&
    activeSessionSupportsNativeCompaction &&
    activeSession?.status === 'idle' &&
    !activeSessionHasRuntimeInteraction &&
    !activeSession.interrupted &&
    !activeSession.fixLoopActive &&
    !activeSession.compacting &&
    !awaitsHistoryReplay
  const customizeAvailable =
    catalogSkillIds.has('customize') &&
    !sessionController.view.specialist.unavailable &&
    (!activeSpecialistAllowedSkillIds || activeSpecialistAllowedSkillIds.has('customize'))
  const activeSessionSaveAsSkillRunning =
    activeSessionSaveAsSkillPending || isSaveAsSkillRunning(activeSession)
  const saveAsSkillAvailability = resolveSaveAsSkillAvailability({
    session: activeSession,
    persistenceReady: isSessionPersistenceReady,
    runtimeInteraction: activeSessionHasRuntimeInteraction,
    pending: activeSessionSaveAsSkillPending,
    running: activeSessionSaveAsSkillRunning,
    customizeAvailable,
    hasRunningSubagents: hasCurrentRunningDelegatedAttempt(activeSession),
    sideChatOpen: sideChat.view !== undefined
  })
  const compactContextDisabledReason =
    !activeSessionSupportsNativeCompaction || awaitsHistoryReplay
      ? 'Send a message to reconnect this session before compacting.'
      : activeSession?.status === 'error'
        ? 'Resolve the current session error before compacting.'
        : 'Wait for the current agent activity to finish.'
  // runtime.actionError is global to the Runtime, so only the no-Session surface may show it.
  const activeSessionOperationError = useWorkspaceOperationErrors((state) =>
    activeSession ? (state.errors[activeSession.id] ?? null) : null
  )
  const durablePermissionError =
    activeSession?.status === 'waiting-permission' &&
    activeSession.runtimeContext?.permission?.state === 'pending'
      ? (activeSession.error ?? activeSessionOperationError)
      : null
  // ConversationPanel keeps the composer notice separately and orders it against the export by time.
  const visibleActionError =
    activeManualReviewRequest?.error ??
    sessionController.view.exportError ??
    attachmentError ??
    (activeSession ? (durablePermissionError ?? activeSessionOperationError) : actionError)

  const compactActiveContext = useCallback((): void => {
    if (!activeSession || !canCompactContext) return
    void compactContext?.(activeSession.id)
  }, [activeSession, canCompactContext, compactContext])

  // The workspace requires an active project; if none is set (e.g. after a project delete), go home.
  useEffect(() => {
    if (!activeProjectId) goHome('automatic')
  }, [activeProjectId, goHome])

  useEffect(() => {
    if (
      !activeProjectId ||
      !isProjectListLoaded ||
      projectLoadError !== undefined ||
      activeProject !== undefined
    )
      return
    discardInvalidProject(activeProjectId)
  }, [activeProject, activeProjectId, discardInvalidProject, isProjectListLoaded, projectLoadError])

  useEffect(() => {
    if (activeProject?.archivedAt === undefined) return
    clearSelection()
    goHome('automatic')
  }, [activeProject?.archivedAt, clearSelection, goHome])

  // Switches the preview panel to the active project's own tabs (never another project's stale
  // previews) and persists/restores each project's panel state across switches and restarts.

  const onOpenLibraryMention = useCallback(
    (scope: LibraryMentionScopeRequest): void => {
      if (!scopedProjectId) return
      if (
        !isSessionPersistenceReady ||
        usePreviewWorkbenchStore.getState().activeProjectId !== scopedProjectId
      ) {
        pendingLibraryMention.current = { projectId: scopedProjectId, scope }
        return
      }
      pendingLibraryMention.current = null
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(createProjectLibraryPreviewItem(scope))
    },
    [isSessionPersistenceReady, scopedProjectId]
  )

  useEffect(() => {
    const pending = pendingLibraryMention.current
    if (!pending) return
    if (pending.projectId !== scopedProjectId) {
      pendingLibraryMention.current = null
      return
    }
    if (!isSessionPersistenceReady || activePreviewProjectId !== scopedProjectId) return
    pendingLibraryMention.current = null
    usePreviewWorkbenchStore
      .getState()
      .upsertAndActivateItem(createProjectLibraryPreviewItem(pending.scope))
  }, [activePreviewProjectId, isSessionPersistenceReady, scopedProjectId])

  // Clear the consumed `Chat with agent` prefill intent from the store once it has been applied in the
  // render phase above, so a later normal open starts fresh. (Calling a store action — not a React
  // setter — so this does not trip the set-state-in-effect rule.)
  useEffect(() => {
    if (pendingCustomizePrefill !== undefined) consumeCustomizePrefill()
  }, [pendingCustomizePrefill, consumeCustomizePrefill])

  useEffect(() => {
    if (pendingWslSupportPrefill !== undefined) consumeWslSupportPrefill()
  }, [pendingWslSupportPrefill, consumeWslSupportPrefill])

  // Agent-side notebook calls make the entry available without opening its preview.
  useEffect(() => {
    let cancelPendingRegistration = (): void => undefined
    const removeNotebookAvailableListener = window.api.notebook.onAvailable((notebook) => {
      setNotebookReferences((references) => ({
        ...references,
        [notebook.sessionId]: notebook
      }))
      if (notebook.projectId !== scopedProjectId || notebook.sessionId !== activeSessionId) return
      cancelPendingRegistration()
      cancelPendingRegistration = registerNotebookWhenProjectActive(notebook)
    })

    return () => {
      removeNotebookAvailableListener()
      cancelPendingRegistration()
    }
  }, [activeSessionId, scopedProjectId])

  useEffect(() => {
    if (secondary) return
    return window.api.notebook.onChanged?.(invalidateSessionNotebookCache) ?? (() => undefined)
  }, [secondary])

  // Subscribe to reviewer lifecycle updates so the card and Reviewing indicator stay live.
  useEffect(() => {
    if (secondary) return
    const removeUpdatedListener = window.api.reviewer.onUpdated(handleReviewUpdate)

    return () => {
      removeUpdatedListener()
    }
  }, [secondary, handleReviewUpdate])

  // Subscribe to the loop-guard channel: suppress the next auto-review when the [Auditor]
  // correction prompt is about to fire, so the correction turn's stop does not re-trigger a review.
  // A clear=true event cancels that suppression if the correction turn failed to send.
  useEffect(() => {
    if (secondary) return
    const removeSuppressListener = window.api.reviewer.onSuppressNextAutoReview(
      ({ projectId, appSessionId, clear }) => {
        if (projectId !== scopedProjectId) return
        if (clear) {
          clearSuppressNextAutoReview(appSessionId)
        } else {
          suppressNextAutoReview(appSessionId)
        }
      }
    )

    return () => {
      removeSuppressListener()
    }
  }, [secondary, scopedProjectId])

  // Subscribe to fix loop lifecycle events from the main process. When a fix loop starts for a
  // session, set fixLoopActive=true to disable the send button. When it ends or is aborted, clear
  // the flag. The lock is per-session: other sessions remain interactive.
  useEffect(() => {
    if (secondary) return
    const removeStartListener = window.api.reviewer.onFixLoopStart(
      ({ projectId, appSessionId }) => {
        if (projectId === scopedProjectId) setFixLoopActive(appSessionId, true)
      }
    )
    const removeEndListener = window.api.reviewer.onFixLoopEnd(({ projectId, appSessionId }) => {
      if (projectId === scopedProjectId) setFixLoopActive(appSessionId, false)
    })

    return () => {
      removeStartListener()
      removeEndListener()
    }
  }, [secondary, scopedProjectId, setFixLoopActive])

  // The availability event only fires while the agent is live, so a session opened after relaunch
  // would lose its notebook entry until the next call. Probe persisted run.json on selection to
  // restore the composer entry immediately for any session that has used the notebook before.
  const activeSessionCwd = activeSession?.cwd
  // Notebooks are stored per project id (notebooks/<projectId>/<sessionId>), so the probe must pass
  // the session's project or it would look under the default project name and never find run.json.
  const activeSessionProjectId = activeSession?.projectId
  useEffect(() => {
    if (!activeSessionId) return

    let cancelled = false

    void window.api.notebook
      .getReference({
        sessionId: activeSessionId,
        workspaceCwd: activeSessionCwd ?? '',
        projectId: activeSessionProjectId
      })
      .then((reference) => {
        if (cancelled || !reference) return

        // Never clobber a reference the live availability event may have set in the meantime.
        setNotebookReferences((references) =>
          references[activeSessionId] ? references : { ...references, [activeSessionId]: reference }
        )
      })
      .catch((error) => {
        console.warn('Notebook reference hydration failed', error)
      })

    return () => {
      cancelled = true
    }
  }, [activeSessionId, activeSessionCwd, activeSessionProjectId])

  // Keeps New as a local draft reset after persistence hydration has selected restored sessions.
  const openNewConversation = (
    targetPane: WorkspacePane = 'conversation',
    beforeOpen?: () => void
  ): void => {
    if (!isSessionPersistenceReady) return
    const scope = workbenchPreviewGuardScope(
      scopedProjectId,
      panePreviewId(scopedProjectId, targetPane)
    )
    previewLeaveGuards.request(scope, () => {
      beforeOpen?.()
      // The draft effect saves the outgoing doc/attachments and restores the new-conversation state.
      clearActionError()
      sessionController.actions.setExportError(null)
      setAttachmentError(null)
      useNavigationStore.getState().recordUserNavigation()
      const existing = useWorkspaceTabs.getState().projects[scopedProjectId] ?? emptyWorkspaceTabs
      const first = draftTab(scopedProjectId)
      const key =
        tabPane(existing, first) &&
        (existing[targetPane].active?.startsWith('draft:') ||
          tabPane(existing, first) !== targetPane)
          ? draftTab(`${scopedProjectId}:${crypto.randomUUID()}`)
          : first
      openWorkspaceTab(scopedProjectId, key, targetPane)
      if (targetPane === 'preview') usePreviewWorkbenchStore.getState().openPanel()
      clearSelection()
    })
  }
  const [pendingLibraryReferences, setPendingLibraryReferences] = useState<{
    projectId: string
    draftKey: string
    references: readonly LiteratureReference[]
  }>()
  const consumedLibraryReferences = useRef<typeof pendingLibraryReferences>(undefined)
  const queueLibraryReferences = useCallback(
    (projectId: string, draftKey: string, references: readonly LiteratureReference[]): void => {
      setPendingLibraryReferences((pending) => ({
        projectId,
        draftKey,
        references:
          pending?.projectId === projectId &&
          pending.draftKey === draftKey &&
          consumedLibraryReferences.current !== pending
            ? [...pending.references, ...references]
            : references
      }))
    },
    []
  )
  const libraryLoadIntent = useRef<
    | {
        projectId: string
        sessionId: string | null
        sourceSessionId: string | null | undefined
        navigationRevision: number
        references: readonly LiteratureReference[]
      }
    | undefined
  >(undefined)
  useEffect(
    () => () => {
      libraryLoadIntent.current = undefined
    },
    [activeProjectId, isSessionPersistenceReady]
  )
  const addLibraryReferences = (
    references: readonly LiteratureReference[],
    sessionId: string | null
  ): void => {
    if (!isSessionPersistenceReady || !activeProjectId) return
    const projectId = activeProjectId
    const sourceSessionId = useSessionStore.getState().selectedSessionId
    const navigationRevision = useNavigationStore.getState().explicitNavigationRevision
    const previous = libraryLoadIntent.current
    const intent = {
      projectId,
      sessionId,
      sourceSessionId,
      navigationRevision,
      references:
        previous?.projectId === projectId &&
        previous.sessionId === sessionId &&
        previous.sourceSessionId === sourceSessionId &&
        previous.navigationRevision === navigationRevision
          ? [...previous.references, ...references]
          : references
    }
    libraryLoadIntent.current = intent
    const isCurrent = (): boolean =>
      libraryLoadIntent.current === intent &&
      useNavigationStore.getState().activeProjectId === projectId &&
      useNavigationStore.getState().explicitNavigationRevision === navigationRevision &&
      useSessionStore.getState().selectedSessionId === sourceSessionId
    const reject = (): void => {
      if (!isCurrent()) return
      libraryLoadIntent.current = undefined
      setAttachmentError(t('This conversation cannot accept references right now.'))
      requestComposerFocus()
    }
    const accept = (): void => {
      if (!isCurrent()) return
      if (sessionId) {
        const target = useSessionStore
          .getState()
          .sessions.find((session) => session.id === sessionId)
        if (
          !target ||
          target.projectId !== projectId ||
          target.contentLoaded === false ||
          target.isPending ||
          target.packageOrigin ||
          target.archivedAt !== undefined ||
          target.status === 'waiting-plan-approval'
        ) {
          reject()
          return
        }
      }
      libraryLoadIntent.current = undefined
      const draftKey = sessionId ?? newConversationDraftKey
      const enqueue = (): void => queueLibraryReferences(projectId, draftKey, intent.references)
      if (sessionId && sessionId !== sourceSessionId) {
        useNavigationStore.getState().openSession(projectId, sessionId, 'user', enqueue)
      } else {
        if (!sessionId && sourceSessionId) openNewConversation()
        enqueue()
      }
    }
    const target = useSessionStore.getState().sessions.find((session) => session.id === sessionId)
    // Session summaries omit packageOrigin. Resolve just the chosen destination through the
    // persistence owner before navigation or draft writes; do not hydrate the whole picker.
    if (target?.projectId === projectId && target.contentLoaded === false) {
      void loadPersistedSession({ projectId, sessionId: target.id })
        .then((persisted) => {
          if (!isCurrent()) return
          if (!persisted || persisted.projectId !== projectId || persisted.id !== sessionId) {
            reject()
            return
          }
          hydratePersistedSessionIfPresent(persisted)
          accept()
        })
        .catch(reject)
    } else {
      accept()
    }
  }
  useEffect(() => {
    const pending = pendingLibraryReferences
    if (!pending || consumedLibraryReferences.current === pending) return
    consumedLibraryReferences.current = pending
    setPendingLibraryReferences(undefined)
    // A cancelled/superseded navigation must never append to a different draft. The controller
    // reads its live document after its layout effect has restored the destination draft.
    if (pending.projectId !== activeProjectId || pending.draftKey !== currentDraftKey) return
    if (
      !canEditDraft ||
      activeSession?.contentLoaded === false ||
      !composer.actions.appendLiterature(pending.draftKey, pending.references)
    ) {
      setAttachmentError(
        t(
          'Could not add references. Check that the conversation is editable and the reference limit is not exceeded.'
        )
      )
      requestComposerFocus(pending.draftKey)
      return
    }
    setAttachmentError(null)
    requestComposerFocus(pending.draftKey)
  }, [
    pendingLibraryReferences,
    activeProjectId,
    activeSession?.contentLoaded,
    currentDraftKey,
    canEditDraft,
    composer.actions,
    setAttachmentError,
    t
  ])

  const activeSessionHasMessages = (activeSession?.messages.length ?? 0) > 0

  const newConversationShortcut = useEffectEvent(openNewConversation)
  useEffect(() => {
    if (secondary) return
    const openNewConversationFromShortcut = (event: KeyboardEvent): void => {
      const isMac = window.api?.platform === 'darwin'
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.key.toLowerCase() !== 'n' ||
        event.altKey ||
        event.shiftKey ||
        !(isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
        document.querySelector(OPEN_DIALOG_SELECTOR) !== null
      ) {
        return
      }

      event.preventDefault()
      if (!activeSessionHasMessages) return
      newConversationShortcut()
    }

    window.addEventListener('keydown', openNewConversationFromShortcut)
    return () => window.removeEventListener('keydown', openNewConversationFromShortcut)
  }, [secondary, activeSessionHasMessages])

  // Synchronizes the hidden chat session id with the selected session list item.
  const openSession = (sessionId: string): void => {
    // The draft effect saves the outgoing doc/attachments and restores the target session's state.
    setAttachmentError(null)
    useNavigationStore.getState().openSession(scopedProjectId, sessionId, 'user')
  }

  const openPackageExport = async (session: ChatSession): Promise<void> => {
    sessionController.actions.setExportError(null)
    const previous = usePackageOperationStore.getState().operation?.id
    try {
      await exportSessionPackage(session)
    } catch (error) {
      const operation = usePackageOperationStore.getState().operation
      // Transfer failures have their own retry surface. Failures before admission stay in Workspace.
      if (operation?.id === previous || operation?.kind !== 'export')
        sessionController.actions.setExportError(
          error instanceof Error ? error.message : String(error)
        )
    }
  }

  const openSessionWithoutExportError = (sessionId: string): void => {
    sessionController.actions.setExportError(null)
    openSession(sessionId)
  }

  const openForkSource = async (sessionId: string): Promise<void> => {
    const navigationRevision = useNavigationStore.getState().explicitNavigationRevision
    try {
      const source = await window.api.sessions.loadOne({ projectId: scopedProjectId, sessionId })
      if (useNavigationStore.getState().explicitNavigationRevision !== navigationRevision) return
      if (!source || source.archivedAt !== undefined) {
        setAttachmentError(t('This session was deleted or is unavailable.'))
        return
      }
      openSessionWithoutExportError(sessionId)
    } catch {
      if (useNavigationStore.getState().explicitNavigationRevision !== navigationRevision) return
      setAttachmentError(t('This session was deleted or is unavailable.'))
    }
  }

  // Forwards visible permission decisions to the runtime bridge.
  const respondToVisiblePermission = (requestId: string, optionId?: string): Promise<void> =>
    respondToPermission(requestId, optionId)

  // Runtime mode is changed before the durable session preference, so a failed capability check
  // leaves the current selection untouched. New conversations apply their choice during creation.
  const changePermissionProfile = (profile: PermissionProfileId): void => {
    if (!canChangePermissionProfile) return

    if (!activeSession) {
      setNewConversationPermissionProfile(profile)
      return
    }

    void setPermissionProfile(activeSession.id, profile)
  }

  const changeAutoReviewEnabled = (enabled: boolean): void => {
    if (!activeSession) {
      setNewConversationAutoReviewEnabled(enabled)
      return
    }

    if (activeSession.contentLoaded === false) {
      void ensureSessionContentLoaded({
        projectId: activeSession.projectId,
        sessionId: activeSession.id
      })
        .then((loaded) => {
          if (loaded && !loaded.packageOrigin) setAutoReviewEnabled(loaded.id, enabled)
        })
        .catch((error: unknown) =>
          setAttachmentError(error instanceof Error ? error.message : String(error))
        )
    } else setAutoReviewEnabled(activeSession.id, enabled)
  }

  const changeMemoryEnabled = (enabled: boolean): void => {
    if (!isGlobalMemoryEnabled) return
    if (!activeSession) return setNewConversationMemoryPreference(enabled)

    setAttachmentError(null)
    void runtime.setMemoryEnabled(activeSession.id, enabled).catch((error: unknown) => {
      setAttachmentError(error instanceof Error ? error.message : String(error))
    })
  }

  const requestManualReview = (): void => {
    if (!activeSession || isReviewHistoryUnavailable) return

    const sessionId = activeSession.id
    if (manualReviewPendingSessionIdsRef.current.has(sessionId)) return

    manualReviewPendingSessionIdsRef.current.add(sessionId)
    setManualReviewRequests((current) => ({
      ...current,
      [sessionId]: { pending: true, error: null }
    }))

    // Explicit user action: bypass main's auto-only per-turn idempotency so a manual review always runs.
    void (async () => {
      let error: string | null = null
      try {
        if (activeSession.contentLoaded === false)
          await ensureSessionContentLoaded({ projectId: activeSession.projectId, sessionId })
        const request = assembleReviewRunRequest(sessionId)
        if (!request) return
        const result = await window.api.reviewer.run({ ...request, origin: 'manual' })
        if (!result.started && result.reason !== 'already-in-flight') {
          error = t('Review could not start. Try again.')
        }
      } catch {
        error = t('Review could not start. Try again.')
      } finally {
        manualReviewPendingSessionIdsRef.current.delete(sessionId)
        const errorOccurredAt = error ? Date.now() : undefined
        setManualReviewRequests((current) => {
          if (error) {
            return { ...current, [sessionId]: { pending: false, error, errorOccurredAt } }
          }
          const next = { ...current }
          delete next[sessionId]
          return next
        })
      }
    })()
  }

  const requestArtifactFinalizationRetry = (sessionId: string, promptMessageId: string): void => {
    if (artifactFinalizationRetry) return
    setArtifactFinalizationRetry({ sessionId, promptMessageId })
    void retryPendingArtifactFinalization(sessionId, undefined, { promptMessageId })
      .catch(() => undefined)
      .finally(() => {
        setArtifactFinalizationRetry((current) =>
          current?.sessionId === sessionId && current.promptMessageId === promptMessageId
            ? undefined
            : current
        )
      })
  }

  const requestSaveAsSkill = (): void => {
    if (!activeSession || !saveAsSkillAvailability.enabled) return
    const graph = activeSession.conversationGraph
    const frame = graph?.frames.find(({ id }) => id === graph.activeFrameId)
    if (!frame) return
    setAttachmentError(null)
    void runtime
      .saveAsSkill({
        projectId: activeSession.projectId,
        sessionId: activeSession.id,
        agentFrameId: frame.id,
        messageBranchId: frame.activeBranchId
      })
      .catch((error: unknown) => {
        setAttachmentError(error instanceof Error ? error.message : String(error))
      })
  }

  // Revokes one app-owned grant for the visible Agent session; new conversations have no grants.
  const revokeActivePermissionGrant = (categoryKey: string): void => {
    if (!activeSession) return

    void revokePermissionGrant(activeSession.id, categoryKey)
  }

  // Clears every app-owned grant for the visible Agent session. Revokes are awaited in sequence so the
  // final snapshot reflects the emptied set rather than a partial one racing back from the broker.
  const clearActivePermissionGrants = (): void => {
    if (!activeSession) return

    const sessionId = activeSession.id
    const categoryKeys = activePermissionGrants.map((grant) => grant.categoryKey)

    void (async () => {
      for (const categoryKey of categoryKeys) {
        await revokePermissionGrant(sessionId, categoryKey)
      }
    })()
  }

  // Opens the right preview when the user explicitly selects the notebook entry.
  const openNotebookPreview = (notebook: NotebookSessionReference, runId?: string): void => {
    usePreviewWorkbenchStore
      .getState()
      .upsertAndActivateItem(createNotebookPreviewItem(notebook, runId))
  }

  // Opens the project file library as a stable preview workbench tool tab.
  const openFilesPreview = (): void => {
    if (!isSessionPersistenceReady) return

    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createProjectFilesPreviewItem())
  }

  // Opens one Session's generated Artifacts as a stable session-scoped workbench tool tab.
  const openSessionArtifactsPreview = (session: ChatSession): void => {
    usePreviewWorkbenchStore
      .getState()
      .upsertAndActivateItem(
        createSessionArtifactsPreviewItem(session.id, session.projectId ?? scopedProjectId)
      )
  }

  const openLibraryPreview = (): boolean => {
    if (!isSessionPersistenceReady) {
      return useNavigationStore.getState().openProjectLiterature(scopedProjectId, 'user')
    }
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createProjectLibraryPreviewItem())
    return usePreviewWorkbenchStore.getState().activeItemId === PROJECT_LIBRARY_PREVIEW_ID
  }

  const toggleSchedule = (): void => {
    setScheduleDetail(undefined)
    const navigation = useNavigationStore.getState()
    if (scheduleScope?.projectId === scopedProjectId) navigation.closeSchedule()
    else navigation.openSchedule(scopedProjectId)
  }
  const openMarketplacePreview = (): boolean => {
    if (!isSessionPersistenceReady) return false
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(createProjectMarketplacePreviewItem())
    return usePreviewWorkbenchStore.getState().activeItemId === PROJECT_MARKETPLACE_PREVIEW_ID
  }
  const canOpenProjectCompute =
    typeof window.api.notebook?.getProjectActivity === 'function' &&
    typeof window.api.notebook?.getProjectResources === 'function' &&
    typeof window.api.notebook?.releaseSessionResources === 'function' &&
    typeof window.api.notebook?.retryResourceRelease === 'function' &&
    typeof window.api.notebook?.onChanged === 'function' &&
    typeof window.api.compute?.jobsList === 'function' &&
    typeof window.api.compute?.onJobUpdated === 'function'
  const openComputePreview = useCallback(
    (target?: ComputeResourceTarget, onOpened?: () => void): void => {
      if (!isSessionPersistenceReady || !canOpenProjectCompute) return
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(createProjectComputePreviewItem(target), onOpened)
    },
    [isSessionPersistenceReady, canOpenProjectCompute]
  )
  const bookmarkSession =
    activeSession && isSessionPersistenceReady && !activeSession.packageOrigin
      ? activeSession
      : undefined
  const bookmarksWritable = Boolean(
    bookmarkSession &&
    !persistenceBlockedSessionIds.includes(bookmarkSession.id) &&
    activeProject?.archivedAt === undefined
  )

  const restoredPlanResponder: RestoredPlanResponder = {
    sessionId: activeSession?.id,
    enabled: activeSession !== undefined && conversation.availability.planResponse,
    respond: conversation.actions.submit.restoredPlan,
    canRespondToSession: (sessionId) =>
      isSessionPersistenceReady && !persistenceBlockedSessionIds.includes(sessionId),
    onSessionSizeLimit: conversation.actions.reportSessionSizeLimit
  }
  const ownerSessionId = activeSession?.id
  const { annotations: activeAnnotations, attachments: draftAttachments } = composer.view
  const previewIdentity = useMemo(
    () => ({
      projectId: scopedProjectId,
      tab: paneTab,
      draftKey: currentDraftKey,
      sessionId: ownerSessionId,
      pane: primaryPane
    }),
    [scopedProjectId, paneTab, currentDraftKey, ownerSessionId, primaryPane]
  )
  const livePreview = useRef<{
    identity: typeof previewIdentity
    annotations: typeof previewAnnotations
    onError: typeof setPreviewError
    plan: RestoredPlanResponder
  }>(undefined)
  useLayoutEffect(() => {
    livePreview.current = {
      identity: previewIdentity,
      annotations: previewAnnotations,
      onError: setPreviewError,
      plan: restoredPlanResponder
    }
    return () => {
      livePreview.current = undefined
    }
  })
  const planEnabled = restoredPlanResponder.enabled
  const canAddLibraryReferences =
    isSessionPersistenceReady && canEditDraft && activeSession?.contentLoaded !== false
  const annotationsSessionId = bookmarkSession?.id
  const annotationsWritable = bookmarkSession === undefined || bookmarksWritable
  const previewOwner = useMemo<PreviewOwner>(
    () => ({
      tab: previewIdentity.tab,
      bind: (isCurrent) => {
        // Composer actions read live draft state, so old preview callbacks must expire when
        // either the tab placement or the conversation behind this controller changes.
        const readOwner = (): typeof livePreview.current => {
          const live = livePreview.current
          return live?.identity === previewIdentity && isCurrent() ? live : undefined
        }
        return {
          pdfOwner: {
            projectId: previewIdentity.projectId,
            draftKey: previewIdentity.draftKey,
            sessionId: previewIdentity.sessionId,
            stagedUploadIds: previewIdentity.sessionId ? [] : draftAttachments.map(({ id }) => id),
            annotationsSessionId,
            annotationsWritable,
            isCurrent: () => readOwner() !== undefined
          },
          interactions: {
            activeAnnotations,
            onAddAnnotation: (annotation) => {
              const owner = readOwner()
              return owner ? owner.annotations.onAddAnnotation(annotation) : 'invalid'
            },
            onUpdateAnnotationNote: (id, note) => {
              const owner = readOwner()
              return owner ? owner.annotations.onUpdateAnnotationNote(id, note) : 'invalid'
            },
            onRemoveAnnotation: (id) => readOwner()?.annotations.onRemoveAnnotation(id),
            onUndoAnnotation: () => readOwner()?.annotations.onUndoAnnotation() ?? false,
            onRedoAnnotation: () => readOwner()?.annotations.onRedoAnnotation() ?? false,
            onAnnotationError: (error) => readOwner()?.annotations.onAnnotationError(error),
            onPdfContextError: (error) => readOwner()?.onError(error),
            onLinkReadingContext: async (source) =>
              readOwner()?.annotations.onLinkReadingContext(source),
            onUnlinkReadingContext: (bindingId) =>
              readOwner()?.annotations.onUnlinkReadingContext(bindingId)
          },
          restoredPlanResponder: {
            sessionId: previewIdentity.sessionId,
            enabled: planEnabled,
            respond: async (response) => {
              const plan = readOwner()?.plan
              if (plan?.enabled) await plan.respond(response)
            },
            canRespondToSession: (id) => readOwner()?.plan.canRespondToSession?.(id) === true,
            onSessionSizeLimit: (id) => readOwner()?.plan.onSessionSizeLimit?.(id)
          },
          libraryReferenceTarget: {
            currentSessionId: previewIdentity.sessionId,
            canAddToCurrent: canAddLibraryReferences,
            addToCurrent: (references) => {
              if (canAddLibraryReferences && readOwner())
                queueLibraryReferences(
                  previewIdentity.projectId,
                  previewIdentity.draftKey,
                  references
                )
            }
          }
        }
      }
    }),
    [
      activeAnnotations,
      annotationsSessionId,
      annotationsWritable,
      canAddLibraryReferences,
      draftAttachments,
      planEnabled,
      previewIdentity,
      queueLibraryReferences
    ]
  )
  useLayoutEffect(() => registerPreviewOwner?.(previewOwner), [previewOwner, registerPreviewOwner])

  const resolvePreviewOwner: ResolvePreviewOwner = (item, pane, isCurrent) => {
    if (item.projectId && item.projectId !== scopedProjectId) return undefined
    const sourceTab = sessionTab(item.sessionId)
    // A Session-scoped preview follows its open conversation across panes. Project and draft
    // previews use their own pane's conversation when available, or the remaining composer.
    if (
      secondaryTab &&
      sourceTab !== paneTab &&
      sourceTab !== secondaryTab &&
      tabPane(layoutTabs, sourceTab)
    )
      return undefined
    const useSecondary =
      secondaryTab &&
      (sourceTab === secondaryTab || (sourceTab !== paneTab && pane !== primaryPane))
    const owner = useSecondary
      ? secondaryPreviewOwner?.tab === secondaryTab
        ? secondaryPreviewOwner
        : undefined
      : previewOwner
    return owner?.bind(isCurrent)
  }
  const previewDialogItem =
    isPreviewPresentationActive && fileDialogItem?.projectId === activeProjectId
      ? fileDialogItem
      : undefined
  const dialogPreviewOwner =
    previewDialogItem && secondaryTab
      ? resolvePreviewOwner(
          previewDialogItem,
          tabPane(layoutTabs, sessionTab(previewDialogItem.sessionId)) ?? primaryPane,
          () =>
            useNavigationStore.getState().activeProjectId === scopedProjectId &&
            usePreviewWorkbenchStore.getState().fileDialogItem === previewDialogItem
        )
      : undefined
  const dialogInteractions = secondaryTab
    ? dialogPreviewOwner?.interactions
    : { ...previewAnnotations, onPdfContextError: setPreviewError }

  const canImportSessionPackage =
    isSessionPersistenceReady && Boolean(activeProject) && activeProject?.archivedAt === undefined

  const renderConversation = ({
    isPreviewPanelCollapsed,
    togglePreviewPanel: togglePreviewPanelFromLayout,
    openMobileSidebar
  }: ConversationLayoutOptions): React.JSX.Element => {
    if (scheduleProject === scopedProjectId && scheduleDetail?.target.projectId === scopedProjectId)
      return (
        <ScheduleRunPanel
          key={scheduleDetail.id}
          task={scheduleDetail}
          openMobileSidebar={openMobileSidebar}
          onOpenSession={() => setScheduleDetail(undefined)}
        />
      )
    const conversationPanel = (
      <ConversationPanel
        key={JSON.stringify([scopedProjectId, panelIdentity.generation])}
        submissions={conversationSubmissions}
        view={{
          activeSession,
          sessionLoadError: activeSessionLoadError ? t(activeSessionLoadError) : undefined,
          onRetrySessionLoad:
            activeSession && activeSessionLoadError && retrySessionLoad
              ? () => retrySessionLoad(activeSession.projectId, activeSession.id)
              : undefined,
          composerFocusKey: currentDraftKey,
          onComposerFocus,
          canEditDraft,
          canEditLocalDraft,
          sendPreparing: activeSessionHasSendPreparation,
          persistenceBlocked: persistenceBlockedSessionIds.includes(activeSession?.id ?? ''),
          persistenceIssue,
          actionError: visibleActionError,
          actionErrorOccurredAt:
            activeManualReviewRequest?.errorOccurredAt ??
            sessionController.view.exportErrorOccurredAt,
          actionErrorCode:
            !activeSession && visibleActionError === actionError
              ? runtime.actionErrorCode
              : undefined,
          authenticationRecovery,
          sideChatDisabledReason,
          sessionImport: {
            projectId: scopedProjectId,
            canImport: canImportSessionPackage
          }
        }}
        composer={composer}
        conversation={conversation}
        sideChat={sideChat}
        specialist={sessionController}
        layout={{
          isPreviewPanelCollapsed,
          togglePreviewPanel: togglePreviewPanelFromLayout,
          openSidebar: openMobileSidebar,
          onOpenLibraryMention
        }}
        permissions={{
          requests: visiblePermissionRequests,
          credentialRequests: visibleCredentialRequests,
          permissionProfile: activePermissionProfile,
          permissionProfileState: activePermissionProfileState,
          permissionGrants: activePermissionGrants,
          canChangePermissionProfile,
          respond: respondToVisiblePermission,
          changeProfile: changePermissionProfile,
          revokeGrant: revokeActivePermissionGrant,
          clearGrants: clearActivePermissionGrants
        }}
        elicitation={{
          requests: pendingElicitations,
          respond: respondToElicitation
        }}
        agentControls={{
          ...agentControlAvailability,
          canChangeMemory: agentControlAvailability.canChangeMemory && isGlobalMemoryEnabled,
          modelConfiguration: activeAgentConfiguration,
          modelUnavailable: agentConfigurationUnavailable,
          changeModelConfiguration: changeAgentConfiguration,
          autoReviewEnabled: activeAutoReviewEnabled,
          memoryEnabled: activeMemoryEnabled,
          delegationEnabled: delegationControl.enabled,
          delegationPending: delegationControl.pending,
          delegationHasLiveAttempts: delegationControl.hasLiveDelegatedAttempts,
          canChangeDelegation:
            isSessionPersistenceReady &&
            delegationControl.frameworkSupported &&
            delegationControl.sessionAuthoritative,
          delegationDisabledReason: delegationControl.frameworkSupported
            ? undefined
            : t('The selected agent framework does not support delegated work.'),
          memoryDisabledReason: isGlobalMemoryEnabled
            ? undefined
            : t('Memory is off in Settings. Turn it on to use Memory in this conversation.'),
          enabledComputeHosts: computeHostAccess.enabledProviderIds,
          selectedComputeHosts: computeHostAccess.selectedProviderIds,
          toggleAutoReview: changeAutoReviewEnabled,
          toggleMemory: changeMemoryEnabled,
          toggleDelegation: delegationControl.change,
          setComputeHostEnabled: computeHostAccess.setHostEnabled,
          setComputeHostSelected: computeHostAccess.setHostSelected
        }}
        contextWindow={{
          usage: activeContextUsage,
          canCompact: canCompactContext,
          compactDisabledReason: compactContextDisabledReason,
          compact: compactActiveContext
        }}
        workflows={{
          artifactFinalization: {
            running: artifactFinalizationRetry !== undefined,
            retryingPromptMessageId:
              artifactFinalizationRetry?.sessionId === activeSession?.id
                ? artifactFinalizationRetry?.promptMessageId
                : undefined,
            request: requestArtifactFinalizationRetry
          },
          review: {
            disabled: isRequestReviewDisabled,
            running: isReviewBusy,
            request: requestManualReview
          },
          saveAsSkill: {
            disabled: !saveAsSkillAvailability.enabled,
            disabledReason: saveAsSkillAvailability.disabledReason,
            running: activeSessionSaveAsSkillRunning,
            request: requestSaveAsSkill
          },
          wslSetup: {
            start: () => startWslSetupConversation(scopedProjectId, t)
          }
        }}
        sessionTools={{
          newConversation: openNewConversation,
          retryPersistence: onRetryPersistence,
          newConversationAfterSizeLimit:
            activeSession && onContinueAfterSizeLimit
              ? () =>
                  openNewConversation(primaryPane, () =>
                    onContinueAfterSizeLimit(`session:${activeSession.id}`)
                  )
              : undefined,
          discardPersistence:
            persistenceIssue?.canDiscard && onDiscardPersistence
              ? () => onDiscardPersistence(persistenceIssue)
              : undefined,
          menuBindings: createSessionActionBindings({
            canMutateConversations: isSessionPersistenceReady,
            canDeleteConversations: false,
            canDownloadArtifacts: false,
            canTogglePin: !activeSession || !isImportedSession(activeSession),
            canArchiveSession,
            packageBusy,
            onTogglePin: sessionController.actions.togglePin,
            onRenameSession: (session) => {
              sessionInfoReturnFocusRef.current = document.querySelector<HTMLElement>(
                '[data-testid="session-header-menu-trigger"]'
              )
              sessionController.actions.openEdit(session)
            },
            onForkSession: sessionForkAvailable() ? forkSession : undefined,
            onOpenArtifacts: isSessionPersistenceReady ? openSessionArtifactsPreview : undefined,
            onExportSession:
              typeof window.api.sessions?.exportConversation === 'function'
                ? sessionController.actions.openExportConversation
                : undefined,
            onExportPackage: sessionPackageExportAvailable() ? openPackageExport : undefined,
            onExportDiagnostics: sessionDiagnosticsAvailable() ? openDiagnostics : undefined,
            onArchiveSession: sessionController.actions.archive
          }),
          exportDiagnostics: sessionDiagnosticsAvailable() ? openDiagnostics : undefined,
          togglePin: isSessionPersistenceReady ? sessionController.actions.togglePin : undefined,
          editSession: isSessionPersistenceReady
            ? (session) => {
                sessionInfoReturnFocusRef.current = document.activeElement as HTMLElement
                sessionController.actions.openEdit(session)
              }
            : undefined,
          openSession: (sessionId) => void openForkSource(sessionId),
          notebookReference: activeNotebookReference,
          openNotebook: openNotebookPreview,
          openJobs: sessionController.actions.openJobList,
          openJob: sessionController.actions.openJob
        }}
        subagents={{
          unavailable: activeSession
            ? delegatedWorkUnavailableBySession[activeSession.id]
            : undefined,
          stop: async () => {
            if (!activeSession) return
            // Main selects the Stop scope from the durable branch, so commit the visible
            // selection before cancellation can overtake the coalesced background save.
            await saveSessionInOrder(
              toPersistedSession(activeSession, useSessionStore.getState().streamingMessages)
            )
            await window.api.acp.cancel({
              sessionId: activeSession.id,
              scope: 'subagents'
            })
          }
        }}
      />
    )
    return (
      <ScheduleStarterPanel
        key={scopedProjectId}
        active={
          scheduleProject === scopedProjectId && scheduleScope?.revision === navigationRevision
        }
        projectId={scopedProjectId}
        openMobileSidebar={openMobileSidebar}
        onOpenTask={setScheduleDetail}
      >
        {conversationPanel}
      </ScheduleStarterPanel>
    )
  }
  const content = (
    <main
      ref={previewFocusFallbackRef}
      tabIndex={-1}
      className={
        secondary
          ? 'h-full min-h-0 overflow-hidden'
          : 'grid h-[100dvh] grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-bg-10 text-[13px] leading-normal text-text-000 md:h-screen md:p-[10px]'
      }
    >
      {!secondary && (
        <div
          className={
            projectSessionCleanups.length > 0
              ? 'mb-2 max-h-[30vh] space-y-2 overflow-y-auto'
              : undefined
          }
        >
          <NotebookMemoryNoticeBridge
            projectId={activeProjectId}
            onManage={
              isSessionPersistenceReady && canOpenProjectCompute ? openComputePreview : undefined
            }
            onContinue={async (event) => {
              const session = useSessionStore
                .getState()
                .sessions.find(
                  ({ id, projectId }) => id === event.sessionId && projectId === event.projectId
                )
              if (!session)
                throw new Error(
                  t('Open the affected project to retry or manage its Notebook resources.')
                )
              setCheckSession(session)
            }}
          />
          {projectSessionCleanups.map((cleanup) => (
            <Alert
              level="warning"
              key={cleanup.sessionId}
              title={t('Session cleanup needs attention')}
              description={
                cleanup.result.status === 'deleted'
                  ? t('The Session was deleted, but some cleanup could not be completed.')
                  : t(
                      'An unsent Session could not be cleaned up. Retry cleanup to finish removing it.'
                    )
              }
              diagnostics={{
                mode: 'disclosure',
                label: t('Details'),
                text: [cleanup.sessionId, cleanup.error].filter(Boolean).join('\n')
              }}
              actions={{
                primary: {
                  label: t('Retry cleanup'),
                  onClick: () =>
                    void runtime.retrySessionCleanup({
                      projectId: cleanup.projectId,
                      sessionId: cleanup.sessionId
                    }),
                  disabled: !canDeleteConversations || !isSessionPersistenceReady,
                  loading: cleanup.retrying
                }
              }}
            />
          ))}
        </div>
      )}
      <BookmarksProvider
        projectId={bookmarkSession?.projectId}
        sessionId={bookmarkSession?.id}
        writable={bookmarksWritable}
        persistSessionTextSource={persistBookmarkSessionTextSource}
      >
        <PdfAnnotationsProvider
          loadAnnotations={false}
          projectId={bookmarkSession?.projectId}
          sessionId={bookmarkSession?.id}
          writable={bookmarksWritable}
        >
          {secondary ? (
            <SecondaryConversation
              render={renderConversation}
              togglePreviewPanel={togglePreviewPanel}
            />
          ) : (
            <WorkspacePanelLayout
              projectId={scopedProjectId}
              projectName={activeProject?.name ?? t('Project')}
              canImport={canImportSessionPackage && isPreviewPresentationActive}
              tabs={layoutTabs}
              hasDraftContent={
                !!paneTab?.startsWith('draft:') &&
                (!docIsEmpty(draftDoc) ||
                  draftAttachments.length > 0 ||
                  activeAnnotations.length > 0)
              }
              primaryPane={primaryPane}
              secondaryConversation={secondaryConversation}
              hasPreviewItems={layoutTabs.preview.tabs.length > 0 || previewItems.length > 0}
              sidebarOpenRequest={
                scheduleProject === scopedProjectId ? scheduleScope?.revision : undefined
              }
              isPreviewPresentationActive={isPreviewPresentationActive}
              onPdfContextError={setPreviewError}
              restoredPlanResponder={restoredPlanResponder}
              resolvePreviewOwner={resolvePreviewOwner}
              preview={{
                state: previewPanelState,
                openRequestVersion: previewOpenRequestVersion,
                toggle: togglePreviewPanel,
                syncState: syncPreviewPanelState
              }}
              previewAnnotations={previewAnnotations}
              renderDesktopSidebar={({ sidebarToggle, sidebarToggleRef }) => (
                <WorkspaceSidebarContainer
                  projectId={scopedProjectId}
                  isProjectArchived={activeProject?.archivedAt !== undefined}
                  projectName={activeProject?.name ?? t('Project')}
                  activeSessionId={selectedSessionId}
                  canCreateConversation={isSessionPersistenceReady}
                  canMutateConversations={isSessionPersistenceReady}
                  canDeleteConversations={canDeleteConversations}
                  onGoHome={() => goHome('user')}
                  onNewConversation={() => openNewConversation()}
                  isFilesOpen={activePreviewItemId === PROJECT_FILES_PREVIEW_ID}
                  onOpenFiles={openFilesPreview}
                  isLibraryOpen={activePreviewItemId === PROJECT_LIBRARY_PREVIEW_ID}
                  onOpenLiterature={openLibraryPreview}
                  isMarketplaceOpen={activePreviewItemId === PROJECT_MARKETPLACE_PREVIEW_ID}
                  onOpenMarketplace={isSessionPersistenceReady ? openMarketplacePreview : undefined}
                  scheduleDetailId={
                    scheduleDetail?.target.projectId === scopedProjectId
                      ? scheduleDetail.id
                      : undefined
                  }
                  onScheduleDetail={setScheduleDetail}
                  isScheduleOpen={scheduleProject === scopedProjectId}
                  scheduleSessionId={scheduleScope?.sessionId}
                  onOpenSchedule={isSessionPersistenceReady ? toggleSchedule : undefined}
                  isComputeOpen={
                    canOpenProjectCompute && activePreviewItemId === PROJECT_COMPUTE_PREVIEW_ID
                  }
                  onOpenCompute={canOpenProjectCompute ? () => openComputePreview() : undefined}
                  onOpenSession={openSessionWithoutExportError}
                  onRenameSession={sessionController.actions.openEdit}
                  onRenameSessionTitle={sessionController.actions.renameTitle}
                  canDownloadArtifacts={canDownloadArtifacts('session')}
                  onDownloadArtifacts={sessionController.actions.openDownloadArtifacts}
                  onOpenArtifacts={
                    isSessionPersistenceReady ? openSessionArtifactsPreview : undefined
                  }
                  onCheckArtifacts={
                    window.api.artifacts?.sessionReproducibility ? setCheckSession : undefined
                  }
                  onViewNotebook={sessionController.actions.openNotebook}
                  onForkSession={sessionForkAvailable() ? forkSession : undefined}
                  onExportDiagnostics={sessionDiagnosticsAvailable() ? openDiagnostics : undefined}
                  onExportPackage={sessionPackageExportAvailable() ? openPackageExport : undefined}
                  onExportSession={
                    typeof window.api.sessions?.exportConversation === 'function'
                      ? sessionController.actions.openExportConversation
                      : undefined
                  }
                  onTogglePin={(session) => {
                    sessionController.actions.togglePin(session)
                  }}
                  canArchiveSession={canArchiveSession}
                  onArchiveSession={sessionController.actions.archive}
                  onDeleteSession={sessionController.actions.openDelete}
                  onOpenSettings={openSettings}
                  onOpenProjectSettings={() => {
                    if (activeProject) projectFormDialog.openEditDialog(activeProject)
                  }}
                  onNewProject={projectFormDialog.openCreateDialog}
                  canDownloadProjectArtifacts={
                    canDownloadArtifacts('project') &&
                    !isDownloadingProjectArtifacts &&
                    canCollectProjectArtifacts
                  }
                  onDownloadProjectArtifacts={() => setIsProjectDownloadOpen(true)}
                  sidebarToggle={sidebarToggle}
                  sidebarToggleButtonRef={sidebarToggleRef}
                />
              )}
              renderMobileSidebar={({ isOpen, close }) => (
                <WorkspaceSidebarContainer
                  projectId={scopedProjectId}
                  isProjectArchived={activeProject?.archivedAt !== undefined}
                  projectName={activeProject?.name ?? t('Project')}
                  activeSessionId={selectedSessionId}
                  canCreateConversation={isSessionPersistenceReady}
                  canMutateConversations={isSessionPersistenceReady}
                  canDeleteConversations={canDeleteConversations}
                  onGoHome={() => {
                    close()
                    goHome('user')
                  }}
                  onNewConversation={() => {
                    close()
                    openNewConversation()
                  }}
                  isFilesOpen={activePreviewItemId === PROJECT_FILES_PREVIEW_ID}
                  onOpenFiles={() => {
                    close()
                    openFilesPreview()
                  }}
                  isLibraryOpen={activePreviewItemId === PROJECT_LIBRARY_PREVIEW_ID}
                  onOpenLiterature={() => {
                    if (openLibraryPreview()) close()
                  }}
                  isMarketplaceOpen={activePreviewItemId === PROJECT_MARKETPLACE_PREVIEW_ID}
                  onOpenMarketplace={
                    isSessionPersistenceReady
                      ? () => {
                          if (openMarketplacePreview()) close()
                        }
                      : undefined
                  }
                  scheduleDetailId={
                    scheduleDetail?.target.projectId === scopedProjectId
                      ? scheduleDetail.id
                      : undefined
                  }
                  onScheduleDetail={setScheduleDetail}
                  isScheduleOpen={scheduleProject === scopedProjectId}
                  scheduleSessionId={scheduleScope?.sessionId}
                  onOpenSchedule={isSessionPersistenceReady ? toggleSchedule : undefined}
                  isComputeOpen={
                    canOpenProjectCompute && activePreviewItemId === PROJECT_COMPUTE_PREVIEW_ID
                  }
                  onOpenCompute={
                    canOpenProjectCompute
                      ? () => {
                          close()
                          openComputePreview()
                        }
                      : undefined
                  }
                  onOpenSession={(sessionId) => {
                    close()
                    openSessionWithoutExportError(sessionId)
                  }}
                  onRenameSession={(session) => {
                    close()
                    sessionController.actions.openEdit(session)
                  }}
                  canDownloadArtifacts={canDownloadArtifacts('session')}
                  onDownloadArtifacts={(session) => {
                    close()
                    sessionController.actions.openDownloadArtifacts(session)
                  }}
                  onOpenArtifacts={
                    isSessionPersistenceReady
                      ? (session) => {
                          close()
                          openSessionArtifactsPreview(session)
                        }
                      : undefined
                  }
                  onCheckArtifacts={
                    window.api.artifacts?.sessionReproducibility
                      ? (session) => {
                          close()
                          setCheckSession(session)
                        }
                      : undefined
                  }
                  onViewNotebook={(session) => {
                    close()
                    sessionController.actions.openNotebook(session)
                  }}
                  onForkSession={
                    sessionForkAvailable()
                      ? async (session) => {
                          close()
                          await forkSession(session)
                        }
                      : undefined
                  }
                  onExportDiagnostics={sessionDiagnosticsAvailable() ? openDiagnostics : undefined}
                  onExportPackage={
                    sessionPackageExportAvailable()
                      ? async (session) => {
                          close()
                          await openPackageExport(session)
                        }
                      : undefined
                  }
                  onExportSession={
                    typeof window.api.sessions?.exportConversation === 'function'
                      ? (session) => {
                          close()
                          sessionController.actions.openExportConversation(session)
                        }
                      : undefined
                  }
                  onTogglePin={(session) => {
                    close()
                    sessionController.actions.togglePin(session)
                  }}
                  canArchiveSession={canArchiveSession}
                  onArchiveSession={(session) => {
                    close()
                    sessionController.actions.archive(session)
                  }}
                  onDeleteSession={(session) => {
                    close()
                    sessionController.actions.openDelete(session)
                  }}
                  onOpenSettings={() => {
                    close()
                    openSettings()
                  }}
                  onOpenProjectSettings={() => {
                    close()
                    if (activeProject) projectFormDialog.openEditDialog(activeProject)
                  }}
                  onNewProject={() => {
                    close()
                    projectFormDialog.openCreateDialog()
                  }}
                  canDownloadProjectArtifacts={
                    canDownloadArtifacts('project') &&
                    !isDownloadingProjectArtifacts &&
                    canCollectProjectArtifacts
                  }
                  onDownloadProjectArtifacts={() => {
                    close()
                    setIsProjectDownloadOpen(true)
                  }}
                  mobileMode
                  isMobileOpen={isOpen}
                  onMobileClose={close}
                />
              )}
              renderConversation={renderConversation}
            />
          )}

          <EditSessionDialog
            onCloseAutoFocus={(event) => {
              const target = sessionInfoReturnFocusRef.current
              sessionInfoReturnFocusRef.current = null
              if (target?.isConnected) {
                event.preventDefault()
                target.focus()
              }
            }}
            session={sessionController.view.dialogs.edit?.session}
            titleDraft={sessionController.view.dialogs.edit?.titleDraft ?? ''}
            descriptionDraft={sessionController.view.dialogs.edit?.descriptionDraft ?? ''}
            isSaving={sessionController.view.dialogs.edit?.isSaving}
            error={sessionController.view.dialogs.edit?.error}
            onTitleDraftChange={sessionController.actions.changeEditTitleDraft}
            onDescriptionDraftChange={sessionController.actions.changeEditDescriptionDraft}
            onCancel={sessionController.actions.closeEdit}
            onConfirmEdit={sessionController.actions.confirmEdit}
          />
          <DeleteSessionDialog
            session={sessionController.view.dialogs.delete?.session}
            projectName={deleteSessionProjectName}
            canDelete={canDeleteConversations}
            isDeleting={sessionController.view.dialogs.delete?.isDeleting}
            error={sessionController.view.dialogs.delete?.error ?? undefined}
            onCancel={sessionController.actions.closeDelete}
            onConfirmDelete={conversation.actions.delete}
          />
          <DownloadSessionArtifactsDialog
            session={sessionController.view.dialogs.downloadArtifacts ?? undefined}
            onClose={sessionController.actions.closeDownloadArtifacts}
          />
          {diagnosticSession && (
            <SessionDiagnosticsDialog
              key={JSON.stringify([diagnosticSession.projectId, diagnosticSession.sessionId])}
              identity={diagnosticSession}
              onClose={() => setDiagnosticSession(undefined)}
            />
          )}
          <SessionReproducibilityDialog
            session={checkSession}
            onClose={() => setCheckSession(undefined)}
          />
          <ConversationExportDialog
            session={sessionController.view.dialogs.exportConversation ?? undefined}
            currentSession={currentExportConversationSession}
            onClose={sessionController.actions.closeExportConversation}
          />
          <DownloadProjectArtifactsDialog
            project={isProjectDownloadOpen ? activeProject : undefined}
            onClose={() => setIsProjectDownloadOpen(false)}
            onDownloadingChange={setIsDownloadingProjectArtifacts}
          />

          {!secondary && (
            <PreviewPdfOwnerContext.Provider
              value={secondaryTab ? (dialogPreviewOwner?.pdfOwner ?? null) : undefined}
            >
              <FilePreviewDialog
                onFocusFallback={() => previewFocusFallbackRef.current?.focus()}
                item={previewDialogItem}
                onClose={usePreviewWorkbenchStore.getState().closeFileDialog}
                onItemChange={usePreviewWorkbenchStore.getState().openFileDialog}
                {...dialogInteractions}
              />
            </PreviewPdfOwnerContext.Provider>
          )}

          <SessionNotebookDialog
            session={sessionController.view.dialogs.notebook ?? undefined}
            onClose={sessionController.actions.closeNotebook}
          />

          <JobDetailModal
            key={sessionController.view.dialogs.jobList.sessionId}
            open={sessionController.view.dialogs.jobList.open}
            sessionId={sessionController.view.dialogs.jobList.sessionId}
            initialJob={sessionController.view.dialogs.jobList.initialJob}
            onClose={sessionController.actions.closeJobList}
          />

          <ProjectFormDialog {...projectFormDialog.dialogProps} />
        </PdfAnnotationsProvider>
      </BookmarksProvider>
    </main>
  )
  return (
    <LibraryReferenceActionsContext.Provider
      value={
        isSessionPersistenceReady && activeProjectId
          ? {
              projectId: scopedProjectId,
              currentSessionId: selectedSessionId ?? undefined,
              canAddToCurrent: canEditDraft && activeSession?.contentLoaded !== false,
              add: addLibraryReferences
            }
          : undefined
      }
    >
      <LibraryPreviewNavigationContext.Provider value={onOpenLibraryMention}>
        <NotebookSessionRootContext.Provider value={activeNotebookReference?.notebookSessionRoot}>
          <ImageEditingProvider>{content}</ImageEditingProvider>
        </NotebookSessionRootContext.Provider>
      </LibraryPreviewNavigationContext.Provider>
    </LibraryReferenceActionsContext.Provider>
  )
}

export { WorkspacePage }
