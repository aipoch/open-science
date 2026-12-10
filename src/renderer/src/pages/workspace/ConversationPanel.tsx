import { useContext as useTabContext } from 'react'
import { TabPresentationContext } from './workspace-tab-presentation'
import {
  sessionTab,
  draftTab,
  tabPane,
  useWorkspaceTabs,
  type WorkspacePane
} from '@/stores/workspace-tabs-store'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { TEAM_PROVIDER_TYPE } from '../../../../shared/team'
import { useImageComposerHost } from './image-edit/image-composer-bridge'
import { imageEditorScope } from './image-edit/image-editor-state'
import { usePromptOptimization } from './composer/use-prompt-optimization'

import { ScheduleCardsProvider } from './schedules/ScheduleMessageCard'
import { ResearchVideoButton } from '../../components/research-video-button'
import type { TFunction } from 'i18next'
import { ComposerNoticeSlot } from '@/components/notices/ComposerNoticeSlot'
import { NotebookStopNotice } from './NotebookStopNotice'
import { resolveProjectId } from '../../../../shared/project-scope'
import type { SessionWriteIssue } from '@/lib/session-persistence/session-write-recovery'
import { useComposerNotices } from '@/lib/composer-notice/use-composer-notices'
import {
  formatNoticeDiagnostics,
  noticePresentation,
  type NoticeActionHandlers
} from '@/components/notices/composer-notice-catalog'
import {
  SplitButton,
  SplitButtonGroup,
  SplitButtonPrimary,
  SplitButtonTrigger,
  SplitButtonContent
} from '@/components/ui/split-button'
import type { AgentAuthenticationRecovery } from './use-agent-authentication-recovery'
import {
  pendingWorkspaceElicitations,
  useWorkspaceElicitationFailures
} from '@/lib/acp/useWorkspaceElicitation'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import { useWorkspaceOperationErrors } from '@/lib/acp/workspace-operation-error'
import { checkWorkspaceSendStatus } from '@/lib/session-persistence/session-persistence'
import {
  PackageExportProgressButton,
  PackageOperationIndicator
} from '@/components/SessionPackageOperation'
import { forkSession, sessionForkAvailable } from '@/lib/session-fork'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSessionPendingInteractions } from '@/hooks/useSessionPendingInteractions'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import { replayAnnotationTarget } from '../../../../shared/replay-reference'
import { composerContextRowClassName } from './SessionDiscussionBar'
import { SessionDiscussionButton } from './SessionDiscussionButton'
import { discussionDraftAnnotations } from './discussion-send-context'
import { SessionDiscussionSource } from './SessionDiscussionSource'
import { SessionHeaderMenu } from './SessionHeaderMenu'
import { SessionInfoPopover } from './SessionInfoPopover'
import { isImportedSession } from './session-action-menu'
import { AnnotationTransferSource } from './annotations/AnnotationTransferSource'
import { useAnnotationDrop } from './annotations/use-annotation-drop'
import { mentionProjectFile } from './project-file-mention'
import { UnavailablePlanNotice } from './session-plan/UnavailablePlanNotice'
import { sideChatBlock, sideChatBlockMessage } from './side-chat-availability'
import { useProjectFileMentionDrop } from './use-project-file-mention-drop'
import { createSessionReplayItem, DISCUSSION_DRAFT_CONFLICT } from './workspace-session-actions'

/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */
import { NotificationBell } from '@/components/NotificationBell'
import { SessionPersistenceAlert } from '@/components/SessionPersistenceAlert'
import { ProjectPackageDropZone } from '@/components/ProjectPackageDropZone'
import { SpecialistUnavailableNotice } from './SpecialistUnavailableNotice'
import { useNoticeCountdown } from '@/components/use-notice-countdown'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverAnchor, PopoverPanel } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { sessionPackageImportAvailable } from '@/lib/session-package-capabilities'
import { cn } from '@/lib/utils'
import { ConnectorCredentialControls } from '@/pages/settings/ConnectorCredentialDialog'
import {
  createSessionPlanPreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  isCurrentQuestionBranch,
  projectSessionActionability
} from '@/stores/session-actionability'
import { useSessionStore } from '@/stores/session-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { useSettingsStore } from '@/stores/settings-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { resolveEffectiveSpecialistSkills } from '@aipoch/specialists'
import {
  ArrowUp,
  BookMarked,
  BookOpen,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  FileText,
  GitBranch,
  ListChecks,
  Loader2,
  LockKeyhole,
  Menu,
  MessageCircleMore,
  PanelRight,
  Play,
  Plus,
  RotateCcw,
  ScanEye,
  Square,
  Stethoscope,
  Undo2,
  WandSparkles,
  X
} from 'lucide-react'
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps
} from 'react'
import { useTranslation } from 'react-i18next'
import type {
  DelegatedWorkUnavailableReason,
  ElicitationAnswer,
  ElicitationProjection,
  ElicitationResponse,
  PendingElicitationRequest
} from '../../../../shared/acp'
import { resolveAgentUserChoiceQuestions } from '../../../../shared/elicitation'
import type {
  AcpPermissionGrant,
  AcpPermissionRequest
} from '../../../../shared/acp-permission-contract'
import type { AcpContextUsage } from '../../../../shared/acp-usage-contract'
import type { TextAnnotation } from '../../../../shared/annotation-contract'
import { validateAnnotations, type AnnotationValidationError } from '../../../../shared/annotations'
import type { LinkedFolderFileReference } from '../../../../shared/artifacts'
import type { JobSummary } from '../../../../shared/compute'
import type { NotebookSessionReference } from '../../../../shared/notebook'
import type {
  PermissionProfileId,
  SessionPermissionProfileState
} from '../../../../shared/permission-profiles'
import {
  MAX_SESSION_PDF_CONTEXTS,
  latestOutcomePrompt,
  resolvePreparationNoticeBaseline
} from '../../../../shared/session-persistence'
import type {
  ConnectorCredentialRequest,
  SessionAgentConfiguration
} from '../../../../shared/settings'
import { MAX_UPLOAD_FILE_BYTES, formatUploadSizeLimit } from '../../../../shared/uploads'
import { getAvatarColor } from '../settings/specialist-icons'
import { BackgroundTasksChip } from './BackgroundTasksChip'
import { ComposerAgentControlsMenu } from './ComposerAgentControlsMenu'
import { ComposerComputeTargetIndicator } from './ComposerComputeTargetIndicator'
import { ComposerContextUsage } from './ComposerContextUsage'
import { ComposerMessageQueueContent, ComposerMessageQueueTrigger } from './ComposerMessageQueue'
import { ComposerModelPicker } from './ComposerModelPicker'
import { ComposerSpecialistPicker } from './ComposerSpecialistPicker'
import { ComposerYourFilesMenu } from './ComposerYourFilesMenu'
import { ContextWindowDialog } from './ContextWindowDialog'
import { NewConversationStart, SessionPackageEntryRow } from './EmptyConversationBanner'
import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { PermissionApprovalControls } from './PermissionApprovalControls'
import { ReadingContextPicker } from './ReadingContextPicker'
import { ReportErrorDialog } from './ReportErrorDialog'
import { ResizableBottomPanel } from './ResizableBottomPanel'
import { SessionBackgroundActivity } from './SessionBackgroundActivity'
import { SessionSwitchSkeleton } from './SessionSwitchSkeleton'
import { SubagentAvailabilityNotice, SubagentsBar } from './SubagentReleaseSurfaces'
import { type TurnOutcomeActions } from './TurnOutcomeNotice'
import { WorkspaceDelegatedQuestionCard } from './WorkspaceDelegatedQuestionCard'
import { WorkspaceElicitationCard, WorkspaceElicitationRecovery } from './WorkspaceElicitationCard'
import { WorkspaceMessageScroller } from './WorkspaceMessageScroller'
import { AnnotationDraftCards } from './annotations/AnnotationCards'
import { requestAnnotationReveal } from './annotations/annotation-reveal'
import { annotationValidationMessage } from './annotations/annotation-validation-message'
import { BookmarksPopover } from './bookmarks/BookmarksPopover'
import { useBookmarks } from './bookmarks/bookmark-context'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-events'
import { isDesktopRenderer } from '@/lib/interface-scale'
import { supportsBrowserDictation } from './dictation/capture'
import { ComposerDictation } from './dictation/ComposerDictation'
import type { DictationTarget } from './dictation/draft-delivery'
import { isComposerDraftDeleted } from './composer-draft-storage'
import { ComposerEditor } from './composer/ComposerEditor'
import type { ComposerEditorHandle, DictationInsertion } from './composer/ComposerEditor'
import {
  appendArtifactMention,
  docFromTemplate,
  docIsEmpty,
  docToSkillIds,
  docToText,
  pastedTextAttachmentDomId,
  pastedTextPreviewName,
  plainTextFromTemplate,
  type ComposerDoc,
  type ComposerPastedTextNode
} from './composer/composer-doc'
import { type SessionReportSubject } from './error-report'
import { FileTypeIcon } from './file-type-icon'
import { workspaceHandoffLifecycleClient } from './handoff-lifecycle-source'
import { PlanProgressChip, WorkspacePlanCard } from './session-plan/SessionPlanSurfaces'
import { selectActiveBranchPlan } from './session-plan/active-branch-plan'
import { isPlanProgressVisible } from './session-plan/plan-progress'
import { respondToSessionPlan } from './session-plan/respond-to-session-plan'
import {
  projectDelegatedQuestionQueue,
  projectSessionSubagents
} from './subagent-release-projection'
import type { ConversationSubmissions } from './use-conversation-submissions'
import { useSessionBackgroundTasks } from './use-session-background-tasks'
import { type SideChatController } from './use-side-chat-controller'
import type { WorkspaceComposerController } from './workspace-composer-controller'
import type { WorkspaceConversationController } from './workspace-conversation-controller'
import { resolveCurrentTurnOutcomeItem } from './workspace-conversation-timeline'
import { WorkspaceMessageEditStateProvider } from './workspace-message-edit-state'
import type { WorkspaceSessionController } from './workspace-session-controller'
import { resolveSessionRecoveryPresentation } from './workspace-session-recovery'

const composerInteractiveTransitionClassName = 'transition-colors duration-200 ease-out'

const composerIconButtonClassName = cn(
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-300 hover:bg-bg-200 hover:text-text-100 focus-visible:keyboard-focus disabled:cursor-not-allowed disabled:opacity-50',
  composerInteractiveTransitionClassName
)

const composerSplitSendPrimaryButtonClassName = cn(
  "relative h-8 w-8 border-0 bg-transparent bg-clip-border text-primary-foreground hover:bg-primary-foreground/10 hover:text-primary-foreground focus-visible:keyboard-focus disabled:cursor-not-allowed disabled:opacity-100 disabled:hover:bg-transparent [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-y-1.5 [@media(pointer:coarse)]:before:-left-3 [@media(pointer:coarse)]:before:right-0 [@media(pointer:coarse)]:before:content-['']",
  composerInteractiveTransitionClassName
)

const composerSplitSendMenuButtonClassName = cn(
  "relative h-8 w-8 border-0 bg-transparent bg-clip-border text-primary-foreground hover:bg-primary-foreground/10 hover:text-primary-foreground active:translate-y-px aria-expanded:bg-primary-foreground/10 aria-expanded:text-primary-foreground focus-visible:keyboard-focus motion-reduce:active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-100 disabled:hover:bg-transparent [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-y-1.5 [@media(pointer:coarse)]:before:left-0 [@media(pointer:coarse)]:before:-right-3 [@media(pointer:coarse)]:before:content-['']",
  composerInteractiveTransitionClassName
)

const composerCancelButtonClassName = cn(
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-bg-200 text-text-000 hover:bg-bg-300 focus-visible:keyboard-focus',
  composerInteractiveTransitionClassName
)
const ComposerDock = ({
  pending,
  isNewConversation,
  children
}: {
  pending: boolean
  isNewConversation: boolean
  children: React.ReactNode
}): React.JSX.Element => (
  <div
    data-testid="conversation-composer-dock"
    data-placement={isNewConversation ? 'start' : 'bottom'}
    aria-hidden={pending || undefined}
    className={cn(
      'relative shrink-0',
      pending && 'h-24 md:h-20',
      isNewConversation && 'min-h-0 flex-1 overflow-y-auto'
    )}
  >
    {pending ? null : children}
  </div>
)

const composerContentClassName = 'mx-auto w-full max-w-4xl'
const attachmentChipClassName =
  'flex h-9 min-w-0 max-w-[220px] items-center gap-2 rounded-lg border border-border-200 bg-bg-200 px-2 text-text-000'
const attachmentRemoveButtonClassName = cn(
  "relative flex size-6 shrink-0 items-center justify-center rounded-md text-text-300 hover:bg-bg-300 hover:text-text-000 active:translate-y-px focus-visible:keyboard-focus motion-reduce:active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-2 [@media(pointer:coarse)]:before:content-['']",
  composerInteractiveTransitionClassName
)
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4
 * component: reversible paste attachment + inline locator · genre: modern-minimal · theme: existing
 * states: default · hover · focus · active · disabled · loading · error · success
 * slop: pass (1–58) · contrast: inherited semantic tokens · mobile: pass (34, 49–57)
 */
const pastedTextRestoreButtonClassName = cn(
  'flex h-full min-w-0 flex-1 flex-col justify-center rounded-md text-left hover:text-text-100 active:translate-y-px focus-visible:keyboard-focus motion-reduce:active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50',
  composerInteractiveTransitionClassName
)
// Read from two places (pointer-fine tooltip and coarse-pointer hint), so it takes t rather than
// holding a formatted English string that would reach the screen untranslated.
const attachmentLimitsText = (t: TFunction): string =>
  t('Any file type · {{size}} per file. Large files are linked, not embedded.', {
    size: formatUploadSizeLimit(MAX_UPLOAD_FILE_BYTES)
  })

const ResizableElicitationComposer = ({
  children,
  choice,
  collapsed
}: React.PropsWithChildren<{ choice: boolean; collapsed: boolean }>): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <ResizableBottomPanel
      ariaLabel={t('Resize question panel')}
      testId="elicitation-composer"
      scrollTestId="elicitation-composer-scroll"
      constrainGrowthToOverflow
      minimumContentSelector='[data-elicitation-option-row="true"]'
      minimumContentIndex={1}
      contentScrollSelector={choice ? '[data-testid="elicitation-options"]' : undefined}
      collapsed={collapsed}
    >
      {children}
    </ResizableBottomPanel>
  )
}

const ResizablePermissionComposer = ({ children }: React.PropsWithChildren): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <ResizableBottomPanel
      ariaLabel={t('Resize permission panel')}
      testId="permission-composer"
      scrollTestId="permission-composer-scroll"
      constrainGrowthToOverflow
    >
      {children}
    </ResizableBottomPanel>
  )
}

const ResizableCredentialComposer = ({ children }: React.PropsWithChildren): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <ResizableBottomPanel
      ariaLabel={t('Resize credential panel')}
      testId="credential-composer"
      scrollTestId="credential-composer-scroll"
      constrainGrowthToOverflow
    >
      {children}
    </ResizableBottomPanel>
  )
}

const ResizablePlanComposer = ({
  children
}: {
  children: (expanded: boolean) => React.ReactNode
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(true)
  return (
    <ResizableBottomPanel
      ariaLabel={t('Resize Plan panel')}
      testId="plan-composer"
      scrollTestId="plan-composer-scroll"
      constrainGrowthToOverflow
      collapsed={!expanded}
      collapseControl={{
        label: expanded ? t('Collapse Plan') : t('Expand Plan'),
        onToggle: () => setExpanded((value) => !value)
      }}
    >
      {children(expanded)}
    </ResizableBottomPanel>
  )
}

// Formats the compact size label shown under each composer attachment chip.
const formatAttachmentSize = (size: number): string => {
  if (size < 1024) return `${size} B`

  const kilobytes = size / 1024

  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`

  const megabytes = kilobytes / 1024
  if (megabytes < 1024) return `${Math.round(megabytes)} MB`

  return `${(megabytes / 1024).toFixed(1)} GB`
}

type ConversationPanelView = {
  activeSession: ChatSession | undefined
  sessionLoadError?: string
  onRetrySessionLoad?: () => void
  authenticationRecovery?: AgentAuthenticationRecovery
  onComposerFocus?: () => void
  composerFocusKey?: string
  canEditDraft: boolean
  canEditLocalDraft?: boolean
  sendPreparing?: boolean
  persistenceBlocked?: boolean
  persistenceIssue?: SessionWriteIssue
  actionErrorCode?: string
  actionError: string | null
  sideChatDisabledReason?: string
  sessionImport?: { projectId: string; projectName?: string; canImport: boolean }
}

type ConversationPanelSpecialist = {
  view: {
    specialist: WorkspaceSessionController['view']['specialist']
  }
  actions: Pick<
    WorkspaceSessionController['actions'],
    'selectSpecialist' | 'retrySpecialistSelection' | 'chooseOtherSpecialist' | 'useMainAgent'
  >
}

type ConversationPanelLayout = {
  isPreviewPanelCollapsed: boolean
  togglePreviewPanel: () => void
  openSidebar: () => void
  onOpenLibraryMention?: (scope: { collectionId?: string; collectionName?: string }) => void
}

type ConversationPanelPermissions = {
  requests: AcpPermissionRequest[]
  credentialRequests: ConnectorCredentialRequest[]
  permissionProfile: PermissionProfileId
  permissionProfileState: SessionPermissionProfileState | undefined
  permissionGrants: AcpPermissionGrant[]
  canChangePermissionProfile: boolean
  respond: (requestId: string, optionId?: string) => Promise<void>
  changeProfile: (profile: PermissionProfileId) => void
  revokeGrant: (categoryKey: string) => void
  clearGrants: () => void
}

type ConversationPanelElicitation = {
  requests: PendingElicitationRequest[]
  respond: (response: ElicitationResponse) => Promise<void>
}

type ConversationPanelAgentControls = {
  canChange: boolean
  canChangeAutoReview: boolean
  canChangeMemory: boolean
  canChangeSpecialist: boolean
  modelConfiguration?: SessionAgentConfiguration
  modelUnavailable?: boolean
  changeModelConfiguration?: (configuration: SessionAgentConfiguration) => void
  autoReviewEnabled: boolean
  memoryEnabled?: boolean
  delegationEnabled?: boolean
  delegationPending?: boolean
  delegationHasLiveAttempts?: boolean
  canChangeDelegation?: boolean
  delegationDisabledReason?: string
  memoryDisabledReason?: string
  enabledComputeHosts: string[]
  selectedComputeHosts?: string[]
  toggleAutoReview: (enabled: boolean) => void
  toggleMemory?: (enabled: boolean) => void
  toggleDelegation?: (enabled: boolean) => void | Promise<void>
  setComputeHostEnabled?: (providerId: string, enabled: boolean) => void
  setComputeHostSelected?: (providerId: string, selected: boolean) => void
}

type ConversationPanelContextWindow = {
  usage: AcpContextUsage | undefined
  canCompact: boolean
  compactDisabledReason: string
  compact: () => void
}

type ConversationPanelReview = {
  disabled: boolean
  running: boolean
  request: () => void
}

type ConversationPanelSaveAsSkill = {
  disabled: boolean
  disabledReason?: string
  running: boolean
  request: () => void
}

type ConversationPanelWslSetup = {
  start: () => Promise<boolean>
}

type ConversationPanelWorkflows = {
  artifactFinalization: {
    running: boolean
    retryingPromptMessageId?: string
    request: (sessionId: string, promptMessageId: string) => void
  }
  review: ConversationPanelReview
  saveAsSkill: ConversationPanelSaveAsSkill
  wslSetup: ConversationPanelWslSetup
}

type ConversationPanelSessionTools = {
  menuBindings?: React.ComponentProps<typeof SessionHeaderMenu>['bindings']
  exportDiagnostics?: (session: ChatSession) => void
  newConversation?: (targetPane?: WorkspacePane) => void
  retryPersistence?: (target: string) => void
  newConversationAfterSizeLimit?: () => void
  discardPersistence?: () => void
  togglePin?: (session: ChatSession) => void
  editSession?: (session: ChatSession) => void
  notebookReference: NotebookSessionReference | undefined
  openNotebook: (notebook: NotebookSessionReference, runId?: string) => void
  openJobs: (sessionId: string) => void
  openJob?: (job: JobSummary) => void
  openSession?: (sessionId: string) => void
}

type ConversationPanelSubagents = {
  unavailable?: DelegatedWorkUnavailableReason
  stop: () => void | Promise<void>
}

const noopSubscribeComposerDoc = (): (() => void) => () => undefined

const conversationPanelDocSnapshot = (doc: ComposerDoc): string => {
  let hasTextDraft = false
  let hasNonEmpty = false
  let pastedSignature = ''
  for (const node of doc.nodes) {
    if (node.type === 'text') {
      if (/\S/.test(node.text)) {
        hasTextDraft = true
        hasNonEmpty = true
      }
      continue
    }
    hasNonEmpty = true
    if (node.type === 'pasted-text') {
      pastedSignature += `|${node.id}:${node.attachmentId ?? ''}:${node.transferId ?? ''}`
    }
  }
  const flags = (hasTextDraft ? 1 : 0) | (hasNonEmpty ? 2 : 0)
  return pastedSignature ? `${flags}${pastedSignature}` : String(flags)
}

type DocStoreBinding = {
  subscribeDoc: (listener: () => void) => () => void
  getDoc: () => ComposerDoc
}

const LiveComposerEditor = ({
  subscribeDoc,
  getDoc,
  ...props
}: Omit<ComponentProps<typeof ComposerEditor>, 'doc'> & DocStoreBinding): React.JSX.Element => {
  const doc = useSyncExternalStore(subscribeDoc, getDoc, getDoc)
  return <ComposerEditor {...props} doc={doc} />
}

const LiveComposerDictation = ({
  subscribeDoc,
  getDoc,
  ...props
}: Omit<ComponentProps<typeof ComposerDictation>, 'doc'> &
  DocStoreBinding): React.JSX.Element | null => {
  const doc = useSyncExternalStore(subscribeDoc, getDoc, getDoc)
  return <ComposerDictation {...props} doc={doc} />
}

type ConversationPanelProps = {
  view: ConversationPanelView
  composer: Pick<WorkspaceComposerController, 'view' | 'actions'>
  conversation: WorkspaceConversationController
  sideChat: SideChatController
  specialist: ConversationPanelSpecialist
  layout: ConversationPanelLayout
  permissions: ConversationPanelPermissions
  elicitation: ConversationPanelElicitation
  agentControls: ConversationPanelAgentControls
  contextWindow: ConversationPanelContextWindow
  workflows: ConversationPanelWorkflows
  sessionTools: ConversationPanelSessionTools
  subagents: ConversationPanelSubagents
  submissions: ConversationSubmissions
}

// Middle chat surface owns the visible conversation and local message composer UI.
const ConversationPanel = ({
  view,
  composer,
  conversation,
  sideChat: sideChatController,
  specialist,
  layout,
  permissions,
  elicitation,
  agentControls,
  contextWindow,
  workflows,
  sessionTools,
  subagents,
  submissions
}: ConversationPanelProps): React.JSX.Element => {
  const tabPresentation = useTabContext(TabPresentationContext)
  const { t } = useTranslation()
  const { total: bookmarkCount, loadError: bookmarkLoadError } = useBookmarks()
  const {
    activeSession,
    sessionLoadError,
    onRetrySessionLoad,
    composerFocusKey,
    canEditDraft,
    canEditLocalDraft = canEditDraft,
    persistenceBlocked,
    persistenceIssue,
    actionError,
    actionErrorCode,
    sideChatDisabledReason,
    sessionImport
  } = view
  const sourceSession = useSessionStore((state) =>
    state.sessions.find((session) => session.id === activeSession?.branchSource?.sessionId)
  )
  const sourceSessionNumber = sourceSession?.number
  const sourceSessionId = activeSession?.branchSource?.sessionId
  const openSourceSession = sessionTools.openSession
  const forkSourceContent = useMemo(
    () =>
      sourceSessionId && openSourceSession ? (
        <div className="mb-2 flex items-center gap-2 text-xs">
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
          <GitBranch className="size-3 text-muted-foreground" aria-hidden="true" />
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => openSourceSession(sourceSessionId)}
          >
            {sourceSessionNumber !== undefined
              ? t('Continued from chat #{{number}}', { number: sourceSessionNumber })
              : t('Continued from chat')}
          </button>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </div>
      ) : null,
    [openSourceSession, sourceSessionId, sourceSessionNumber, t]
  )
  const hasBookmarkEntry = Boolean(activeSession && (bookmarkCount > 0 || bookmarkLoadError))
  const {
    view: {
      annotations,
      attachments,
      transfers: attachmentTransfers,
      error: composerError,
      errorFailure: composerFailure,
      errorDetail: composerErrorDetail,
      attachmentNotice,
      historyStatus,
      isHistoryBrowsing,
      isUploading: isUploadingAttachments,
      isWslSetupDraft,
      caretRequest,
      readingContext: pdfContext
    },
    actions: {
      discardWslSetupDraft,
      changeDoc: onDraftDocChange,
      addAnnotation: onAddAnnotation,
      updateAnnotationNote: onUpdateAnnotationNote,
      removeAnnotation: onRemoveAnnotation,
      navigateHistory: onNavigateHistory,
      stageFiles: onStageAttachmentFiles,
      stagePastedText: onStagePastedText,
      cancelTransfer: onCancelAttachmentTransfer,
      retryTransfer: onRetryAttachmentTransfer,
      removeAttachment: onRemoveAttachment,
      restorePastedText: onRestorePastedText,
      undo: onUndo,
      redo: onRedo,
      setError: onSetComposerError,
      linkReadingContext,
      openReadingContext,
      unlinkReadingContext,
      dismissAutomaticReading
    }
  } = composer
  const subscribeComposerDoc = composer.view.subscribeDoc ?? noopSubscribeComposerDoc
  const getComposerDoc = composer.view.getDoc ?? (() => composer.view.doc)
  useSyncExternalStore(
    subscribeComposerDoc,
    () => conversationPanelDocSnapshot(getComposerDoc()),
    () => conversationPanelDocSnapshot(getComposerDoc())
  )
  const snapshotDoc = getComposerDoc()
  const discussionAnnotations = discussionDraftAnnotations(activeSession, annotations).filter(
    (item) => replayAnnotationTarget(item)
  )
  // Stable identities across re-renders: the transcript memo compares these callbacks, so an
  // inline closure would re-render every message on each composer state change.
  const annotationSourceId = `main:${activeSession?.projectId}:${activeSession?.id}:${composerFocusKey ?? 'composer'}`
  const annotationDrop = useAnnotationDrop({
    targetId: annotationSourceId,
    projectId: activeSession?.projectId ?? '',
    parentSessionId: activeSession?.id ?? '',
    disabled: !canEditDraft || !activeSession,
    receive: ({ annotation }) => !onAddAnnotation(annotation)
  })
  // Dropping a file card from the project Files view mentions it in this composer: the drop only
  // resolves the head Version and hands the reference to the same store request the `@` popup and
  // Global Search use, so the chip and its guards stay identical across entry points.
  const fileMentionDrop = useProjectFileMentionDrop({
    disabled:
      !canEditDraft ||
      !activeSession ||
      typeof window.api?.managedFileVersions?.inspect !== 'function',
    receive: async ({ projectId, file }) => {
      const navigation = useNavigationStore.getState()
      const availability = navigation.artifactMentionAvailability
      if (
        navigation.activeProjectId !== projectId ||
        availability?.projectId !== projectId ||
        !availability.canMention
      )
        return false
      return (await mentionProjectFile(file)) === 'mentioned'
    }
  })
  const handleAddTranscriptAnnotation = useCallback(
    (annotation: TextAnnotation): AnnotationValidationError | undefined => {
      const error = onAddAnnotation(annotation)
      if (!error) onSetComposerError(null)
      return error
    },
    [onAddAnnotation, onSetComposerError]
  )
  const handleTranscriptAnnotationError = useCallback(
    (error: AnnotationValidationError): void => {
      onSetComposerError(annotationValidationMessage(error, t))
    },
    [onSetComposerError, t]
  )
  const handleUpdateTranscriptAnnotation = useCallback(
    (id: string, note: string): AnnotationValidationError | undefined => {
      const error = onUpdateAnnotationNote(id, note)
      if (!error) onSetComposerError(null)
      return error
    },
    [onSetComposerError, onUpdateAnnotationNote]
  )
  const onValidatedDraftDocChange = (
    nextDoc: Parameters<typeof onDraftDocChange>[0],
    caret?: Parameters<typeof onDraftDocChange>[1],
    userEdit = true
  ): void => {
    const previousDoc = getComposerDoc()
    if (
      userEdit &&
      previousDoc !== nextDoc &&
      JSON.stringify(nextDoc) !== JSON.stringify(previousDoc)
    )
      promptOptimization.edited()
    if (caret) onDraftDocChange(nextDoc, caret)
    else onDraftDocChange(nextDoc)
    const validation = validateAnnotations(annotations, docToText(nextDoc))
    onSetComposerError(validation ? annotationValidationMessage(validation, t) : null)
  }
  const {
    availability: {
      submit: canSendMessage,
      submitMode,
      revise: canEditMessage,
      resume: canResumeSession,
      branch: canBranchInNewSession,
      planResponse: canRespondToPlan
    },
    actions: {
      submit: { draft: submitDraft, restoredPlan: onRespondToRestoredPlan },
      revise: onSendEditedMessage,
      branch: onBranchFromAgentMessage,
      sideChat: { start: onStartSideChat },
      reportSessionSizeLimit: onSessionSizeLimit,
      resume: onResumeSession,
      recoverCodexSession: onRecoverCodexSession,
      cancel: onCancelRun
    },
    queue: messageQueue,
    optimisticMessage
  } = conversation
  const { retryHydration: onRetrySideChatHydration } = sideChatController

  const {
    isPreviewPanelCollapsed,
    togglePreviewPanel: onTogglePreviewPanel,
    openSidebar: onOpenSidebar
  } = layout
  const {
    requests: pendingPermissions,
    permissionProfile,
    permissionProfileState,
    permissionGrants,
    canChangePermissionProfile,
    respond: onRespondToPermission,
    changeProfile: onPermissionProfileChange,
    revokeGrant: onRevokePermissionGrant,
    clearGrants: onClearPermissionGrants
  } = permissions
  const { requests: pendingElicitations, respond: onRespondToElicitation } = elicitation
  const {
    canChange: canChangeAgentControls,
    canChangeAutoReview,
    canChangeMemory,
    canChangeSpecialist,
    modelConfiguration,
    modelUnavailable = false,
    changeModelConfiguration = () => undefined,
    autoReviewEnabled,
    memoryEnabled = true,
    delegationEnabled = true,
    delegationPending = false,
    delegationHasLiveAttempts = false,
    canChangeDelegation = false,
    delegationDisabledReason,
    memoryDisabledReason,
    enabledComputeHosts,
    selectedComputeHosts = [],
    toggleAutoReview: onAutoReviewToggle,
    toggleMemory: onMemoryToggle = () => undefined,
    toggleDelegation: onDelegationToggle = () => undefined,
    setComputeHostEnabled: onComputeHostEnabledChange = () => undefined,
    setComputeHostSelected: onComputeHostSelectedChange = () => undefined
  } = agentControls
  const {
    usage: contextUsage,
    canCompact: canCompactContext,
    compactDisabledReason: compactContextDisabledReason,
    compact: onCompactContext
  } = contextWindow
  const { review, saveAsSkill } = workflows
  const {
    disabled: isRequestReviewDisabled,
    running: isReviewing,
    request: onRequestReview
  } = review
  const {
    disabled: isSaveAsSkillDisabledFromParent,
    disabledReason: saveAsSkillDisabledReasonFromParent,
    running: isSavingAsSkill,
    request: onSaveAsSkill
  } = saveAsSkill
  const {
    notebookReference,
    openNotebook: onOpenNotebook,
    openJobs: onOpenJobList,
    openJob: onOpenJob
  } = sessionTools
  const { unavailable: subagentUnavailable, stop: onStopSubagents } = subagents
  const specialistId = activeSession
    ? specialist.view.specialist.barrierInFlight
      ? (specialist.view.specialist.historyId ?? activeSession.specialistId)
      : activeSession.specialistId
    : specialist.view.specialist.newConversationId
  const specialistUnavailable = specialist.view.specialist.unavailable
  const specialistHasPendingSwitch = specialist.view.specialist.hasPendingSwitch
  const reconfigureError = specialist.view.specialist.reconfigureError
  const specialistSwitchInFlight = specialist.view.specialist.barrierInFlight
  const onSpecialistChange = specialist.actions.selectSpecialist
  const onReconfigureChooseOther = specialist.actions.chooseOtherSpecialist
  const onReconfigureUseNone = specialist.actions.useMainAgent
  const submitOptimizedDraft: typeof submitDraft = (options) => {
    submitDraft({ ...options, onAccepted: promptOptimization.sent })
  }
  const onSendMessage = (forcedSkillIds: string[]): void => submitOptimizedDraft({ forcedSkillIds })
  const onPlanFirst = (forcedSkillIds: string[]): void =>
    submitOptimizedDraft({ forcedSkillIds, mode: 'plan-first' })
  const onBranchInNewSession = activeSession
    ? (forcedSkillIds: string[]): void => submitOptimizedDraft({ forcedSkillIds, mode: 'branch' })
    : undefined
  const onReconfigureRetry = (): void => {
    if (specialist.actions.retrySpecialistSelection()) return
    submitOptimizedDraft({
      forcedSkillIds: docToSkillIds(getComposerDoc()),
      mode: 'retry-reconfigure'
    })
  }

  const specialistItems = useSpecialistStore((state) => state.items)
  const catalogSkills = useSettingsStore((state) => state.skills)
  const settingsLoaded = useSettingsStore((state) => state.isLoaded)
  const openSettingsToComputeHost = useSettingsStore((state) => state.openSettingsToComputeHost)
  const openSettingsToPanel = useSettingsStore((state) => state.openSettingsToPanel)
  const [messageQueueExpanded, setMessageQueueExpanded] = useState(false)
  const setElicitationEditDraft = useSessionStore((state) => state.setElicitationEditDraft)
  const setElicitationDraftAnswers = useSessionStore((state) => state.setElicitationDraftAnswers)
  const isNewConversation = !activeSession && !optimisticMessage
  useEffect(() => {
    if (!isNewConversation) return
    // The start surface has no transcript scroller to own the native find handshake.
    const stopShow = window.api?.window?.onShowWindowFind?.(() => {
      window.api?.window?.announceWindowFindContentReady?.()
    })
    const stopReady = window.api?.window?.announceWindowFindReady?.()
    return () => {
      stopShow?.()
      stopReady?.()
    }
  }, [isNewConversation])
  const composerFormRef = useRef<HTMLFormElement>(null)
  const startComposerTopRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    const form = composerFormRef.current
    if (!form) return
    if (isNewConversation) {
      const measure = (): void => {
        startComposerTopRef.current = form.getBoundingClientRect().top
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(form)
      window.addEventListener('resize', measure)
      return () => {
        observer.disconnect()
        window.removeEventListener('resize', measure)
      }
    }
    const previousTop = startComposerTopRef.current
    startComposerTopRef.current = null
    if (previousTop === null || window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      return
    const animation = form.animate?.(
      [
        { transform: `translateY(${previousTop - form.getBoundingClientRect().top}px)` },
        { transform: 'translateY(0)' }
      ],
      { duration: 200, easing: 'ease-out' }
    )
    return () => animation?.cancel()
  }, [isNewConversation])
  const [hoveredResearchPrompt, setHoveredResearchPrompt] = useState<string | null>(null)
  const insertResearchPrompt = (prompt: string): void => {
    setHoveredResearchPrompt(null)
    onValidatedDraftDocChange(docFromTemplate(prompt))
    setComposerRestoreFocusRequest((request) => (request ?? 0) + 1)
  }
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const sendButtonRef = useRef<HTMLButtonElement | null>(null)
  const globalSearchShortcut = window.api?.platform === 'darwin' ? '⌘K' : 'Ctrl+K'
  // The workspace retains pending Resume state while this panel remounts for another session.
  const isResuming = Boolean(
    activeSession && submissions.resumePendingSessionIds.has(activeSession.id)
  )
  // Opens the reviewable, consent-gated error report dialog for a failed run.
  const [isReportOpen, setIsReportOpen] = useState(false)
  const [reportSnapshot, setReportSnapshot] = useState<{
    error: string
    subject: SessionReportSubject
  }>()
  const [isContextWindowOpen, setIsContextWindowOpen] = useState(false)
  const [reportDialogEpoch, setReportDialogEpoch] = useState(0)
  const [composerRestoreFocusRequest, setComposerRestoreFocusRequest] = useState<number>()
  const composerEditorHandleRef = useRef<ComposerEditorHandle>(null)
  const [agentControlsOpenRequest, setAgentControlsOpenRequest] = useState(0)
  const [specialistNoticeTarget, setSpecialistNoticeTarget] = useState<{
    sessionId: string
    specialistId?: string
  }>()
  const [specialistNoticeVisible, setSpecialistNoticeVisible] = useState(false)
  const [specialistNoticePointerPaused, setSpecialistNoticePointerPaused] = useState(false)
  const [specialistNoticeFocusPaused, setSpecialistNoticeFocusPaused] = useState(false)
  const [computeControlsOpenRequest, setComputeControlsOpenRequest] = useState(0)

  useEffect(() => {
    if (!specialistNoticeTarget) return
    const reveal = window.setTimeout(() => setSpecialistNoticeVisible(true), 150)
    return () => window.clearTimeout(reveal)
  }, [specialistNoticeTarget])

  // Preview surfaces (PDF "Read with agent" entries) ask the composer to take focus through a
  // window event; route it into the editor's existing restore-focus counter.
  useEffect(() => {
    const focusComposer = (event: Event): void => {
      const key =
        (event as CustomEvent<string | undefined>).detail ??
        usePreviewWorkbenchStore.getState().previewComposerKey
      if (!key || !composerFocusKey || key === composerFocusKey)
        setComposerRestoreFocusRequest((request) => (request ?? 0) + 1)
    }
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusComposer)
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, focusComposer)
  }, [composerFocusKey])

  const openReportDialog = (errorOverride?: string): void => {
    setReportSnapshot({
      error: errorOverride ?? resolvedRunError,
      subject: {
        agentFrameworkId: activeSession?.agentFrameworkId,
        agentBackendId: activeSession?.agentBackendId,
        model: activeSession?.agentModel
      }
    })
    setReportDialogEpoch((epoch) => epoch + 1)
    setIsReportOpen(true)
  }

  const activeStopSubmission = activeSession
    ? submissions.stopBySessionId.get(activeSession.id)
    : undefined
  const isStopping = activeStopSubmission?.pending === true
  // Unconditional hook: one shared data source for the background-task strip chip and
  // the expandable ledger. Compute Jobs stay observable before the Notebook exists.
  const backgroundTasks = useSessionBackgroundTasks(
    activeSession?.id,
    activeSession?.projectId,
    notebookReference
  )
  const backgroundTasksVisible =
    activeSession !== undefined &&
    (backgroundTasks.summary.activeCount > 0 || backgroundTasks.summary.totalTasks > 0)
  const [backgroundTasksExpanded, setBackgroundTasksExpanded] = useState(false)
  const isImported = !!activeSession && isImportedSession(activeSession)
  const historyLoading = activeSession?.contentLoaded === false && !activeSession.historyPage
  // Commit navigation before mounting a ready (including cached) imported transcript.
  const readyImportId = isImported && !historyLoading ? activeSession.id : null
  const deferredImportId = useDeferredValue(readyImportId, null)
  const importPending = isImported && (historyLoading || readyImportId !== deferredImportId)
  const pendingInteractionFactsBySession = useSessionPendingInteractions()
  const pendingInteractionFacts =
    activeSession && !isImported
      ? pendingInteractionFactsBySession.get(activeSession.id)
      : undefined
  const activeBranchPlan = selectActiveBranchPlan(activeSession)
  const subagentSummary = projectSessionSubagents(activeSession, pendingPermissions)
  const hasSubagents = subagentSummary.children.length > 0
  const hasRunningSubagents = subagentSummary.runningCount > 0
  const graph = activeSession?.conversationGraph
  const rootBranchId = graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
  const run = activeSession?.activeRun
  const childTargets = subagentSummary.children.flatMap((child) =>
    child.status === 'running' || child.status === 'awaiting_user'
      ? [child.attemptId ?? child.frameId]
      : []
  )
  // Main cancels only attempts admitted by this prompt. Detached work from older turns
  // can outlive a confirmed root cancellation on the very same branch.
  const runTargets = (activeSession?.runtimeContext?.delegatedWork?.records ?? []).flatMap(
    (record) => {
      const attempt = record.attempts.at(-1)
      return run &&
        attempt?.status === 'running' &&
        attempt.initiatingTurnMessageId === run.promptMessageId
        ? [attempt.id]
        : []
    }
  )
  const promptId =
    run?.promptMessageId ?? activeSession?.messages.findLast(({ role }) => role === 'user')?.id
  const preparingMessage = view.sendPreparing ? optimisticMessage : undefined
  if (run) runTargets.push(JSON.stringify(['run', run.promptMessageId, run.startedAt]))
  else if (preparingMessage) runTargets.push(preparingMessage.id)
  else if (
    conversation.runtimeInteractionInFlight ||
    activeSession?.status === 'running' ||
    activeSession?.status.startsWith('waiting-')
  )
    runTargets.push(JSON.stringify(['pending', promptId]))
  if (activeSession?.fixLoopActive) runTargets.push(JSON.stringify(['review', promptId]))
  if (activeSession?.compacting) runTargets.push(JSON.stringify(['compaction', promptId]))
  const remainingTargets = new Set([...runTargets, ...childTargets])
  const stopScope = activeStopSubmission?.scope
  const stopError =
    stopScope &&
    stopScope.branchId === rootBranchId &&
    stopScope.targets.some((id) => remainingTargets.has(id))
      ? activeStopSubmission?.error
      : undefined
  const handleStop = (): void =>
    submissions.submitStop(activeSession?.id, onCancelRun, {
      branchId: rootBranchId,
      targets: runTargets
    })
  const handleStopSubagents = (): void =>
    submissions.submitStop(activeSession?.id, onStopSubagents, {
      branchId: rootBranchId,
      subagentsOnly: true,
      targets: childTargets
    })
  const isSaveAsSkillDisabled = isSaveAsSkillDisabledFromParent || hasRunningSubagents
  const saveAsSkillDisabledReason = hasRunningSubagents
    ? t('Wait for all subagents to finish.')
    : saveAsSkillDisabledReasonFromParent
  const dictationEditor = useRef<DictationInsertion>(null)
  const [dictating, setDictating] = useState(false)
  const activePendingPlan = activeBranchPlan?.approval === 'pending' ? activeBranchPlan : undefined
  // Keep the mounted editor stable across receipts and run completion. Only a
  // different Plan or an explicit review request owns a fresh draft/collapse state.
  const activePendingPlanKey = activePendingPlan
    ? JSON.stringify([
        activeSession?.id,
        activePendingPlan.artifactVersionId,
        activePendingPlan.reviewRequestId
      ])
    : undefined
  // A completed Agent attempt may leave a previously answered Plan pending. Allow
  // that review again without remounting an editor the user is still working in.
  const activePlanReviewKey = activePendingPlanKey
    ? JSON.stringify([
        activePendingPlanKey,
        activeSession?.runtimeTranscriptLastRun?.promptMessageId,
        activeSession?.runtimeTranscriptLastRun?.startedAt
      ])
    : undefined
  const currentPlanReviewRef = useRef({
    planKey: activePendingPlanKey,
    reviewKey: activePlanReviewKey
  })
  useLayoutEffect(() => {
    currentPlanReviewRef.current = {
      planKey: activePendingPlanKey,
      reviewKey: activePlanReviewKey
    }
  }, [activePendingPlanKey, activePlanReviewKey])
  const [resolvedPlanKey, setResolvedPlanKey] = useState<string>()
  const resolvePendingPlan = (): void => {
    const current = currentPlanReviewRef.current
    // Async submission may span run completion. Resolve the current review of
    // this editor, but never dismiss a replacement Plan or explicit new request.
    if (current.planKey === activePendingPlanKey) setResolvedPlanKey(current.reviewKey)
  }
  const pendingPlan =
    activePlanReviewKey &&
    resolvedPlanKey !== activePlanReviewKey &&
    activeSession?.status === 'waiting-plan-approval'
      ? activePendingPlan
      : undefined
  const resolveRunError = useCallback(
    (error: string | undefined): string =>
      error?.trim() || t('The run failed with no error message.'),
    [t]
  )
  const latestTurnAnchor = activeSession ? latestOutcomePrompt(activeSession) : undefined
  const currentTurnOutcome = resolveCurrentTurnOutcomeItem(activeSession)
  const preparationNoticeBaseline = activeSession && resolvePreparationNoticeBaseline(activeSession)
  const latestTurnIsUnadmittedPreparation = Boolean(
    latestTurnAnchor &&
    !latestTurnAnchor.turnOutcome &&
    activeSession?.promptPreparation?.promptMessageId === latestTurnAnchor.id
  )
  const hasCurrentTurnAnchor = Boolean(
    currentTurnOutcome || (latestTurnAnchor && !latestTurnIsUnadmittedPreparation)
  )
  const legacyDisplayState =
    latestTurnIsUnadmittedPreparation &&
    preparationNoticeBaseline &&
    !preparationNoticeBaseline.promptMessageId
      ? preparationNoticeBaseline.state
      : activeSession
  const sessionRecovery = resolveSessionRecoveryPresentation(
    activeSession,
    persistenceIssue?.terminalScopes
  )
  const showSessionRecovery = Boolean(sessionRecovery || isResuming)
  const resolvedRunError = resolveRunError(legacyDisplayState?.error)
  // Anchorless legacy diagnostics remain readable. A hidden or historical turn is still an anchor,
  // so neither its failure nor the live terminal-write exception returns to the composer. A newly
  // saved preparation is not an anchor yet and cannot displace anchorless attachment recovery.
  const showLegacyRunError =
    !isImported && legacyDisplayState?.status === 'error' && !hasCurrentTurnAnchor
  const contextResetNotice = useWorkspaceOperationErrors((state) =>
    activeSession ? state.contextResets?.[activeSession.id] : false
  )
  useNoticeCountdown(
    contextResetNotice ? 6000 : undefined,
    false,
    () => {
      if (!activeSession) return
      useWorkspaceOperationErrors.setState(({ contextResets }) => {
        const next = { ...contextResets }
        delete next[activeSession.id]
        return { contextResets: next }
      })
    },
    contextResetNotice ? activeSession?.id : undefined
  )
  const persistenceSizeLimit = !persistenceIssue || persistenceIssue.kind === 'size-limit'
  const persistenceChecking = persistenceIssue?.state === 'checking'
  const operationDiagnostic = useWorkspaceOperationErrors((state) =>
    activeSession ? state.diagnostics[activeSession.id] : undefined
  )
  const operationFailure = useWorkspaceOperationErrors((state) =>
    activeSession && state.errors[activeSession.id] === actionError
      ? state.failures?.[activeSession.id]
      : undefined
  )
  const terminalStopFailure =
    currentTurnOutcome?.outcome.kind === 'failed' &&
    currentTurnOutcome.outcome.failure?.reason === 'environment/notebook-stop'
      ? currentTurnOutcome.outcome.failure
      : undefined
  const operationStopFailure =
    operationFailure?.reason === 'environment/notebook-stop' ? operationFailure : undefined
  const notebookStopFailure = terminalStopFailure ?? operationStopFailure
  const notebookStopKey =
    notebookStopFailure && activeSession
      ? JSON.stringify([
          activeSession.id,
          currentTurnOutcome?.promptMessageId,
          notebookStopFailure.diagnostics.requestId,
          notebookStopFailure.diagnostics.notebookCleanupId,
          notebookStopFailure.diagnostics.code
        ])
      : undefined
  const [recoveredNotebookStop, setRecoveredNotebookStop] = useState<string>()
  const notebookStopVisible = Boolean(notebookStopKey && notebookStopKey !== recoveredNotebookStop)
  const notebookStopBlocked =
    notebookStopVisible &&
    Boolean(
      notebookStopFailure?.diagnostics.requestId ||
      notebookStopFailure?.diagnostics.notebookCleanupId
    ) &&
    !isRemoteWebSurface()
  const unconfirmedSendStorage = useWorkspaceOperationErrors((state) =>
    activeSession ? state.unconfirmedSendStorage[activeSession.id] === true : false
  )
  // An acknowledged first send belongs to the durable conversation, not its draft placeholder.
  const confirmedDestination = activeSession?.isPending
    ? operationFailure?.acceptedSessionId
    : undefined
  const openedDestination = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!confirmedDestination || !openSourceSession) {
      openedDestination.current = undefined
      return
    }
    if (openedDestination.current === confirmedDestination) return
    openedDestination.current = confirmedDestination
    openSourceSession(confirmedDestination)
  }, [confirmedDestination, openSourceSession])
  const sendCheck = operationFailure?.sendCheck
  const displaySessionId = activeSession?.id
  const runtimePhase = useDesktopRuntimeRecoveryStore((state) => state.phase)
  const runtimeEpoch = useDesktopRuntimeRecoveryStore((state) => state.epoch)
  const [finishedCheck, setFinishedCheck] = useState<{
    check: typeof sendCheck
    epoch: number
  }>()
  useEffect(() => {
    if (!sendCheck || !displaySessionId || runtimePhase !== 'connected') return
    let current = true
    void checkWorkspaceSendStatus(displaySessionId, sendCheck)
      .catch(() => {
        // A failed read leaves the send unconfirmed and the read-only action available.
      })
      .finally(() => {
        if (current) setFinishedCheck({ check: sendCheck, epoch: runtimeEpoch })
      })
    return () => {
      current = false
    }
  }, [displaySessionId, sendCheck, runtimePhase, runtimeEpoch])
  const checkingSend =
    sendCheck &&
    (runtimePhase === 'reconnecting' ||
      runtimePhase === 'reconciling' ||
      runtimePhase === 'disconnected' ||
      (runtimePhase === 'connected' &&
        (finishedCheck?.check !== sendCheck || finishedCheck.epoch !== runtimeEpoch)))
  const optimizationProjectId = useNavigationStore((state) => state.activeProjectId)
  const dictationSessionId = activeSession?.id
  const dictationDraftKey = composerFocusKey ?? dictationSessionId ?? `new:${optimizationProjectId}`
  const dictationTab = dictationDraftKey.startsWith('new:')
    ? draftTab(dictationDraftKey.slice('new:'.length))
    : sessionTab(dictationDraftKey)
  const dictationPane = tabPresentation && tabPane(tabPresentation.layout, dictationTab)
  const dictationBranch = activeSession?.conversationGraph?.frames.find(
    (frame) => frame.id === activeSession.conversationGraph?.rootFrameId
  )?.activeBranchId
  const dictationScope = JSON.stringify([
    optimizationProjectId,
    dictationDraftKey,
    dictationSessionId,
    dictationBranch,
    composer.view.queuedEdit?.revisionMessageId,
    composer.view.queuedEdit?.messageBranchId
  ])
  const findDictationSession = (): ChatSession | undefined =>
    useSessionStore
      .getState()
      .sessions.find(
        (session) =>
          session.id === dictationSessionId && session.projectId === optimizationProjectId
      )
  const dictationTarget: DictationTarget | undefined = optimizationProjectId
    ? {
        scope: dictationScope,
        projectId: optimizationProjectId,
        draftKey: dictationDraftKey,
        hasLeft: () =>
          useNavigationStore.getState().activeProjectId !== optimizationProjectId ||
          (dictationPane
            ? useWorkspaceTabs.getState().projects[optimizationProjectId]?.[dictationPane]
                .active !== dictationTab
            : useSessionStore.getState().selectedSessionId !== dictationSessionId),
        exists: () => !isComposerDraftDeleted(optimizationProjectId, dictationDraftKey),
        matchesParked: (draft) => {
          const session = findDictationSession()
          if (dictationSessionId && !session) return false
          const graph = session?.conversationGraph
          return (
            graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId ===
              dictationBranch && draft.queuedEdit === composer.view.queuedEdit
          )
        },
        changeDoc: onValidatedDraftDocChange
      }
    : undefined
  const promptOptimizationModel = useSettingsStore((state) => state.promptOptimizationModel)
  const teamStateExpired = useSettingsStore((state) => state.team?.state === 'expired')
  const providers = useSettingsStore((state) => state.providers)
  const teamSignInExpired =
    teamStateExpired &&
    Boolean(
      modelConfiguration?.providerId &&
      providers.find((provider) => provider.id === modelConfiguration.providerId)?.type ===
        TEAM_PROVIDER_TYPE
    )
  const optimizationModelConfiguration =
    promptOptimizationModel.mode === 'fixed'
      ? {
          providerId: promptOptimizationModel.providerId,
          model: promptOptimizationModel.model,
          reasoningEffort: promptOptimizationModel.reasoningEffort
        }
      : modelConfiguration
  const promptOptimization = usePromptOptimization({
    projectId: activeSession?.projectId ?? optimizationProjectId ?? undefined,
    // WorkspacePage keys this panel by composer identity, preserving its own Session binding.
    sessionKey: 'composer',
    modelConfiguration:
      promptOptimizationModel.mode === 'fixed'
        ? optimizationModelConfiguration
        : modelUnavailable
          ? undefined
          : optimizationModelConfiguration,
    attachmentIds: attachments.map(({ id }) => id),
    transferIds: attachmentTransfers.map(({ transferId }) => transferId),
    doc: snapshotDoc,
    getDoc: getComposerDoc,
    subscribeDoc: subscribeComposerDoc,
    onChange: (doc) => onValidatedDraftDocChange(doc, undefined, false)
  })

  const annotationDropError = annotationDrop.error
    ? t('Could not move this annotation. It may have changed or the target is full.')
    : undefined
  const fileDropError = fileMentionDrop.error ? t('Could not resolve file version.') : undefined
  const composerNotices = useComposerNotices({
    sessionId: activeSession?.id,
    authenticationResolved: !teamSignInExpired && view.authenticationRecovery?.required === false,
    compacting: activeSession?.compacting,
    turn: isImported || terminalStopFailure ? undefined : currentTurnOutcome,
    recovery: showSessionRecovery ? (sessionRecovery ?? {}) : undefined,
    legacy:
      showLegacyRunError && !showSessionRecovery
        ? { ...legacyDisplayState, error: resolvedRunError, updatedAt: activeSession?.updatedAt }
        : undefined,
    operations: [
      {
        id: 'prompt-optimization',
        message: promptOptimization.tooLong
          ? t('Shorten your question to optimize it (maximum 16,000 characters).')
          : promptOptimization.notice === 'failed'
            ? t('Could not optimize your question. Your draft was kept. Please try again.')
            : promptOptimization.notice === 'changed'
              ? t('Your input changed while optimizing. Please try again.')
              : undefined,
        failure: {
          category:
            promptOptimization.tooLong || promptOptimization.notice !== 'failed'
              ? 'input'
              : 'service',
          reason: promptOptimization.tooLong
            ? 'input/prompt-optimization-too-long'
            : promptOptimization.notice === 'failed'
              ? 'service/prompt-optimization'
              : 'input/prompt-optimization-changed',
          diagnostics:
            !promptOptimization.tooLong && promptOptimization.notice === 'failed'
              ? (promptOptimization.diagnostics ?? {})
              : {}
        }
      },
      {
        id: 'action',
        code: actionErrorCode,
        message:
          checkingSend ||
          operationStopFailure ||
          operationFailure?.acceptedSessionId ||
          (attachmentNotice && actionError === composerError)
            ? undefined
            : actionError,
        failure: operationFailure ?? (actionError === composerError ? composerFailure : undefined),
        detail:
          operationDiagnostic?.message === actionError ? operationDiagnostic.detail : undefined,
        occurredAt: operationDiagnostic?.occurredAt
      },
      {
        id: attachmentNotice ? 'attachment' : 'composer',
        summary: attachmentNotice,
        message:
          (attachmentNotice || composerError !== actionError) &&
          composerError !== DISCUSSION_DRAFT_CONFLICT
            ? composerError
            : undefined,
        failure: attachmentNotice ? { category: 'internal', diagnostics: {} } : composerFailure,
        detail: composerErrorDetail
      },
      {
        id: 'annotation-drop',
        message: annotationDropError,
        summary: annotationDropError ? { title: annotationDropError } : undefined,
        failure: { category: 'input', diagnostics: {} }
      },
      {
        id: 'file-drop',
        message: fileDropError,
        summary: fileDropError ? { title: fileDropError } : undefined,
        failure: { category: 'input', diagnostics: {} }
      },
      {
        id: 'stop',
        message: stopError,
        summary: stopError
          ? {
              title: stopScope?.subagentsOnly
                ? t('Could not confirm that all subagents stopped.')
                : t('Could not confirm that the run stopped.')
            }
          : undefined,
        failure: { category: 'internal', diagnostics: {} }
      },
      {
        id: 'authentication',
        message: view.authenticationRecovery?.required ? 'Authentication required' : undefined,
        blocksSend: true
      },
      {
        id: 'team-auth-expired',
        message: teamSignInExpired ? t('team sign-in expired. Sign in again.') : undefined,
        blocksSend: true,
        ...(teamSignInExpired
          ? {
              summary: {
                title: t('Model provider error'),
                description: t('team sign-in expired. Sign in again.')
              },
              failure: {
                category: 'configuration' as const,
                reason: 'configuration/auth-failed' as const,
                diagnostics: {},
                responseMessage: t('team sign-in expired. Sign in again.')
              }
            }
          : {})
      },
      {
        id: 'reconfigure',
        code: 'specialist-reconfigure-failed',
        message:
          !specialistSwitchInFlight && reconfigureError
            ? reconfigureError.message ||
              reconfigureError.reason ||
              'The agent session could not be reconfigured.'
            : undefined
      }
    ]
  })
  const authenticationRequired =
    teamSignInExpired ||
    (view.authenticationRecovery?.required ?? composerNotices.authenticationRequired)
  const effectiveCanSend =
    !dictating &&
    canSendMessage &&
    !authenticationRequired &&
    !specialistSwitchInFlight &&
    !pendingInteractionFacts?.rootPermissionPending &&
    !notebookStopBlocked &&
    !isStopping &&
    !isResuming
  const activeSpecialist = specialistId
    ? specialistItems.find((item) => item.kind === 'custom' && item.id === specialistId)
    : undefined
  const selectedSpecialist = specialistId
    ? specialistItems.find((item) => item.kind !== 'reviewer' && item.id === specialistId)
    : undefined
  const specialistComposerColor =
    selectedSpecialist && selectedSpecialist.kind !== 'reviewer' && !specialistUnavailable
      ? getAvatarColor(selectedSpecialist.colorKey)
      : undefined
  const effectiveSpecialistSkills = resolveEffectiveSpecialistSkills(
    activeSpecialist?.kind === 'custom' ? activeSpecialist : undefined,
    catalogSkills
      .filter((skill) => skill.available !== false)
      .map((skill) => ({
        id: skill.id,
        frameworkName: skill.source === 'featured' ? skill.id : skill.name,
        displayName: skill.name
      }))
  )
  const allowedSkillIds =
    effectiveSpecialistSkills.kind === 'specialist'
      ? effectiveSpecialistSkills.skillIds
      : specialistId
        ? []
        : undefined

  const sessionActivities = isImported ? [] : (activeSession?.activities ?? [])
  const sessionPendingElicitations =
    activeSession && !isImported
      ? pendingElicitations.filter((request) => request.sessionId === activeSession.id)
      : []
  const pendingCredentialRequest = isImported ? undefined : permissions.credentialRequests[0]
  // Runtime requests and activity events can reach the renderer in either order. Whichever arrives
  // first must reserve the single bottom interaction lane so the ordinary composer never competes
  // with a question that is waiting for an answer. A projection without a live request is
  // actionable only when its durable context can reconstruct that request.
  const livePendingElicitationRequest = sessionPendingElicitations.find((request) => {
    if (
      !activeSession ||
      !isCurrentQuestionBranch(activeSession, request.toolCallId, request.durable)
    )
      return false
    const state = sessionActivities.find((activity) => activity.id === request.toolCallId)
      ?.elicitation?.state
    return state === undefined || state === 'pending'
  })
  const pendingElicitationRequest: PendingElicitationRequest | undefined =
    livePendingElicitationRequest ?? pendingWorkspaceElicitations(activeSession)[0]
  const pendingElicitationActivity = pendingElicitationRequest
    ? sessionActivities.find((activity) => activity.id === pendingElicitationRequest.toolCallId)
    : undefined
  const continuationFailure = useWorkspaceElicitationFailures((state) =>
    activeSession ? state.failures[activeSession.id] : undefined
  )
  const failedContinuation =
    pendingElicitationActivity?.elicitation?.continuationPending &&
    continuationFailure?.requestId === pendingElicitationRequest?.requestId
      ? continuationFailure
      : undefined
  const pendingElicitation: ElicitationProjection | undefined =
    pendingElicitationActivity?.elicitation &&
    (pendingElicitationActivity.elicitation.state === 'pending' ||
      pendingElicitationActivity.elicitation.continuationPending ||
      pendingElicitationActivity.elicitation.continuationRecovery)
      ? {
          ...pendingElicitationActivity.elicitation,
          ...(failedContinuation
            ? {
                continuationRecovery: {
                  ...pendingElicitationActivity.elicitation.continuationRecovery,
                  error: failedContinuation.error
                }
              }
            : {})
        }
      : !pendingElicitationActivity && pendingElicitationRequest
        ? {
            message: pendingElicitationRequest.message,
            fields: pendingElicitationRequest.fields,
            state: 'pending'
          }
        : undefined
  const rootPermissionRequests = isImported
    ? []
    : pendingPermissions.filter((request) => !request.delegated)
  const rootPermissionPending =
    rootPermissionRequests.length > 0 ? true : pendingPermissions.length > 0 ? false : undefined
  const presentedRootPermissionPending =
    pendingInteractionFacts?.rootPermissionPending || rootPermissionPending
  const actionability = activeSession
    ? projectSessionActionability(activeSession, {
        rootPermissionPending: presentedRootPermissionPending,
        credentialPending: pendingCredentialRequest ? true : undefined,
        presentedWaitReason: pendingInteractionFacts?.rootPermissionPending
          ? 'waiting-permission'
          : pendingCredentialRequest
            ? 'waiting-for-user'
            : undefined,
        elicitationPending: pendingElicitation
          ? true
          : sessionPendingElicitations.length &&
              sessionPendingElicitations.every(
                (request) =>
                  !isCurrentQuestionBranch(activeSession, request.toolCallId, request.durable)
              )
            ? false
            : undefined,
        planPending:
          pendingPlan !== undefined
            ? true
            : activePlanReviewKey && resolvedPlanKey === activePlanReviewKey
              ? false
              : undefined
      })
    : undefined
  // Independent approvals keep their decision controls in the application dialog. Keep the
  // draft visible behind that dialog rather than mounting an empty ACP permission panel.
  const permissionInApplicationDialog =
    pendingInteractionFacts?.rootPermissionPending &&
    rootPermissionRequests.length === 0 &&
    activeSession?.runtimeContext?.permission?.state !== 'pending'
  const visibleBlockingInteraction =
    rootPermissionRequests.length > 0
      ? 'permission'
      : pendingCredentialRequest
        ? 'credential'
        : pendingElicitation
          ? 'elicitation'
          : pendingPlan
            ? 'plan'
            : undefined
  const blockingInteraction = permissionInApplicationDialog
    ? visibleBlockingInteraction
    : (actionability?.blockingInteraction ?? visibleBlockingInteraction)
  const hasPendingPermission = visibleBlockingInteraction === 'permission'
  const hasPendingCredential = visibleBlockingInteraction === 'credential'
  const delegatedQuestion = projectDelegatedQuestionQueue(activeSession)[0]
  const packageOperation = usePackageOperationStore((state) => state.operation)
  const packageLocked = sessionExportLocked(packageOperation, activeSession)
  const { active: imageComposerActive, attachHost: attachImageComposerHost } = useImageComposerHost(
    imageEditorScope(activeSession),
    !blockingInteraction && !packageLocked && !authenticationRequired && !isImported
  )
  const ordinaryComposerBlocked = Boolean(
    blockingInteraction || packageLocked || imageComposerActive
  )
  // Session wait state and request data arrive separately. Keep the draft in view and inert
  // until an actual card can take its place.
  const ordinaryComposerCovered = Boolean(
    visibleBlockingInteraction || packageLocked || imageComposerActive
  )
  const pendingChoiceQuestions = resolveAgentUserChoiceQuestions(
    pendingElicitationRequest?.fields ?? pendingElicitation?.fields ?? []
  )
  const elicitationPresentationKey = pendingElicitationRequest
    ? `${activeSession?.id}:${pendingElicitationRequest.requestId}`
    : undefined
  const [elicitationPresentation, setElicitationPresentation] = useState<{
    key: string | undefined
    collapsed: boolean
    focusRequestId: number
  }>({ key: undefined, collapsed: false, focusRequestId: 0 })
  const elicitationCollapsed =
    elicitationPresentation.key === elicitationPresentationKey && elicitationPresentation.collapsed
  const canRevealElicitation = Boolean(
    pendingChoiceQuestions &&
    visibleBlockingInteraction === 'elicitation' &&
    !pendingElicitation?.continuationRecovery &&
    !authenticationRequired &&
    !packageLocked
  )

  useEffect(() => {
    let tooltipEscape: KeyboardEvent | undefined
    const rememberTooltipEscape = (event: KeyboardEvent): void => {
      const target = event.target
      // Radix consumes Escape while dismissing a tooltip. Remember that non-interactive layer
      // before dismissal removes it, so the same key can also leave keyboard navigation.
      tooltipEscape =
        event.key === 'Escape' &&
        target instanceof HTMLElement &&
        target
          .getAttribute('aria-describedby')
          ?.split(/\s+/)
          .some((id) => document.getElementById(id)?.getAttribute('role') === 'tooltip')
          ? event
          : undefined
    }
    const returnToComposer = (event: KeyboardEvent): void => {
      const target = event.target
      if (
        event.key !== 'Escape' ||
        (event.defaultPrevented && tooltipEscape !== event) ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !canEditDraft ||
        ordinaryComposerBlocked ||
        !(target instanceof HTMLElement) ||
        !target.matches(':focus-visible') ||
        target.closest(
          'input, textarea, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
        ) ||
        document.querySelector(
          '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'
        )
      ) {
        return
      }
      event.preventDefault()
      setComposerRestoreFocusRequest((request) => (request ?? 0) + 1)
    }
    // Bubble after control, menu and mention handlers have had a chance to consume Escape.
    window.addEventListener('keydown', rememberTooltipEscape, true)
    window.addEventListener('keydown', returnToComposer)
    return () => {
      window.removeEventListener('keydown', rememberTooltipEscape, true)
      window.removeEventListener('keydown', returnToComposer)
    }
  }, [canEditDraft, ordinaryComposerBlocked])
  const rootTurnBusy = Boolean(
    preparingMessage ||
    conversation.runtimeInteractionInFlight ||
    blockingInteraction ||
    actionability?.activity === 'running' ||
    activeSession?.compacting ||
    activeSession?.fixLoopActive
  )
  const recoveryDisabled =
    !canResumeSession || authenticationRequired || isResuming || isStopping || rootTurnBusy

  // Re-attaches the interrupted session; on success the banner unmounts, so guard the state update.
  const handleResume = async (): Promise<void> => {
    const sessionId = activeSession?.id
    if (!sessionId || recoveryDisabled) return

    await submissions.submitResume(sessionId, onResumeSession)
  }
  // The scroller memo compares this object by identity, so keep it stable across draft edits:
  // callbacks read the latest render's handlers through a ref instead of being recreated.
  const transcriptHandlers = {
    insertResearchPrompt,
    retryArtifact: (promptMessageId: string): void => {
      if (activeSession) workflows.artifactFinalization.request(activeSession.id, promptMessageId)
    },
    reportError: openReportDialog
  }
  const transcriptHandlersRef = useRef(transcriptHandlers)
  useLayoutEffect(() => {
    transcriptHandlersRef.current = transcriptHandlers
  })
  const startResearchFromTranscript = useCallback(
    (prompt: string) => transcriptHandlersRef.current.insertResearchPrompt(prompt),
    []
  )
  const artifactRetryingPromptMessageId = workflows.artifactFinalization.retryingPromptMessageId
  const artifactRetryDisabled = isImported || workflows.artifactFinalization.running
  const turnOutcomeActions = useMemo<TurnOutcomeActions>(
    () => ({
      artifactRetryingPromptMessageId,
      artifactRetryDisabled,
      onRetryArtifact: (promptMessageId) =>
        transcriptHandlersRef.current.retryArtifact(promptMessageId),
      resolveError: resolveRunError,
      onReportError: (error) => transcriptHandlersRef.current.reportError(error)
    }),
    [artifactRetryDisabled, artifactRetryingPromptMessageId, resolveRunError]
  )

  const codexRecoveryBlocked =
    !canResumeSession || isResuming || isStopping || rootTurnBusy || isImported
  const handleCodexRecovery = async (
    action: 'restore-transport' | 'continue-with-current-setup'
  ): Promise<void> => {
    if (codexRecoveryBlocked || !activeSession) return
    await submissions.submitResume(activeSession.id, () => onRecoverCodexSession(action))
  }

  const deliveryOwnsStorageNotice =
    persistenceBlocked &&
    Boolean(sendCheck) &&
    persistenceIssue?.sessionId === sendCheck?.sessionId &&
    (persistenceIssue?.kind === 'storage' || persistenceIssue?.kind === 'connection') &&
    (checkingSend ||
      (composerNotices.notices[0]?.operation === 'action' &&
        Boolean(sessionTools.retryPersistence)))
  const noticeHandlers: NoticeActionHandlers = {
    'restore-codex-transport': {
      available: () => !isRemoteWebSurface(),
      run: () => handleCodexRecovery('restore-transport'),
      disabled: () => codexRecoveryBlocked
    },
    'continue-with-current-setup': {
      run: () => handleCodexRecovery('continue-with-current-setup'),
      disabled: () => codexRecoveryBlocked
    },
    'review-storage': {
      available: (notice) =>
        notice.operation === 'action' &&
        !checkingSend &&
        Boolean(
          deliveryOwnsStorageNotice ||
          (activeSession?.isPending && sendCheck && sessionTools.retryPersistence)
        ),
      run: () => sendCheck && sessionTools.retryPersistence?.(`session:${sendCheck.sessionId}`)
    },
    'check-send': {
      available: (notice) => notice.operation === 'action' && Boolean(sendCheck),
      disabled: () => Boolean(checkingSend) || runtimePhase !== 'connected',
      run: () =>
        displaySessionId && sendCheck
          ? checkWorkspaceSendStatus(displaySessionId, sendCheck)
          : undefined
    },
    'send-again': {
      available: (notice) =>
        notice.operation === 'action' &&
        (notice.failure.reason === 'internal/payload-prompt-not-sent' ||
          notice.failure.reason === 'session/send-storage-timeout'),
      disabled: (notice) =>
        notice.failure.reason === 'session/send-storage-timeout'
          ? unconfirmedSendStorage || !effectiveCanSend || rootTurnBusy
          : !canEditDraft ||
            !effectiveCanSend ||
            authenticationRequired ||
            ordinaryComposerBlocked ||
            persistenceBlocked ||
            submitMode === 'queue',
      run: () => handleSubmit()
    },
    resume: {
      run: () => handleResume(),
      busy: isResuming,
      disabled: () => recoveryDisabled
    },
    retry: {
      available: (notice) =>
        notice.operation === 'reconfigure' ||
        notice.recovery === 'retry-artifact-publication' ||
        Boolean(notice.promptMessageId && conversation.actions.retry && !isImported) ||
        (notice.operation === 'action' && operationDiagnostic?.operation === 'resume'),
      run: async (notice) => {
        if (notice.operation === 'reconfigure') return onReconfigureRetry()
        if (notice.recovery === 'retry-artifact-publication' && notice.promptMessageId)
          return transcriptHandlers.retryArtifact(notice.promptMessageId)
        if (notice.promptMessageId) {
          if (!conversation.actions.retry)
            throw new Error(t('The action could not be completed. See details and try again.'))
          await conversation.actions.retry(notice.promptMessageId)
          return
        }
        return handleResume()
      },
      disabled: (notice) =>
        notice.operation === 'reconfigure'
          ? specialistSwitchInFlight
          : notice.recovery === 'retry-artifact-publication'
            ? artifactRetryDisabled
            : recoveryDisabled
    },
    'open-provider-settings': {
      run: (notice) => {
        if (teamSignInExpired) {
          openSettingsToPanel('team')
          return
        }
        if (notice.failure.reason === 'configuration/auth-failed' && view.authenticationRecovery)
          view.authenticationRecovery.openSettings()
        else {
          const failedProvider = useSettingsStore
            .getState()
            .providers.find((provider) => provider.id === modelConfiguration?.providerId)
          openSettingsToPanel(
            failedProvider?.type === TEAM_PROVIDER_TYPE
              ? 'team'
              : notice.failure.reason === 'configuration/claude-cli' ||
                  notice.failure.reason === 'configuration/codex-cli' ||
                  notice.failure.reason === 'configuration/codex-adapter'
                ? 'agent'
                : 'model'
          )
        }
      }
    },
    'open-environment': {
      run: () => openSettingsToPanel('runtimes')
    },
    compact: { run: () => onCompactContext(), disabled: () => !canCompactContext },
    'remove-attachments': {
      run: () => {
        attachments.forEach(onRemoveAttachment)
      },
      disabled: () => !canEditDraft || attachments.length === 0
    },
    ...(sessionTools.newConversation
      ? { 'new-session': { run: () => sessionTools.newConversation?.() } }
      : {}),
    ...(activeSession && sessionTools.exportDiagnostics
      ? { 'export-diagnostics': { run: () => sessionTools.exportDiagnostics?.(activeSession) } }
      : {}),
    'open-agent-settings': { run: () => openSettingsToPanel('agent') },
    'choose-specialist': { run: () => onReconfigureChooseOther() },
    'use-main-agent': { run: () => onReconfigureUseNone() },
    report: {
      run: (notice) => {
        const copy = noticePresentation(notice.failure)
        openReportDialog(
          formatNoticeDiagnostics(notice, t(copy.titleKey), t(copy.descriptionKey)).fullText
        )
      }
    }
  }

  // Submits the current doc, passing the ids of any skills picked as inline chips.
  const handleWslSetupCommand = async (): Promise<void> => {
    if (!canEditDraft) return
    try {
      const status = await window.api.settings.getWsl2BashPreviewStatus()
      if (!status.available) {
        onSetComposerError(
          t('WSL2 setup is unavailable on this system ({{reason}}).', {
            reason: status.reason
          })
        )
        return
      }
      if (!(await workflows.wslSetup.start())) {
        onSetComposerError(t('Open-Science could not open the WSL2 setup conversation.'))
      }
    } catch {
      onSetComposerError(t('Open-Science could not open the WSL2 setup conversation.'))
    }
  }

  const canExplainUnavailableSpecialist = Boolean(
    activeSession &&
    specialistUnavailable &&
    canEditDraft &&
    !ordinaryComposerBlocked &&
    effectiveCanSend
  )
  const specialistNoticeCurrent = Boolean(
    canExplainUnavailableSpecialist &&
    specialistNoticeTarget?.sessionId === activeSession?.id &&
    specialistNoticeTarget?.specialistId === specialistId
  )
  const specialistUnavailableOpen = specialistNoticeCurrent && specialistNoticeVisible
  // Forget the attempted send when its session, binding, or blocking condition changes.
  if (specialistNoticeTarget && !specialistNoticeCurrent) setSpecialistNoticeTarget(undefined)
  if (!specialistUnavailableOpen && specialistNoticePointerPaused)
    setSpecialistNoticePointerPaused(false)
  if (!specialistUnavailableOpen && specialistNoticeFocusPaused)
    setSpecialistNoticeFocusPaused(false)
  useNoticeCountdown(
    specialistNoticeTarget ? 6000 : undefined,
    !specialistUnavailableOpen || specialistNoticePointerPaused || specialistNoticeFocusPaused,
    () => setSpecialistNoticeTarget(undefined),
    specialistNoticeTarget
  )

  const handleSubmit = (): void => {
    if (ordinaryComposerBlocked) return
    if (canExplainUnavailableSpecialist && activeSession) {
      setSpecialistNoticeVisible(!specialistNoticeTarget)
      setSpecialistNoticeTarget({ sessionId: activeSession.id, specialistId })
      return
    }
    if (!canEditDraft || !effectiveCanSend) return
    const flushedDoc = composerEditorHandleRef.current?.flush()
    const draftDoc = flushedDoc ?? getComposerDoc()
    if (docToText(draftDoc).trim() === '/setup-wsl') {
      void handleWslSetupCommand()
      return
    }
    onSendMessage(docToSkillIds(draftDoc))
  }

  // The "Your files" menu appends a linked-folder mention straight into the owned draft doc (the
  // same appendArtifactMention path Global Search uses); ComposerEditor syncs the chip into the DOM.
  const handleInsertFileReference = (reference: LinkedFolderFileReference): void => {
    if (!canEditDraft) return
    onValidatedDraftDocChange(appendArtifactMention(getComposerDoc(), reference))
  }

  const handleBranchInNewSession = (): void => {
    if (!effectiveCanSend || !onBranchInNewSession || !canBranchInNewSession) return
    const flushedDoc = composerEditorHandleRef.current?.flush()
    onBranchInNewSession(docToSkillIds(flushedDoc ?? getComposerDoc()))
  }

  const respondToPendingPlan = async (
    response: { decision: 'approved' | 'rejected' } | { feedback: string }
  ): Promise<void> => {
    if (!activeSession || !pendingPlan || !canRespondToPlan) return
    if (!activeSession.activeRun) {
      await onRespondToRestoredPlan(response)
      return
    }
    await respondToSessionPlan(
      {
        projectId: activeSession.projectId,
        sessionId: activeSession.id,
        projection: pendingPlan
      },
      response,
      { onSessionSizeLimit }
    )
  }

  const openPendingPlan = (): void => {
    if (!activeSession || !pendingPlan) return
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(
      createSessionPlanPreviewItem(
        activeSession.id,
        activeSession.projectId,
        // Version-scoped id keeps this tab identical to the progress chip / "view plan" entry.
        pendingPlan.artifactVersionId
      )
    )
  }

  const hasTextDraft = snapshotDoc.nodes.some(
    (node) => node.type === 'text' && node.text.trim().length > 0
  )
  const pastedTextNodes = snapshotDoc.nodes.filter(
    (node): node is ComposerPastedTextNode => node.type === 'pasted-text'
  )
  const pastedTextById = new Map(pastedTextNodes.map((node) => [node.id, node]))
  const pastedTextByAttachmentId = new Map(
    pastedTextNodes.flatMap((node) =>
      node.attachmentId ? ([[node.attachmentId, node]] as const) : []
    )
  )
  const canQueueMessage = effectiveCanSend && submitMode === 'queue'
  const canPlanFirst = effectiveCanSend && hasTextDraft
  const hasSideChatDraft = hasTextDraft || annotations.length > 0
  const openSideChatReason =
    sideChatController.openDisabledReason ??
    sideChatBlockMessage(sideChatBlock({ action: 'open', parent: activeSession }), t)
  const sendSideChatReason =
    sideChatDisabledReason ??
    sideChatBlockMessage(
      sideChatBlock({
        action: 'send',
        parent: activeSession,
        hasAttachments: attachments.length > 0 || attachmentTransfers.length > 0,
        hasContent: hasSideChatDraft
      }),
      t
    )
  const canOpenSideChat =
    !specialistSwitchInFlight && !openSideChatReason && Boolean(sideChatController.createDraft)
  const canStartSideChat = !specialistSwitchInFlight && !sendSideChatReason
  const canRetrySideChatHydration = Boolean(onRetrySideChatHydration)
  const canOpenSendOptions =
    !specialistSwitchInFlight &&
    (canPlanFirst ||
      canOpenSideChat ||
      canStartSideChat ||
      canRetrySideChatHydration ||
      (effectiveCanSend && Boolean(onBranchInNewSession) && canBranchInNewSession))

  const handlePlanFirst = (): void => {
    if (!canPlanFirst) return
    const flushedDoc = composerEditorHandleRef.current?.flush()
    onPlanFirst(docToSkillIds(flushedDoc ?? getComposerDoc()))
  }

  const sendsSideChatDraft = hasSideChatDraft && canStartSideChat
  const sideChatHint =
    openSideChatReason ??
    (sendsSideChatDraft
      ? t('Send draft to Side chat')
      : t('Opens an empty Side chat; keeps your draft.'))
  const handleSideChat = (): void => {
    if (!canOpenSideChat) return
    if (sendsSideChatDraft) {
      composerEditorHandleRef.current?.flush()
      onStartSideChat(promptOptimization.sent)
    } else sideChatController.createDraft?.()
  }
  const sideChatMenuItems = (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuItem
            data-testid="menu-side-chat"
            aria-disabled={!canOpenSideChat}
            className="h-8 whitespace-nowrap aria-disabled:cursor-not-allowed aria-disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
            onSelect={(event) => {
              if (!canOpenSideChat) event.preventDefault()
              else handleSideChat()
            }}
          >
            <MessageCircleMore className="mr-2 size-4 shrink-0 text-text-300" aria-hidden="true" />
            {t('New side chat')}
          </DropdownMenuItem>
        </TooltipTrigger>
        <TooltipContent side="left">{sideChatHint}</TooltipContent>
      </Tooltip>
      {canRetrySideChatHydration ? (
        <DropdownMenuItem data-testid="menu-retry-side-chat" onSelect={onRetrySideChatHydration}>
          {t('Retry Side chat restore')}
        </DropdownMenuItem>
      ) : null}
    </>
  )

  const handleStageAttachmentFiles = (files: File[]): void => {
    if (files.length === 0) return
    promptOptimization.edited()
    onStageAttachmentFiles(files)
  }

  // Converts the hidden file input selection into the shared staging callback.
  const handleAttachmentInputChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? [])

    // Reset the input so choosing the same file again still triggers a change event.
    event.target.value = ''

    if (files.length > 0) {
      handleStageAttachmentFiles(files)
    }
  }

  // Treats pasted clipboard files exactly like selected files, then keeps text paste behavior intact.
  const handleMessageDraftPaste = (event: React.ClipboardEvent<HTMLDivElement>): void => {
    if (!canEditDraft || isUploadingAttachments) return

    const files = Array.from(event.clipboardData.files)

    if (files.length === 0) return

    event.preventDefault()
    handleStageAttachmentFiles(files)
  }

  const handleRemoveAttachment = (attachment: (typeof attachments)[number]): void => {
    promptOptimization.edited()
    onRemoveAttachment(attachment)
    if (pastedTextByAttachmentId.has(attachment.id)) {
      setComposerRestoreFocusRequest((request) => (request ?? 0) + 1)
    }
  }

  const handleCancelAttachmentTransfer = (transfer: (typeof attachmentTransfers)[number]): void => {
    promptOptimization.edited()
    onCancelAttachmentTransfer(transfer)
    if (transfer.pastedTextId) {
      setComposerRestoreFocusRequest((request) => (request ?? 0) + 1)
    }
  }

  const handleLocatePastedText = (pastedTextId: string): void => {
    const attachment = document.getElementById(pastedTextAttachmentDomId(pastedTextId))
    if (!attachment) return
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    attachment.scrollIntoView?.({
      behavior: reducedMotion ? 'auto' : 'smooth',
      block: 'nearest',
      inline: 'nearest'
    })
    attachment.animate?.(
      reducedMotion
        ? [{ opacity: 1 }, { opacity: 0.72 }, { opacity: 1 }]
        : [
            { transform: 'scale(1)', opacity: 1 },
            { transform: 'scale(1.012)', opacity: 0.72 },
            { transform: 'scale(1)', opacity: 1 }
          ],
      {
        duration: reducedMotion ? 140 : 480,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)'
      }
    )
  }

  const renderTranscript = (): React.JSX.Element => (
    <ScheduleCardsProvider
      projectId={activeSession?.projectId}
      sessionId={activeSession?.id}
      messages={activeSession?.messages}
      activities={sessionActivities}
    >
      <WorkspaceMessageEditStateProvider canEditMessage={canEditMessage}>
        <WorkspaceMessageScroller
          activeSession={activeSession}
          sessionImport={sessionImport}
          onStartResearch={
            canEditDraft && docIsEmpty(snapshotDoc) ? startResearchFromTranscript : undefined
          }
          onOpenLibraryMention={layout.onOpenLibraryMention}
          forkSourceContent={forkSourceContent}
          credentialPending={pendingCredentialRequest !== undefined}
          visiblePermissionPending={!isImported && pendingPermissions.length > 0}
          optimisticMessage={optimisticMessage}
          isResumingSession={isResuming}
          sendPreparing={view.sendPreparing}
          notebookReference={notebookReference}
          onSendEditedMessage={onSendEditedMessage}
          canBranchInNewSession={canBranchInNewSession}
          onBranchInNewSession={onBranchFromAgentMessage}
          pendingElicitations={sessionPendingElicitations}
          pendingElicitationControl={
            canRevealElicitation && pendingElicitationRequest
              ? {
                  activityId: pendingElicitationRequest.toolCallId,
                  onReveal: () =>
                    setElicitationPresentation((current) => ({
                      key: elicitationPresentationKey,
                      collapsed: false,
                      focusRequestId: current.focusRequestId + 1
                    }))
                }
              : undefined
          }
          handoffLifecycleSource={workspaceHandoffLifecycleClient}
          onRetryHandoff={window.api?.specialist?.retryHandoff}
          onCancelHandoff={window.api?.specialist?.cancelHandoff}
          reportPresentationRevealing
          turnOutcomeActions={turnOutcomeActions}
          annotations={annotations}
          onAddAnnotation={handleAddTranscriptAnnotation}
          onUpdateAnnotationNote={handleUpdateTranscriptAnnotation}
          onRemoveAnnotation={onRemoveAnnotation}
          onAnnotationError={handleTranscriptAnnotationError}
        />
      </WorkspaceMessageEditStateProvider>
    </ScheduleCardsProvider>
  )

  return (
    <>
      <ProjectPackageDropZone
        projectId={sessionImport?.projectId ?? ''}
        projectName={sessionImport?.projectName ?? t('Project')}
        canImport={sessionImport?.canImport ?? false}
        canAttach={canEditDraft && !isUploadingAttachments && !ordinaryComposerBlocked}
        onFiles={handleStageAttachmentFiles}
        data-testid="workspace-file-drop-zone"
        className="relative flex h-full min-w-0 flex-col overflow-hidden bg-bg-10 p-[6px] pl-4 max-md:p-0"
        data-session-id={activeSession?.id ?? ''}
        data-agent-running={activeSession?.status === 'running' ? 'true' : 'false'}
      >
        <header
          data-testid="conversation-header"
          className={`flex shrink-0 items-center gap-2 px-4 pb-3 pt-2 max-md:px-2 max-md:pb-2 max-md:pt-[max(env(safe-area-inset-top),0.5rem)] ${
            isPreviewPanelCollapsed ? 'md:pr-12' : ''
          }`}
        >
          <button
            type="button"
            className="grid size-9 shrink-0 place-items-center rounded-lg text-text-300 hover:bg-surface-control-hover hover:text-text-000 md:hidden"
            aria-label={t('Open navigation')}
            onClick={onOpenSidebar}
          >
            <Menu className="size-5" strokeWidth={2} aria-hidden="true" />
          </button>
          <h1
            draggable={!!tabPresentation}
            onDragStart={(e) =>
              tabPresentation?.start(
                activeSession
                  ? sessionTab(activeSession.id)
                  : draftTab((view.composerFocusKey ?? '').replace(/^new:/, '')),
                e
              )
            }
            onDragEnd={tabPresentation?.end}
            className="min-w-0 flex-1 text-[13px] font-semibold text-text-000"
          >
            {activeSession ? (
              <SessionInfoPopover
                key={activeSession.id}
                session={activeSession}
                sourceSession={sourceSession}
                onOpenSession={sessionTools.openSession}
                onEdit={sessionTools.editSession}
                canTogglePin={!isImportedSession(activeSession)}
                onTogglePin={sessionTools.togglePin}
              />
            ) : (
              <span className="block truncate">{t('New conversation')}</span>
            )}
          </h1>
          {activeSession && sessionTools.exportDiagnostics && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger
                  asChild
                  onFocus={(event) => {
                    if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                  }}
                >
                  <button
                    type="button"
                    className="grid size-8 shrink-0 place-items-center rounded-lg text-text-300 transition-colors hover:bg-surface-control-hover hover:text-text-000 focus-visible:keyboard-focus"
                    aria-label={t('Export diagnostics…')}
                    onClick={() => sessionTools.exportDiagnostics?.(activeSession)}
                  >
                    <Stethoscope className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" align="end" className="space-y-2 p-3 leading-relaxed">
                  <p className="font-medium">{t('Export diagnostics…')}</p>
                  <p>
                    {t(
                      'If this session fails or behaves unexpectedly, export a diagnostic package to help developers investigate.'
                    )}
                  </p>
                  <p>
                    {t(
                      'Choose diagnostic metadata to include. Private content fields are excluded. Saved locally; nothing is uploaded or sent to an LLM.'
                    )}
                  </p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {activeSession &&
            !activeSession.firstPromptDraft &&
            !activeSession.isPending &&
            (isImported ? (
              <SessionHeaderMenu
                session={activeSession}
                bindings={sessionTools.menuBindings}
                createSideChat={sideChatController.createDraft}
                credentialPending={pendingCredentialRequest !== undefined}
                rootPermissionPending={presentedRootPermissionPending}
                disabledReason={openSideChatReason}
                key={activeSession.id}
              />
            ) : (
              <ResearchVideoButton
                key={`${activeSession.id}:${activeSession.conversationGraph?.frames.find((frame) => frame.id === activeSession.conversationGraph?.rootFrameId)?.activeBranchId ?? ''}`}
                projectId={activeSession.projectId}
                sessionId={activeSession.id}
                branchId={
                  activeSession.conversationGraph?.frames.find(
                    (frame) => frame.id === activeSession.conversationGraph?.rootFrameId
                  )?.activeBranchId
                }
                renderTrigger={(openResearchExplanation, researchVideoTriggerState) => (
                  <SessionHeaderMenu
                    session={activeSession}
                    bindings={sessionTools.menuBindings}
                    createSideChat={sideChatController.createDraft}
                    credentialPending={pendingCredentialRequest !== undefined}
                    rootPermissionPending={presentedRootPermissionPending}
                    disabledReason={openSideChatReason}
                    openResearchExplanation={openResearchExplanation}
                    researchVideoTriggerState={researchVideoTriggerState}
                  />
                )}
              />
            ))}
          <PackageExportProgressButton />
          <PackageOperationIndicator />
          <NotificationBell className="md:hidden" />
          <button
            type="button"
            className={`flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-surface-control-hover md:hidden ${
              isPreviewPanelCollapsed ? 'text-action-panel-toggle' : 'text-primary'
            }`}
            aria-label={t(
              isPreviewPanelCollapsed ? 'Expand preview panel' : 'Collapse preview panel'
            )}
            aria-expanded={!isPreviewPanelCollapsed}
            aria-controls="right-panel"
            onClick={onTogglePreviewPanel}
          >
            <PanelRight className="size-4" strokeWidth={2} fill="none" aria-hidden="true" />
          </button>
        </header>

        {isNewConversation ? null : historyLoading || importPending ? (
          sessionLoadError ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <SessionPersistenceAlert
                title={t('Saved conversations could not be loaded')}
                message={sessionLoadError}
                inline
                className="max-w-md"
                onRetry={onRetrySessionLoad}
              />
            </div>
          ) : !importPending && optimisticMessage ? (
            renderTranscript()
          ) : (
            <SessionSwitchSkeleton />
          )
        ) : (
          renderTranscript()
        )}

        <ComposerDock
          pending={importPending || (isImported && !activeSession?.packageOrigin)}
          isNewConversation={isNewConversation}
        >
          <div
            aria-hidden="true"
            data-testid="composer-surface-fade"
            className={cn(
              'pointer-events-none absolute inset-x-0 bg-gradient-to-t from-bg-10 to-bg-10/0',
              isNewConversation && 'hidden',
              hasPendingPermission || pendingElicitation ? '-top-18 h-18' : '-top-12 h-12'
            )}
          />

          <div
            className={cn(
              'pb-[max(env(safe-area-inset-bottom),0.5rem)] md:pb-[6px]',
              !isImported && 'px-2 md:px-4',
              isNewConversation && 'pt-[max(24px,calc((100dvh-360px)/2))]'
            )}
          >
            {/* Runtime and session errors stay near the composer so recovery is visible. */}
            <div className={cn(composerContentClassName, isNewConversation && 'max-w-3xl')}>
              {isNewConversation && (
                <NewConversationStart
                  onStartResearch={canEditDraft ? insertResearchPrompt : undefined}
                  onPreviewResearch={canEditDraft ? setHoveredResearchPrompt : undefined}
                />
              )}
              <div className={isImported ? 'px-4' : 'px-1 md:px-3'}>
                {!isImported && isStopping && (
                  <div role="status" className="py-2 text-sm text-muted-foreground">
                    {t('Stopping…')}
                  </div>
                )}
                {!isImported && activeSession && notebookStopFailure && notebookStopVisible && (
                  <NotebookStopNotice
                    key={notebookStopKey}
                    sessionId={activeSession.id}
                    projectId={resolveProjectId(activeSession)}
                    failure={notebookStopFailure}
                    onRecovered={() => setRecoveredNotebookStop(notebookStopKey)}
                    onNewConversation={sessionTools.newConversation}
                  />
                )}
                {recoveredNotebookStop && recoveredNotebookStop === notebookStopKey && (
                  <div role="status" className="py-2 text-sm text-muted-foreground">
                    {t('Stopped')}
                  </div>
                )}
                <ComposerNoticeSlot
                  draftConflict={
                    composerError === DISCUSSION_DRAFT_CONFLICT
                      ? {
                          description: t(
                            'Send or clear your current draft before starting a discussion.'
                          ),
                          dismissButton: {
                            label: t('Dismiss'),
                            onClick: () => onSetComposerError(null)
                          }
                        }
                      : undefined
                  }
                  notices={composerNotices.notices}
                  handlers={noticeHandlers}
                  onDismiss={composerNotices.dismiss}
                  persistence={
                    (persistenceBlocked || persistenceIssue) && !deliveryOwnsStorageNotice
                      ? {
                          role: persistenceChecking ? 'status' : 'alert',
                          level: persistenceChecking ? 'info' : 'error',
                          title: persistenceSizeLimit
                            ? t('Conversation storage limit reached')
                            : persistenceChecking
                              ? t('Checking conversation storage…')
                              : t('Conversation storage needs attention'),
                          description: persistenceSizeLimit
                            ? t(
                                'This conversation exceeded the 256 MiB storage limit. Its current run was stopped. Start a new conversation to keep working. Changes after the last successful save are not durable.'
                              )
                            : persistenceChecking
                              ? t(
                                  'The connection changed while saving. Checking which conversation changes were saved.'
                                )
                              : persistenceIssue.kind === 'conflict'
                                ? t(
                                    'This conversation changed in another window. Local changes are retained. Review the conversation, then retry or discard the retained changes.'
                                  )
                                : persistenceIssue.kind === 'connection'
                                  ? t(
                                      'Some conversation changes could not be confirmed as saved. Review the affected conversations and retry before closing the app.'
                                    )
                                  : t(
                                      'Changes to this conversation could not be saved. Check free disk space and write access to the data folder, then retry.'
                                    ),
                          primaryButton:
                            persistenceSizeLimit && sessionTools.newConversationAfterSizeLimit
                              ? {
                                  label: t('New conversation'),
                                  onClick: sessionTools.newConversationAfterSizeLimit
                                }
                              : persistenceIssue &&
                                  !persistenceChecking &&
                                  sessionTools.retryPersistence
                                ? {
                                    label: t('Retry'),
                                    loading: persistenceIssue.retrying,
                                    onClick: () =>
                                      sessionTools.retryPersistence?.(persistenceIssue.target)
                                  }
                                : undefined,
                          secondaryButton:
                            !persistenceChecking && sessionTools.discardPersistence
                              ? {
                                  label: t('Discard retained changes…'),
                                  ariaLabel: t('Discard retained changes for {{title}}', {
                                    title:
                                      persistenceIssue?.title ||
                                      activeSession?.title ||
                                      persistenceIssue?.sessionId
                                  }),
                                  onClick: sessionTools.discardPersistence,
                                  disabled: persistenceIssue?.retrying
                                }
                              : undefined
                        }
                      : undefined
                  }
                />
                {conversation.sendStorageSlow && !persistenceBlocked && (
                  <p role="status" className="mb-2 text-sm text-muted-foreground">
                    {t('Checking conversation storage…')}
                  </p>
                )}
                {conversation.planProjectionRecoveryError && activeSession ? (
                  <UnavailablePlanNotice
                    key={`${activeSession.id}:${String(activeSession.runtimeContext?.revision)}`}
                    session={activeSession}
                  />
                ) : null}
                {contextResetNotice ? (
                  <p role="status" className="mb-2 text-sm text-muted-foreground">
                    {t('Continuing in a new context using your saved conversation history.')}
                  </p>
                ) : null}
                {activeSession?.compacting ? (
                  <p role="status" className="mb-2 text-sm text-muted-foreground">
                    {t('Compacting conversation to fit the context limit…')}
                  </p>
                ) : null}

                {settingsLoaded ? (
                  <SubagentAvailabilityNotice
                    unavailable={subagentUnavailable}
                    onTurnOnDelegation={() => setAgentControlsOpenRequest((request) => request + 1)}
                    onOpenSettings={() => openSettingsToPanel('model')}
                  />
                ) : null}

                {activeSession && delegatedQuestion ? (
                  <WorkspaceDelegatedQuestionCard
                    key={delegatedQuestion.requestId}
                    projectId={activeSession.projectId}
                    sessionId={activeSession.id}
                    request={delegatedQuestion}
                    onRespond={onRespondToElicitation}
                  />
                ) : null}

                {/* Delegated permission cards stay in the transcript; the root card owns the
                    resizable composer surface below. Side chat hides both main interaction lanes. */}
                {!isImported && pendingPermissions.some((request) => request.delegated) ? (
                  <PermissionApprovalControls
                    requests={pendingPermissions.filter((request) => request.delegated)}
                    onRespond={onRespondToPermission}
                    disabled={isStopping}
                    imageSourceSession={activeSession}
                    notebookLookup={
                      activeSession
                        ? {
                            sessionId: activeSession.id,
                            workspaceCwd: activeSession.cwd ?? '',
                            projectId: activeSession.projectId
                          }
                        : undefined
                    }
                  />
                ) : null}

                {/* The expanded ledger opens above the strip; the strip (Notebook entry, chip,
                    message queue) stays in place. */}
                {backgroundTasksExpanded && activeSession ? (
                  <SessionBackgroundActivity
                    sessionId={activeSession.id}
                    projectId={activeSession.projectId}
                    notebook={notebookReference}
                    runs={backgroundTasks.runs}
                    jobs={backgroundTasks.jobs}
                    now={backgroundTasks.now}
                    onOpenNotebook={onOpenNotebook}
                    onOpenComputeJob={onOpenJob ?? ((job) => onOpenJobList(job.session_id))}
                    onOpenJobList={onOpenJobList}
                  />
                ) : null}

                {/* Keep guidance above this joined strip/composer dock: the negative margin below
                    tucks the strip behind the composer, so a notice between them would overlap.
                    Switching between a compact job bar and Notebook chrome remounts this layer so a
                    Notebook that becomes available after jobs still receives its entrance animation. */}
                {notebookReference ||
                messageQueue.items.length > 0 ||
                backgroundTasksVisible ||
                hasSubagents ||
                hasBookmarkEntry ||
                (activeBranchPlan ? isPlanProgressVisible(activeBranchPlan) : false) ? (
                  <div
                    aria-hidden={ordinaryComposerBlocked || undefined}
                    inert={ordinaryComposerBlocked || undefined}
                    key={
                      notebookReference
                        ? `notebook-${notebookReference.sessionId}`
                        : messageQueue.items.length > 0
                          ? 'message-queue'
                          : 'jobs'
                    }
                    className={cn(
                      'relative flex min-w-0 px-2',
                      notebookReference || messageQueue.items.length > 0 || hasBookmarkEntry
                        ? 'relative -mb-8 min-h-[68px] items-start rounded-2xl bg-bg-200 pt-1 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-safe:ease-out'
                        : 'mb-2 min-h-9 items-center rounded-lg border border-border-200 bg-bg-000 shadow-card',
                      ordinaryComposerCovered && 'invisible pointer-events-none'
                    )}
                  >
                    {activeSession &&
                    activeBranchPlan &&
                    isPlanProgressVisible(activeBranchPlan) ? (
                      <PlanProgressChip
                        projection={activeBranchPlan}
                        onOpen={() => {
                          usePreviewWorkbenchStore
                            .getState()
                            .upsertAndActivateItem(
                              createSessionPlanPreviewItem(
                                activeSession.id,
                                activeSession.projectId,
                                activeBranchPlan.artifactVersionId
                              )
                            )
                        }}
                      />
                    ) : null}
                    <SubagentsBar session={activeSession} permissions={pendingPermissions} />
                    {activeSession ? <BookmarksPopover /> : null}
                    {notebookReference ? (
                      <button
                        type="button"
                        className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] font-normal text-text-100 transition-colors duration-200 ease-out hover:bg-bg-300 hover:text-text-000"
                        aria-label={t('Open notebook')}
                        aria-controls="right-panel"
                        onClick={() => onOpenNotebook(notebookReference)}
                      >
                        <BookOpen className="size-3.5" strokeWidth={2} aria-hidden="true" />
                        {t('Notebook')}
                      </button>
                    ) : null}
                    <div className="flex-1" />
                    {backgroundTasksVisible && activeSession ? (
                      <BackgroundTasksChip
                        summary={backgroundTasks.summary}
                        now={backgroundTasks.now}
                        expanded={backgroundTasksExpanded}
                        onToggle={() => setBackgroundTasksExpanded((expanded) => !expanded)}
                      />
                    ) : null}
                    <ComposerMessageQueueTrigger
                      items={messageQueue.items}
                      expanded={messageQueueExpanded}
                      onExpandedChange={setMessageQueueExpanded}
                    />
                  </div>
                ) : null}

                <div className="relative">
                  <div
                    aria-hidden="true"
                    data-testid="composer-card-backdrop"
                    className={cn(
                      'relative -mb-8 rounded-2xl bg-bg-200 pb-8',
                      (imageComposerActive ||
                        packageLocked ||
                        hasPendingPermission ||
                        pendingElicitation ||
                        pendingPlan ||
                        specialistUnavailable) &&
                        'hidden'
                    )}
                  />

                  {visibleBlockingInteraction &&
                  !imageComposerActive &&
                  (!authenticationRequired || pendingElicitation?.continuationRecovery) ? (
                    <div
                      data-testid="blocking-composer-overlay"
                      className="absolute inset-x-0 bottom-0 z-30"
                    >
                      {hasPendingPermission ? (
                        <ResizablePermissionComposer key={rootPermissionRequests[0]?.requestId}>
                          <PermissionApprovalControls
                            requests={rootPermissionRequests}
                            onRespond={onRespondToPermission}
                            embedded
                            imageSourceSession={activeSession}
                            notebookLookup={
                              activeSession
                                ? {
                                    sessionId: activeSession.id,
                                    workspaceCwd: activeSession.cwd ?? '',
                                    projectId: activeSession.projectId
                                  }
                                : undefined
                            }
                          />
                        </ResizablePermissionComposer>
                      ) : hasPendingCredential && pendingCredentialRequest ? (
                        <ResizableCredentialComposer key={pendingCredentialRequest.id}>
                          <ConnectorCredentialControls
                            request={pendingCredentialRequest}
                            embedded
                          />
                        </ResizableCredentialComposer>
                      ) : pendingElicitation?.continuationRecovery ? (
                        <WorkspaceElicitationRecovery
                          key={pendingElicitationRequest?.requestId}
                          elicitation={pendingElicitation}
                          request={pendingElicitationRequest}
                          onRespond={onRespondToElicitation}
                          hasModelConfiguration={modelConfiguration !== undefined}
                        />
                      ) : pendingElicitation ? (
                        <ResizableElicitationComposer
                          choice={Boolean(pendingChoiceQuestions)}
                          collapsed={elicitationCollapsed}
                          key={
                            pendingElicitationRequest?.requestId ?? pendingElicitationActivity?.id
                          }
                        >
                          <WorkspaceElicitationCard
                            elicitation={pendingElicitation}
                            request={pendingElicitationRequest}
                            embedded
                            collapsed={elicitationCollapsed}
                            onCollapsedChange={
                              pendingChoiceQuestions
                                ? (collapsed) =>
                                    setElicitationPresentation((current) => ({
                                      ...current,
                                      key: elicitationPresentationKey,
                                      collapsed
                                    }))
                                : undefined
                            }
                            focusRequestId={
                              elicitationPresentation.key === elicitationPresentationKey
                                ? elicitationPresentation.focusRequestId
                                : 0
                            }
                            onRespond={onRespondToElicitation}
                            editDraft={
                              pendingElicitationActivity
                                ? activeSession?.elicitationEditDrafts?.[
                                    pendingElicitationActivity.id
                                  ]
                                : undefined
                            }
                            onEditDraftChange={
                              activeSession &&
                              pendingElicitationActivity &&
                              pendingElicitationRequest
                                ? (draft) =>
                                    setElicitationEditDraft(
                                      activeSession.id,
                                      pendingElicitationActivity.id,
                                      pendingElicitationRequest.requestId,
                                      draft
                                    )
                                : undefined
                            }
                            onDraftChange={(answers: ElicitationAnswer[]) => {
                              if (!activeSession || !pendingElicitationActivity) return
                              setElicitationDraftAnswers(
                                activeSession.id,
                                pendingElicitationActivity.id,
                                answers
                              )
                            }}
                          />
                        </ResizableElicitationComposer>
                      ) : pendingPlan ? (
                        <ResizablePlanComposer key={activePendingPlanKey}>
                          {(expanded) => (
                            <WorkspacePlanCard
                              expanded={expanded}
                              embedded
                              enabled={canRespondToPlan}
                              projection={pendingPlan}
                              onOpen={openPendingPlan}
                              onRespond={(decision) => respondToPendingPlan({ decision })}
                              onSubmitResponse={(text) => respondToPendingPlan({ feedback: text })}
                              onResolved={resolvePendingPlan}
                            />
                          )}
                        </ResizablePlanComposer>
                      ) : null}
                    </div>
                  ) : null}

                  <div
                    ref={attachImageComposerHost}
                    hidden={!imageComposerActive}
                    data-testid="conversation-image-composer"
                    className="absolute inset-x-0 bottom-0 z-30"
                  />
                  {/* The ordinary composer keeps this lane's geometry under the image editor or a
                      blocking interaction, so panel entry/resize/exit never resizes the transcript viewport. */}
                  <TooltipProvider>
                    {packageLocked ? (
                      <section
                        className="relative z-10 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 py-4 text-muted-foreground"
                        aria-label={t('Session export in progress')}
                      >
                        <LockKeyhole className="size-4 shrink-0" aria-hidden="true" />
                        <p className="text-sm">
                          {packageOperation?.kind === 'fork'
                            ? t('Temporarily read-only during fork')
                            : t('Temporarily read-only during export')}
                        </p>
                      </section>
                    ) : activeSession?.packageOrigin ? (
                      <section
                        className="relative z-10 rounded-2xl border border-border-200/70 bg-bg-200 p-2.5"
                        aria-label={t('Imported research history')}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                            <SessionDiscussionButton
                              key={activeSession.id}
                              projectId={activeSession.projectId}
                              sessionId={activeSession.id}
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              className="px-2 text-xs"
                              aria-controls="right-panel"
                              onClick={() => {
                                usePreviewWorkbenchStore
                                  .getState()
                                  .upsertAndActivateItem(
                                    createSessionReplayItem(
                                      activeSession.projectId,
                                      activeSession.id,
                                      activeSession.title
                                    )
                                  )
                              }}
                            >
                              <Play className="size-4" aria-hidden="true" />
                              {t('View replay')}
                            </Button>
                            <ResearchVideoButton
                              preferSavedFilm
                              key={`${activeSession.id}:${activeSession.conversationGraph?.frames.find((frame) => frame.id === activeSession.conversationGraph?.rootFrameId)?.activeBranchId ?? ''}`}
                              projectId={activeSession.projectId}
                              sessionId={activeSession.id}
                              branchId={
                                activeSession.conversationGraph?.frames.find(
                                  (frame) =>
                                    frame.id === activeSession.conversationGraph?.rootFrameId
                                )?.activeBranchId
                              }
                            />
                          </div>
                          {sessionForkAvailable() ? (
                            <Button
                              variant="default"
                              size="sm"
                              className="w-full px-3 text-xs font-semibold sm:w-auto"
                              onClick={() => {
                                void forkSession(activeSession)
                              }}
                            >
                              <GitBranch className="size-4" aria-hidden="true" />
                              {t('Fork to continue')}
                            </Button>
                          ) : null}
                        </div>
                        {activeSession.packageOrigin.excludedFiles?.length ? (
                          <details className="group/exclusions mt-1 text-xs text-muted-foreground">
                            <Button
                              asChild
                              variant="ghost"
                              size="sm"
                              className="justify-start px-2 text-xs"
                            >
                              <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                                <ChevronRight
                                  className="size-4 transition-transform group-open/exclusions:rotate-90 motion-reduce:transition-none"
                                  aria-hidden="true"
                                />
                                {t('Not included in this package')}
                              </summary>
                            </Button>
                            <ul className="mx-2 mb-2 mt-1 max-h-36 list-disc overflow-y-auto pl-4">
                              {[
                                ...new Set(
                                  activeSession.packageOrigin.excludedFiles.map(
                                    (file) => file.filename
                                  )
                                )
                              ].map((filename) => (
                                <li key={filename}>{filename}</li>
                              ))}
                            </ul>
                          </details>
                        ) : null}
                      </section>
                    ) : (
                      <form
                        onFocusCapture={view.onComposerFocus}
                        ref={composerFormRef}
                        aria-hidden={ordinaryComposerBlocked || undefined}
                        data-testid="ordinary-composer-form"
                        inert={ordinaryComposerBlocked || undefined}
                        className={cn(
                          'relative z-10 flex flex-col gap-2 rounded-2xl border border-border-200 bg-bg-000 px-3 py-2 has-[>[data-dictation-mask]]:[&>:not([data-dictation-mask])]:[interactivity:inert]',
                          ordinaryComposerCovered && 'invisible pointer-events-none'
                        )}
                        data-specialist-color={specialistComposerColor}
                        onSubmit={(event) => event.preventDefault()}
                        // Both drop hooks own the same capture-phase props, so compose them instead
                        // of spreading one over the other: each handler ignores foreign transfers and
                        // only the matching lane acts, keeping annotation drops and file mentions alive.
                        onDragOverCapture={(event) => {
                          annotationDrop.props.onDragOverCapture(event)
                          fileMentionDrop.props.onDragOverCapture(event)
                        }}
                        onDragLeaveCapture={(event) => {
                          annotationDrop.props.onDragLeaveCapture(event)
                          fileMentionDrop.props.onDragLeaveCapture(event)
                        }}
                        onDropCapture={(event) => {
                          annotationDrop.props.onDropCapture(event)
                          fileMentionDrop.props.onDropCapture(event)
                        }}
                      >
                        {annotationDrop.over ? (
                          <div className="rounded-md border border-primary px-2 py-1 text-xs text-text-200">
                            {t('Add to main conversation')}
                          </div>
                        ) : null}

                        {fileMentionDrop.over ? (
                          <div className="rounded-md border border-primary px-2 py-1 text-xs text-text-200">
                            {t('Drop to mention in chat')}
                          </div>
                        ) : null}

                        {specialistComposerColor && selectedSpecialist ? (
                          <span
                            key={selectedSpecialist.id}
                            className="composer-specialist-color-in"
                            style={{ borderColor: specialistComposerColor }}
                            aria-hidden="true"
                          />
                        ) : null}
                        {discussionAnnotations.length > 0 ||
                        activeSession?.runtimeContext?.sessionContext?.bindings.length ||
                        pdfContext.bindings.length > 0 ||
                        pdfContext.automaticAttachmentCount > 0 ? (
                          <div
                            className="-mx-3 -mt-2 overflow-hidden rounded-t-2xl"
                            data-testid="composer-context-header"
                          >
                            <AnnotationDraftCards
                              annotations={discussionAnnotations}
                              fixedParent={Boolean(activeSession?.parentSessionId)}
                              disabled={!canEditDraft || pdfContext.isPending}
                              onReveal={requestAnnotationReveal}
                              onUpdateNote={onUpdateAnnotationNote}
                              onRemove={onRemoveAnnotation}
                            />
                            {activeSession &&
                            !annotations.some((annotation) =>
                              replayAnnotationTarget(annotation)
                            ) ? (
                              <SessionDiscussionSource
                                key={activeSession.id}
                                parentSessionId={activeSession.parentSessionId}
                                projectId={activeSession.projectId}
                                sessionId={activeSession.id}
                                context={activeSession.runtimeContext}
                              />
                            ) : null}
                            {pdfContext.bindings.length > 0 ||
                            pdfContext.automaticAttachmentCount > 0 ? (
                              <div
                                data-testid="pdf-context-bar"
                                className={composerContextRowClassName}
                              >
                                {activeSession && pdfContext.bindings.length > 0 ? (
                                  <ReadingContextPicker
                                    projectId={activeSession.projectId}
                                    linkedSources={pdfContext.bindings.flatMap((binding) =>
                                      'sourceKind' in binding
                                        ? [
                                            {
                                              sourceKind: binding.sourceKind,
                                              sourceFileId: binding.sourceFileId,
                                              sourceVersionId: binding.sourceVersionId
                                            }
                                          ]
                                        : []
                                    )}
                                    atLimit={pdfContext.bindings.length >= MAX_SESSION_PDF_CONTEXTS}
                                    onSelect={linkReadingContext}
                                  >
                                    <button
                                      type="button"
                                      disabled={pdfContext.isPending}
                                      aria-label={t('Choose PDFs for Reading')}
                                      className={cn(
                                        'flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-[12px] font-medium leading-4 text-text-000 hover:bg-bg-200 active:translate-y-px focus-visible:keyboard-focus motion-reduce:active:translate-y-0',
                                        composerInteractiveTransitionClassName
                                      )}
                                    >
                                      <BookOpen
                                        className="size-4 shrink-0 text-primary"
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                      {t('Reading')}
                                      <ChevronDown
                                        className="size-3 shrink-0 text-text-300"
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                    </button>
                                  </ReadingContextPicker>
                                ) : (
                                  <div className="flex h-7 shrink-0 items-center gap-1 px-1.5">
                                    <BookOpen
                                      className="size-4 shrink-0 text-primary"
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                    <span className="shrink-0 text-[12px] font-medium leading-4 text-text-000">
                                      {t('Reading')}
                                    </span>
                                  </div>
                                )}
                                <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
                                  <TooltipProvider>
                                    {pdfContext.bindings.map((binding) => {
                                      const pending =
                                        pdfContext.pendingBindingId === binding.bindingId
                                      return (
                                        <span
                                          key={binding.bindingId}
                                          className="flex min-w-0 max-w-56 shrink-0 items-center rounded-lg bg-bg-200 text-text-100"
                                        >
                                          <Tooltip>
                                            <TooltipTrigger asChild>
                                              <button
                                                type="button"
                                                className={cn(
                                                  'flex min-w-0 flex-1 items-center gap-1.5 rounded-l-lg px-2 py-1 text-left hover:bg-bg-300 hover:text-text-000 active:translate-y-px focus-visible:keyboard-focus focus-visible:-outline-offset-2 motion-reduce:active:translate-y-0',
                                                  composerInteractiveTransitionClassName
                                                )}
                                                aria-label={t('Open PDF context {{name}}', {
                                                  name: binding.name
                                                })}
                                                onClick={() =>
                                                  openReadingContext(binding.bindingId)
                                                }
                                              >
                                                <FileTypeIcon
                                                  name={binding.name}
                                                  mimeType="application/pdf"
                                                  className="size-4 rounded-none border-0 bg-transparent p-0"
                                                />
                                                <ExtensionPreservingFileName
                                                  name={binding.name}
                                                  className="min-w-0 text-[12px] font-medium leading-4"
                                                />
                                              </button>
                                            </TooltipTrigger>
                                            <TooltipContent side="top">
                                              {t(
                                                'Linked to this conversation. The Agent reads only the pages needed for your question.'
                                              )}
                                            </TooltipContent>
                                          </Tooltip>
                                          <Tooltip>
                                            <TooltipTrigger asChild>
                                              <button
                                                type="button"
                                                className={cn(
                                                  attachmentRemoveButtonClassName,
                                                  'focus-visible:-outline-offset-2'
                                                )}
                                                disabled={pending || pdfContext.isPending}
                                                aria-label={t('Remove PDF context {{name}}', {
                                                  name: binding.name
                                                })}
                                                onClick={() =>
                                                  unlinkReadingContext(binding.bindingId)
                                                }
                                              >
                                                {pending ? (
                                                  <Loader2
                                                    className="size-3.5 animate-spin"
                                                    strokeWidth={2}
                                                    aria-hidden="true"
                                                  />
                                                ) : (
                                                  <X
                                                    className="size-3.5"
                                                    strokeWidth={2.2}
                                                    aria-hidden="true"
                                                  />
                                                )}
                                              </button>
                                            </TooltipTrigger>
                                            <TooltipContent side="top">
                                              {t('Remove PDF context {{name}}', {
                                                name: binding.name
                                              })}
                                            </TooltipContent>
                                          </Tooltip>
                                        </span>
                                      )
                                    })}
                                    {pdfContext.automaticAttachmentCount > 0 ? (
                                      <div
                                        data-testid="automatic-reading-suggestion"
                                        className="flex shrink-0 items-center gap-1 rounded-lg border border-dashed border-primary/40 bg-primary/5 px-1 text-text-100"
                                      >
                                        {pdfContext.automaticAttachments.map((attachment) => (
                                          <Tooltip key={attachment.id}>
                                            <TooltipTrigger asChild>
                                              <span
                                                tabIndex={0}
                                                className="flex min-w-0 max-w-56 shrink-0 items-center gap-1.5 rounded-md px-1 py-1 focus-visible:keyboard-focus focus-visible:-outline-offset-2"
                                              >
                                                <FileTypeIcon
                                                  name={attachment.name}
                                                  mimeType="application/pdf"
                                                  className="size-4 rounded-none border-0 bg-transparent p-0"
                                                />
                                                <ExtensionPreservingFileName
                                                  name={attachment.name}
                                                  className="min-w-0 text-[12px] font-medium leading-4"
                                                />
                                              </span>
                                            </TooltipTrigger>
                                            <TooltipContent side="top">
                                              {attachment.name}
                                              <p>
                                                {pdfContext.isPending
                                                  ? t('Linking PDFs…')
                                                  : t('{{count}} PDFs will be linked when sent', {
                                                      count: pdfContext.automaticAttachmentCount,
                                                      defaultValue_one:
                                                        '{{count}} PDF will be linked when sent'
                                                    })}
                                              </p>
                                            </TooltipContent>
                                          </Tooltip>
                                        ))}
                                        <span
                                          role="status"
                                          className="flex shrink-0 items-center gap-1.5 px-1 text-[11px] leading-4 text-text-300"
                                        >
                                          {pdfContext.isPending ? (
                                            <Loader2
                                              className="size-3 animate-spin motion-reduce:animate-none"
                                              aria-hidden="true"
                                            />
                                          ) : null}
                                          {pdfContext.isPending
                                            ? t('Linking PDFs…')
                                            : t('Link on send')}
                                        </span>

                                        <Tooltip>
                                          <TooltipTrigger asChild>
                                            <button
                                              type="button"
                                              aria-label={t('Keep as attachments')}
                                              disabled={pdfContext.isPending}
                                              onClick={dismissAutomaticReading}
                                              className={cn(
                                                'flex size-6 shrink-0 items-center justify-center rounded-md text-text-300 hover:bg-bg-200 hover:text-text-000 active:translate-y-px focus-visible:keyboard-focus motion-reduce:active:translate-y-0',
                                                composerInteractiveTransitionClassName
                                              )}
                                            >
                                              <X
                                                className="size-3.5"
                                                strokeWidth={2.2}
                                                aria-hidden="true"
                                              />
                                            </button>
                                          </TooltipTrigger>
                                          <TooltipContent side="top">
                                            {t('Keep as attachments')}
                                          </TooltipContent>
                                        </Tooltip>
                                      </div>
                                    ) : null}
                                  </TooltipProvider>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        <ComposerMessageQueueContent
                          {...messageQueue}
                          expanded={messageQueueExpanded}
                        />
                        {isWslSetupDraft || activeSession?.wslSetup === true ? (
                          <div
                            className="flex items-center justify-between gap-3 rounded-lg border border-status-info-accent/30 bg-status-info-surface px-3 py-2 text-xs text-status-info-foreground"
                            data-testid="wsl-setup-conversation-actions"
                          >
                            <span>
                              {isWslSetupDraft
                                ? t(
                                    'This draft will open a guided WSL2 setup conversation. Review the diagnostics, then send it.'
                                  )
                                : t('This is a guided WSL2 setup conversation.')}
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                              {isWslSetupDraft ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={discardWslSetupDraft}
                                >
                                  {t('Discard setup draft')}
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  useSettingsStore.getState().openSettingsToPanel('runtimes')
                                }
                              >
                                {t('Check and activate in Settings')}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {composer.view.queuedEdit ? (
                          <div className="flex items-center justify-between gap-2 text-xs text-text-300">
                            <span>
                              {composer.view.queuedEdit.revisionMessageId
                                ? t('Editing a historical revision')
                                : t('Editing a queued message')}
                            </span>
                            <button
                              type="button"
                              onClick={composer.actions.cancelQueuedEdit}
                              className="rounded px-2 py-1 hover:bg-bg-200 focus-visible:keyboard-focus"
                              disabled={!canEditDraft}
                            >
                              {t('Exit queued editing')}
                            </button>
                          </div>
                        ) : null}
                        <AnnotationTransferSource
                          sourceId={annotationSourceId}
                          projectId={activeSession?.projectId ?? ''}
                          parentSessionId={activeSession?.id ?? ''}
                          annotations={annotations}
                          disabled={Boolean(openSideChatReason)}
                          onRemove={onRemoveAnnotation}
                        >
                          <AnnotationDraftCards
                            annotations={annotations.filter(
                              (annotation) => !replayAnnotationTarget(annotation)
                            )}
                            disabled={!canEditDraft}
                            onReveal={requestAnnotationReveal}
                            onUpdateNote={(id, note) => {
                              const error = onUpdateAnnotationNote(id, note)
                              if (error) onSetComposerError(annotationValidationMessage(error, t))
                              else onSetComposerError(null)
                              return error
                            }}
                            onRemove={(id) => {
                              onRemoveAnnotation(id)
                              const validation = validateAnnotations(
                                annotations.filter((annotation) => annotation.id !== id),
                                docToText(getComposerDoc())
                              )
                              onSetComposerError(
                                validation ? annotationValidationMessage(validation, t) : null
                              )
                            }}
                          />
                        </AnnotationTransferSource>
                        <div className="flex flex-col gap-2">
                          {attachments.length > 0 || attachmentTransfers.length > 0 ? (
                            <div className="flex max-h-[92px] flex-wrap gap-2 overflow-y-auto border-b border-border-200 pb-2">
                              {/* Composer attachments remain removable until the prompt is submitted. */}
                              {attachments.map((attachment) => {
                                const attachmentName = attachment.originalName || attachment.name
                                const pastedText = pastedTextByAttachmentId.get(attachment.id)

                                return (
                                  <div
                                    key={attachment.id}
                                    id={
                                      pastedText
                                        ? pastedTextAttachmentDomId(pastedText.id)
                                        : undefined
                                    }
                                    data-pasted-text-attachment={pastedText ? 'true' : undefined}
                                    data-state={pastedText ? 'success' : undefined}
                                    className={attachmentChipClassName}
                                  >
                                    <FileTypeIcon
                                      name={attachmentName}
                                      mimeType={attachment.mimeType}
                                    />
                                    {pastedText ? (
                                      <button
                                        type="button"
                                        className={pastedTextRestoreButtonClassName}
                                        disabled={!canEditDraft}
                                        onClick={() => {
                                          promptOptimization.edited()
                                          onRestorePastedText(pastedText.id)
                                        }}
                                      >
                                        <span className="w-full truncate whitespace-nowrap text-[12px] leading-4">
                                          {pastedTextPreviewName(pastedText.text)}
                                        </span>
                                        <span className="flex items-center gap-0.5 whitespace-nowrap text-[11px] leading-3 text-text-300">
                                          {t('Show in text field')}
                                          <ChevronRight
                                            className="size-3 shrink-0"
                                            strokeWidth={2}
                                            aria-hidden="true"
                                          />
                                        </span>
                                      </button>
                                    ) : (
                                      <div className="min-w-0 flex-1">
                                        <ExtensionPreservingFileName
                                          name={attachmentName}
                                          className="text-[12px] leading-4"
                                        />
                                        <div className="truncate text-[11px] leading-3 text-text-300">
                                          {formatAttachmentSize(attachment.size)}
                                        </div>
                                      </div>
                                    )}
                                    <button
                                      type="button"
                                      className={attachmentRemoveButtonClassName}
                                      disabled={!canEditDraft}
                                      aria-label={t('Remove attachment {{name}}', {
                                        name: attachmentName
                                      })}
                                      onClick={() => handleRemoveAttachment(attachment)}
                                    >
                                      <X
                                        className="size-3.5"
                                        strokeWidth={2.2}
                                        aria-hidden="true"
                                      />
                                    </button>
                                  </div>
                                )
                              })}
                              {attachmentTransfers.map((transfer) => {
                                const percent =
                                  transfer.totalBytes === 0
                                    ? 100
                                    : Math.min(
                                        100,
                                        Math.round(
                                          (transfer.receivedBytes / transfer.totalBytes) * 100
                                        )
                                      )
                                const statusLabel =
                                  transfer.status === 'queued'
                                    ? t('Queued')
                                    : transfer.status === 'cancelling'
                                      ? t('Cancelling…')
                                      : transfer.status === 'error'
                                        ? transfer.error || t('Upload failed')
                                        : t('{{percent}}% of {{size}}', {
                                            percent,
                                            size: formatAttachmentSize(transfer.totalBytes)
                                          })
                                const pastedText = transfer.pastedTextId
                                  ? pastedTextById.get(transfer.pastedTextId)
                                  : undefined

                                return (
                                  <div
                                    key={transfer.transferId}
                                    id={
                                      pastedText
                                        ? pastedTextAttachmentDomId(pastedText.id)
                                        : undefined
                                    }
                                    data-pasted-text-attachment={pastedText ? 'true' : undefined}
                                    data-state={pastedText ? transfer.status : undefined}
                                    className={attachmentChipClassName}
                                  >
                                    <FileTypeIcon
                                      name={transfer.name}
                                      mimeType={transfer.mimeType}
                                    />
                                    <div className="min-w-0 flex-1">
                                      {pastedText ? (
                                        <div className="truncate text-[12px] leading-4">
                                          {pastedTextPreviewName(pastedText.text)}
                                        </div>
                                      ) : (
                                        <ExtensionPreservingFileName
                                          name={transfer.name}
                                          className="text-[12px] leading-4"
                                        />
                                      )}
                                      <div
                                        className={`truncate text-[11px] leading-3 ${
                                          transfer.status === 'error'
                                            ? 'text-red-600'
                                            : 'text-text-300'
                                        }`}
                                        title={[statusLabel, transfer.errorDetail]
                                          .filter(Boolean)
                                          .join('\n')}
                                      >
                                        {statusLabel}
                                      </div>
                                      {transfer.status === 'uploading' ? (
                                        <div
                                          className="mt-1 h-0.5 overflow-hidden rounded-full bg-bg-300"
                                          role="progressbar"
                                          aria-label={t('Uploading {{name}}', {
                                            name: transfer.name
                                          })}
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={percent}
                                        >
                                          <div
                                            className="h-full rounded-full bg-primary transition-[width]"
                                            style={{ width: `${percent}%` }}
                                          />
                                        </div>
                                      ) : null}
                                    </div>
                                    {transfer.canRetry ? (
                                      <button
                                        type="button"
                                        className={attachmentRemoveButtonClassName}
                                        disabled={!canEditDraft}
                                        aria-label={t('Retry attachment {{name}}', {
                                          name: transfer.name
                                        })}
                                        onClick={() => onRetryAttachmentTransfer(transfer)}
                                      >
                                        <RotateCcw className="size-3.5" aria-hidden="true" />
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      className={attachmentRemoveButtonClassName}
                                      disabled={!canEditDraft || transfer.status === 'cancelling'}
                                      aria-label={t(
                                        transfer.status === 'error'
                                          ? 'Remove failed attachment {{name}}'
                                          : 'Cancel attachment {{name}}',
                                        { name: transfer.name }
                                      )}
                                      onClick={() => handleCancelAttachmentTransfer(transfer)}
                                    >
                                      <X
                                        className="size-3.5"
                                        strokeWidth={2.2}
                                        aria-hidden="true"
                                      />
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          ) : null}

                          <div className="relative min-w-0 flex-1">
                            {/* Draft editing waits for persistence hydration to avoid targeting the wrong session. */}
                            <LiveComposerEditor
                              editorHandleRef={composerEditorHandleRef}
                              dictationRef={dictationEditor}
                              className={isNewConversation ? 'min-h-20' : undefined}
                              subscribeDoc={subscribeComposerDoc}
                              getDoc={getComposerDoc}
                              onDocChange={onValidatedDraftDocChange}
                              onSubmit={handleSubmit}
                              onPaste={handleMessageDraftPaste}
                              onLongTextPaste={(...args) => {
                                promptOptimization.edited()
                                onStagePastedText(...args)
                              }}
                              onLocatePastedText={handleLocatePastedText}
                              onUndo={(...args) => {
                                const changed = onUndo(...args)
                                if (changed) promptOptimization.edited()
                                return changed
                              }}
                              onRedo={(...args) => {
                                const changed = onRedo(...args)
                                if (changed) promptOptimization.edited()
                                return changed
                              }}
                              disabled={!canEditLocalDraft}
                              placeholder={t(
                                'Ask anything — / skills · @ files · # sessions · {{shortcut}} search · ↑↓ history',
                                {
                                  shortcut: globalSearchShortcut
                                }
                              )}
                              previewText={
                                isNewConversation && canEditDraft && hoveredResearchPrompt
                                  ? plainTextFromTemplate(hoveredResearchPrompt)
                                  : undefined
                              }
                              ariaLabel={t('Ask anything')}
                              allowedSkillIds={allowedSkillIds}
                              onSelectWslSetup={() => void handleWslSetupCommand()}
                              isHistoryBrowsing={isHistoryBrowsing}
                              historyStatus={historyStatus}
                              onNavigateHistory={(...args) => {
                                const changed = onNavigateHistory(...args)
                                if (changed) promptOptimization.edited()
                                return changed
                              }}
                              mentionPreviewContext={
                                activeSession
                                  ? {
                                      sessionId: activeSession.id,
                                      projectId: activeSession.projectId
                                    }
                                  : undefined
                              }
                              focusRequest={composerFocusKey}
                              restoreFocusRequest={composerRestoreFocusRequest}
                              caretRequest={ordinaryComposerBlocked ? undefined : caretRequest}
                            />
                          </div>

                          <div
                            data-composer-toolbar=""
                            className="relative flex flex-wrap items-center gap-1 has-[>[data-dictation-bar]]:[&>:not([data-dictation-bar])]:invisible"
                          >
                            {/* The + button opens a dropdown for attachments and session actions. */}
                            <DropdownMenu>
                              <>
                                <Tooltip>
                                  {/* Radix opens tooltips on focus as well as hover, and a dropdown
                                  close returns programmatic focus to the trigger — which would
                                  re-open the tooltip with the pointer elsewhere. Only real keyboard
                                  focus (":focus-visible") may open it (radix-ui/primitives#2248). */}
                                  <TooltipTrigger
                                    asChild
                                    onFocus={(event) => {
                                      if (!event.currentTarget.matches(':focus-visible')) {
                                        event.preventDefault()
                                      }
                                    }}
                                  >
                                    <DropdownMenuTrigger asChild>
                                      <button
                                        type="button"
                                        disabled={
                                          isUploadingAttachments ||
                                          (!canEditDraft && !activeBranchPlan && !activeSession)
                                        }
                                        className={composerIconButtonClassName}
                                        aria-label={
                                          activeBranchPlan
                                            ? t(
                                                'Add attachment, save as skill, view context window, view plan, or request review'
                                              )
                                            : t(
                                                'Add attachment, save as skill, view context window, or request review'
                                              )
                                        }
                                        data-testid="composer-plus-trigger"
                                      >
                                        <Plus
                                          className="size-4"
                                          strokeWidth={2}
                                          aria-hidden="true"
                                        />
                                      </button>
                                    </DropdownMenuTrigger>
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    {activeBranchPlan
                                      ? t(
                                          'Add attachment, save as skill, view context window, view plan, or request review'
                                        )
                                      : t(
                                          'Add attachment, save as skill, view context window, or request review'
                                        )}
                                  </TooltipContent>
                                </Tooltip>
                              </>
                              <DropdownMenuContent side="top" align="start" className="w-56">
                                <DropdownMenuLabel>{t('Files')}</DropdownMenuLabel>
                                <>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <DropdownMenuItem
                                        data-testid="menu-attach-files"
                                        disabled={!canEditDraft || isUploadingAttachments}
                                        onSelect={() => fileInputRef.current?.click()}
                                      >
                                        <FileText
                                          className="mr-2 size-4 text-text-300"
                                          aria-hidden="true"
                                        />
                                        <span className="flex-1">{t('Attach files')}</span>
                                        <CircleHelp
                                          className="size-3.5 text-text-300"
                                          aria-hidden="true"
                                        />
                                      </DropdownMenuItem>
                                    </TooltipTrigger>
                                    <TooltipContent
                                      side="right"
                                      className="max-w-[280px] px-3 py-2 leading-5 whitespace-normal"
                                      data-testid="attachment-limits"
                                    >
                                      {attachmentLimitsText(t)}
                                    </TooltipContent>
                                  </Tooltip>
                                </>
                                <div
                                  className={cn(
                                    'px-2 py-1.5 text-[11px] leading-4 text-text-300',
                                    canEditDraft && !isUploadingAttachments
                                      ? 'hidden [@media(pointer:coarse)]:block'
                                      : 'block'
                                  )}
                                  data-testid="attachment-limits-touch"
                                >
                                  {attachmentLimitsText(t)}
                                </div>
                                <ComposerYourFilesMenu
                                  onInsertFileReference={handleInsertFileReference}
                                />
                                <DropdownMenuSeparator />
                                {activeSession && activeBranchPlan ? (
                                  <>
                                    <DropdownMenuItem
                                      data-testid="menu-view-plan"
                                      onSelect={() => {
                                        usePreviewWorkbenchStore
                                          .getState()
                                          .upsertAndActivateItem(
                                            createSessionPlanPreviewItem(
                                              activeSession.id,
                                              activeSession.projectId,
                                              activeBranchPlan.artifactVersionId
                                            )
                                          )
                                      }}
                                    >
                                      <BookOpen
                                        className="mr-2 size-4 text-text-300"
                                        aria-hidden="true"
                                      />
                                      <span className="flex-1">{t('View plan')}</span>
                                      <span className="text-[11px] text-text-300">
                                        {activeBranchPlan.counts.completed}/
                                        {activeBranchPlan.counts.steps}
                                      </span>
                                    </DropdownMenuItem>
                                    <DropdownMenuSeparator />
                                  </>
                                ) : null}
                                <DropdownMenuLabel>{t('Conversation actions')}</DropdownMenuLabel>
                                <DropdownMenuItem
                                  data-testid="menu-request-review"
                                  disabled={!canEditDraft || isRequestReviewDisabled || isReviewing}
                                  aria-busy={isReviewing || undefined}
                                  onSelect={() => {
                                    if (canEditDraft && !isRequestReviewDisabled && !isReviewing) {
                                      onRequestReview()
                                    }
                                  }}
                                  className="items-center gap-2"
                                >
                                  {isReviewing ? (
                                    <Loader2
                                      className="size-4 shrink-0 animate-spin text-text-200 motion-reduce:animate-none"
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <ScanEye
                                      className="size-4 shrink-0 text-text-200"
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className="text-[13px] font-medium leading-5">
                                    {isReviewing ? t('Reviewing…') : t('Request review')}
                                  </span>
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <>
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <DropdownMenuItem
                                        data-testid="menu-save-as-skill"
                                        aria-disabled={isSaveAsSkillDisabled}
                                        aria-busy={isSavingAsSkill}
                                        onSelect={(event) => {
                                          if (isSaveAsSkillDisabled) {
                                            event.preventDefault()
                                            return
                                          }
                                          onSaveAsSkill()
                                        }}
                                        className={cn(
                                          'items-center gap-2',
                                          isSaveAsSkillDisabled && 'cursor-not-allowed opacity-50'
                                        )}
                                      >
                                        {isSavingAsSkill ? (
                                          <Loader2
                                            className="size-4 shrink-0 animate-spin text-text-200 motion-reduce:animate-none"
                                            strokeWidth={2}
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <BookMarked
                                            className="size-4 shrink-0 text-text-200"
                                            strokeWidth={2}
                                            aria-hidden="true"
                                          />
                                        )}
                                        <span className="text-[13px] font-medium leading-5">
                                          {isSavingAsSkill
                                            ? t('Saving as skill…')
                                            : t('Save as skill')}
                                        </span>
                                      </DropdownMenuItem>
                                    </TooltipTrigger>
                                    {saveAsSkillDisabledReason ? (
                                      <TooltipContent
                                        side="right"
                                        className="max-w-[280px] px-3 py-2 leading-5 whitespace-normal"
                                      >
                                        {saveAsSkillDisabledReason}
                                      </TooltipContent>
                                    ) : null}
                                  </Tooltip>
                                </>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  data-testid="menu-context-window"
                                  disabled={!activeSession}
                                  onSelect={() => {
                                    if (activeSession) setIsContextWindowOpen(true)
                                  }}
                                >
                                  <ChartNoAxesCombined
                                    className="mr-2 size-4 text-text-300"
                                    aria-hidden="true"
                                  />
                                  {t('Context window')}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                            {/* The native picker is hidden because the composer button carries the UI. */}
                            <input
                              ref={fileInputRef}
                              type="file"
                              multiple
                              className="hidden"
                              tabIndex={-1}
                              onChange={handleAttachmentInputChange}
                            />

                            <ComposerAgentControlsMenu
                              profile={permissionProfile}
                              profileState={permissionProfileState}
                              grants={permissionGrants}
                              autoReviewEnabled={autoReviewEnabled}
                              memoryEnabled={memoryEnabled}
                              delegationEnabled={delegationEnabled}
                              delegationPending={delegationPending}
                              delegationHasLiveAttempts={delegationHasLiveAttempts}
                              delegationDisabledReason={delegationDisabledReason}
                              memoryDisabledReason={memoryDisabledReason}
                              readOnly={
                                !canChangeAgentControls || activeSession?.isPending === true
                              }
                              autoReviewReadOnly={!canChangeAutoReview}
                              memoryReadOnly={!canChangeMemory}
                              delegationReadOnly={!canChangeDelegation}
                              permissionProfileReadOnly={!canChangePermissionProfile}
                              grantActionsReadOnly={false}
                              autoReviewDisabled={!canEditDraft}
                              enabledComputeHosts={enabledComputeHosts}
                              selectedComputeHosts={selectedComputeHosts}
                              onComputeHostEnabledChange={onComputeHostEnabledChange}
                              onComputeHostSelectedChange={onComputeHostSelectedChange}
                              onProfileChange={onPermissionProfileChange}
                              onAutoReviewChange={onAutoReviewToggle}
                              onMemoryChange={onMemoryToggle}
                              onDelegationChange={onDelegationToggle}
                              onRevokeGrant={onRevokePermissionGrant}
                              onClearGrants={onClearPermissionGrants}
                              showSpecialist={
                                // Show for new conversations when a change handler is provided,
                                // or for any existing session (so the user can always switch).
                                (!activeSession && onSpecialistChange !== undefined) ||
                                activeSession !== undefined
                              }
                              specialistId={specialistId}
                              specialistUnavailable={specialistUnavailable}
                              specialistReadOnly={!canChangeSpecialist}
                              onSpecialistChange={onSpecialistChange}
                              openRequest={agentControlsOpenRequest}
                              computeOpenRequest={computeControlsOpenRequest}
                            />

                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className={cn(composerIconButtonClassName, 'group/optimize')}
                                  aria-label={
                                    promptOptimization.pending
                                      ? t('Cancel optimization')
                                      : promptOptimization.canUndo
                                        ? t('Undo optimization')
                                        : t('Optimize question')
                                  }
                                  disabled={
                                    !promptOptimization.pending &&
                                    (!canEditLocalDraft ||
                                      (!promptOptimization.canUndo &&
                                        !promptOptimization.canOptimize))
                                  }
                                  onClick={() => {
                                    if (promptOptimization.pending) promptOptimization.cancel()
                                    else if (promptOptimization.canUndo) promptOptimization.undo()
                                    else void promptOptimization.optimize()
                                  }}
                                >
                                  {promptOptimization.pending ? (
                                    <>
                                      <Loader2
                                        className="size-4 animate-spin motion-reduce:animate-none group-hover/optimize:hidden group-focus-visible/optimize:hidden"
                                        strokeWidth={2}
                                        aria-hidden="true"
                                      />
                                      <Square
                                        className="hidden size-3 fill-current group-hover/optimize:block group-focus-visible/optimize:block"
                                        aria-hidden="true"
                                      />
                                    </>
                                  ) : promptOptimization.canUndo ? (
                                    <Undo2 className="size-4" strokeWidth={2} aria-hidden="true" />
                                  ) : (
                                    <WandSparkles
                                      className="size-4"
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                  )}
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent side="top" className="text-[11px]">
                                {promptOptimization.pending
                                  ? t('Cancel optimization')
                                  : promptOptimization.canUndo
                                    ? t('Undo optimization')
                                    : t('Optimize question')}
                              </TooltipContent>
                            </Tooltip>

                            <ComposerSpecialistPicker
                              selectedId={specialistId}
                              loadingLabel={
                                specialistSwitchInFlight
                                  ? t('Switching to {{target}}', {
                                      target:
                                        specialist.view.specialist.historyId === undefined
                                          ? t('Main Agent')
                                          : selectedSpecialist &&
                                              selectedSpecialist.kind !== 'reviewer'
                                            ? (selectedSpecialist.displayName ??
                                              selectedSpecialist.name)
                                            : t('Unavailable')
                                    })
                                  : undefined
                              }
                              readOnly={!canChangeSpecialist}
                              onChange={onSpecialistChange}
                            />

                            <ComposerComputeTargetIndicator
                              targetProviderIds={selectedComputeHosts}
                              onOpenTarget={() =>
                                setComputeControlsOpenRequest((request) => request + 1)
                              }
                              onOpenSettings={openSettingsToComputeHost}
                            />

                            {/* Compatibility indicator for an explicit user selection while a turn is
                            running. Approved SDK switches are represented by the durable lifecycle
                            row and never wait for another user message. */}
                            {specialistHasPendingSwitch ? (
                              <span
                                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 text-[11px] italic text-status-info-foreground dark:text-status-info-dark-foreground"
                                data-testid="specialist-pending-switch-chip"
                                aria-label={t('Specialist switch pending')}
                              >
                                {t('Switching in this turn')}
                              </span>
                            ) : null}

                            <div className="ms-auto" />

                            {/* Context-window usage for the active session (renders nothing when the
                            framework doesn't report usage). Sits with the model it pertains to. */}
                            <ComposerContextUsage
                              contextUsage={contextUsage}
                              canCompact={canCompactContext}
                              compacting={activeSession?.compacting === true}
                              compactDisabledReason={compactContextDisabledReason}
                              onCompact={onCompactContext}
                            />

                            {/* Reserve the icon width when wrapping; grow only as wide as the picker. */}
                            <div className="flex min-w-0 max-w-max flex-[1_1_2rem] justify-end empty:hidden">
                              <ComposerModelPicker
                                configuration={modelConfiguration}
                                unavailable={modelUnavailable}
                                includeAllClaudeSubscriptions={activeSession !== undefined}
                                onChange={changeModelConfiguration}
                              />
                            </div>

                            {canEditLocalDraft &&
                              (isDesktopRenderer() || supportsBrowserDictation()) &&
                              window.api.localModels?.transcribe && (
                                <LiveComposerDictation
                                  key={dictationScope}
                                  target={dictationTarget}
                                  editor={dictationEditor}
                                  subscribeDoc={subscribeComposerDoc}
                                  getDoc={getComposerDoc}
                                  onBusyChange={setDictating}
                                />
                              )}

                            <Popover
                              open={specialistUnavailableOpen}
                              onOpenChange={(open) => {
                                if (!open) setSpecialistNoticeTarget(undefined)
                              }}
                            >
                              {rootTurnBusy ? (
                                // A sendable draft replaces Stop with queue submission without starting another turn.
                                // Detached children can outlive a wait=false Main turn, so their durable
                                // running aggregate keeps the same root cascade reachable after Main settles.
                                // During a fix loop the main agent may be idle (the reviewer-review sub-phase runs
                                // in a separate ACP session), so fixLoopActive keeps the cancel affordance
                                // reachable across the whole loop, not just the agent-fix running turn.
                                <SplitButton>
                                  <SplitButtonGroup
                                    data-testid="composer-running-control-slot"
                                    className={cn(
                                      'flex w-16 shrink-0 justify-end [@media(pointer:coarse)]:mx-3',
                                      canQueueMessage ? 'bg-primary' : 'bg-bg-200'
                                    )}
                                  >
                                    <PopoverAnchor asChild>
                                      <SplitButtonPrimary
                                        variant="ghost"
                                        size="icon"
                                        ref={sendButtonRef}
                                        type="button"
                                        onClick={canQueueMessage ? handleSubmit : handleStop}
                                        disabled={isStopping}
                                        data-testid={
                                          canQueueMessage ? 'composer-queue-submit' : undefined
                                        }
                                        className={cn(
                                          composerCancelButtonClassName,
                                          canQueueMessage &&
                                            'bg-primary text-primary-foreground hover:bg-primary/90'
                                        )}
                                        aria-label={
                                          canQueueMessage
                                            ? t('Add message to queue')
                                            : isStopping
                                              ? t('Stopping run and subagents')
                                              : t('Cancel run')
                                        }
                                      >
                                        {canQueueMessage ? (
                                          <ArrowUp
                                            className="size-4"
                                            strokeWidth={2.2}
                                            aria-hidden="true"
                                          />
                                        ) : isStopping ? (
                                          <Loader2
                                            className="size-3.5 animate-spin"
                                            strokeWidth={2.2}
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <Square
                                            className="size-3.5"
                                            strokeWidth={2.2}
                                            aria-hidden="true"
                                          />
                                        )}
                                      </SplitButtonPrimary>
                                    </PopoverAnchor>

                                    <>
                                      <Tooltip>
                                        <TooltipTrigger
                                          asChild
                                          onFocus={(event) => {
                                            if (
                                              !(event.target instanceof Element) ||
                                              !event.target.matches(':focus-visible')
                                            ) {
                                              event.preventDefault()
                                            }
                                          }}
                                        >
                                          <span className="inline-flex">
                                            <SplitButtonTrigger
                                              variant="ghost"
                                              size="icon"
                                              type="button"
                                              className={cn(
                                                composerIconButtonClassName,
                                                canQueueMessage &&
                                                  'text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground'
                                              )}
                                              disabled={
                                                !canQueueMessage &&
                                                !canOpenSideChat &&
                                                !canStartSideChat &&
                                                !canRetrySideChatHydration
                                              }
                                              aria-label={t('More send options')}
                                              data-testid="running-side-chat-menu-trigger"
                                            >
                                              <ChevronDown
                                                className="size-3.5"
                                                aria-hidden="true"
                                              />
                                            </SplitButtonTrigger>
                                          </span>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                          {canQueueMessage
                                            ? t('More send options')
                                            : (sideChatDisabledReason ?? t('More send options'))}
                                        </TooltipContent>
                                      </Tooltip>
                                    </>
                                  </SplitButtonGroup>
                                  <SplitButtonContent side="top" align="end" className="w-64">
                                    {canQueueMessage ? (
                                      <DropdownMenuItem
                                        onSelect={handleStop}
                                        aria-label={t('Cancel run')}
                                        className="whitespace-nowrap [@media(pointer:coarse)]:min-h-11"
                                      >
                                        <Square
                                          className="mr-2 size-4 text-text-300"
                                          aria-hidden="true"
                                        />
                                        {t('Cancel run')}
                                      </DropdownMenuItem>
                                    ) : null}
                                    {sideChatMenuItems}
                                  </SplitButtonContent>
                                </SplitButton>
                              ) : (
                                <>
                                  <SplitButton>
                                    <SplitButtonGroup
                                      role="group"
                                      aria-label={t('Send message options')}
                                      className={cn(
                                        'flex rounded-md [@media(pointer:coarse)]:mx-3',
                                        specialistSwitchInFlight
                                          ? 'bg-bg-300 text-text-300'
                                          : 'bg-primary text-primary-foreground',
                                        !specialistSwitchInFlight &&
                                          !effectiveCanSend &&
                                          !canOpenSendOptions &&
                                          'opacity-50'
                                      )}
                                    >
                                      <Tooltip open={specialistUnavailableOpen ? false : undefined}>
                                        <TooltipTrigger asChild>
                                          <PopoverAnchor asChild>
                                            <SplitButtonPrimary
                                              ref={sendButtonRef}
                                              type="button"
                                              variant="ghost"
                                              size="icon"
                                              onClick={handleSubmit}
                                              disabled={!effectiveCanSend}
                                              className={cn(
                                                composerSplitSendPrimaryButtonClassName,
                                                specialistSwitchInFlight && 'text-text-300',
                                                canOpenSendOptions && 'disabled:opacity-50'
                                              )}
                                              aria-label={t('Send message')}
                                            >
                                              <ArrowUp
                                                className="size-4"
                                                strokeWidth={2.2}
                                                aria-hidden="true"
                                              />
                                            </SplitButtonPrimary>
                                          </PopoverAnchor>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                          {t('Send message')}
                                        </TooltipContent>
                                      </Tooltip>

                                      <Tooltip>
                                        {/* Same focus guard as the + trigger: a dropdown close returns
                                      programmatic focus, which must not re-open the tooltip. */}
                                        <TooltipTrigger
                                          asChild
                                          onFocus={(event) => {
                                            if (!event.currentTarget.matches(':focus-visible')) {
                                              event.preventDefault()
                                            }
                                          }}
                                        >
                                          <SplitButtonTrigger
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            disabled={!canOpenSendOptions}
                                            className={cn(
                                              composerSplitSendMenuButtonClassName,
                                              specialistSwitchInFlight &&
                                                'text-text-300 after:bg-text-300/20',
                                              effectiveCanSend && 'disabled:opacity-50'
                                            )}
                                            aria-label={t('More send options')}
                                            aria-haspopup="menu"
                                            data-testid="branch-send-menu-trigger"
                                          >
                                            <ChevronDown
                                              className="size-3.5"
                                              strokeWidth={2.2}
                                              aria-hidden="true"
                                            />
                                          </SplitButtonTrigger>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                          {t('More send options')}
                                        </TooltipContent>
                                      </Tooltip>
                                    </SplitButtonGroup>
                                    <SplitButtonContent side="top" align="end" className="w-56">
                                      <DropdownMenuItem
                                        data-testid="menu-plan-first"
                                        disabled={!canPlanFirst}
                                        onSelect={handlePlanFirst}
                                        className="whitespace-nowrap [@media(pointer:coarse)]:min-h-11"
                                      >
                                        <ListChecks
                                          className="mr-2 size-4 text-text-300"
                                          aria-hidden="true"
                                        />
                                        {t('Plan first')}
                                      </DropdownMenuItem>
                                      {sideChatMenuItems}
                                      <DropdownMenuItem
                                        data-testid="menu-branch-in-new-session"
                                        disabled={
                                          !effectiveCanSend ||
                                          !onBranchInNewSession ||
                                          !canBranchInNewSession
                                        }
                                        onSelect={handleBranchInNewSession}
                                        className="whitespace-nowrap [@media(pointer:coarse)]:min-h-11"
                                      >
                                        <GitBranch
                                          className="mr-2 size-4 text-text-300"
                                          aria-hidden="true"
                                        />
                                        {t('Branch in new session')}
                                      </DropdownMenuItem>
                                    </SplitButtonContent>
                                  </SplitButton>
                                </>
                              )}
                              <PopoverPanel
                                side="top"
                                align="end"
                                sideOffset={18}
                                collisionPadding={16}
                                className="w-80 max-w-[calc(100vw-2rem)]"
                                aria-label={t('This Specialist is no longer available')}
                                footer={
                                  <Button
                                    type="button"
                                    size="xs"
                                    className="h-auto min-h-6 max-w-full whitespace-normal focus-visible:transition-none"
                                    onClick={() => {
                                      setSpecialistNoticeTarget(undefined)
                                      setAgentControlsOpenRequest((request) => request + 1)
                                    }}
                                  >
                                    {t('Choose Specialist')}
                                  </Button>
                                }
                                onOpenAutoFocus={(event) => event.preventDefault()}
                                onCloseAutoFocus={(event) => event.preventDefault()}
                                onInteractOutside={(event) => {
                                  if (sendButtonRef.current?.contains(event.target as Node)) {
                                    event.preventDefault()
                                  }
                                }}
                                onPointerEnter={() => setSpecialistNoticePointerPaused(true)}
                                onPointerLeave={() => setSpecialistNoticePointerPaused(false)}
                                onFocusCapture={() => setSpecialistNoticeFocusPaused(true)}
                                onBlurCapture={(event) => {
                                  if (
                                    !event.currentTarget.contains(
                                      event.relatedTarget as Node | null
                                    )
                                  ) {
                                    setSpecialistNoticeFocusPaused(false)
                                  }
                                }}
                              >
                                <SpecialistUnavailableNotice
                                  onDismiss={() => setSpecialistNoticeTarget(undefined)}
                                />
                              </PopoverPanel>
                            </Popover>
                            {hasRunningSubagents && !rootTurnBusy ? (
                              <>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      type="button"
                                      onClick={handleStopSubagents}
                                      disabled={isStopping}
                                      className={composerCancelButtonClassName}
                                      aria-label={
                                        isStopping ? t('Stopping subagents') : t('Stop subagents')
                                      }
                                    >
                                      {isStopping ? (
                                        <Loader2
                                          className="size-3.5 animate-spin"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Square
                                          className="size-3.5"
                                          strokeWidth={2.2}
                                          aria-hidden="true"
                                        />
                                      )}
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    {isStopping ? t('Stopping subagents') : t('Stop subagents')}
                                  </TooltipContent>
                                </Tooltip>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </form>
                    )}
                  </TooltipProvider>
                </div>
              </div>
              {isNewConversation &&
              sessionImport?.canImport &&
              sessionImport.projectId &&
              sessionPackageImportAvailable() ? (
                <SessionPackageEntryRow projectId={sessionImport.projectId} compact />
              ) : null}
            </div>
          </div>
        </ComposerDock>

        {/* Remount on each open so editable report state resets, then stay mounted for Radix's exit. */}
        <ReportErrorDialog
          key={reportDialogEpoch}
          open={isReportOpen}
          error={reportSnapshot?.error ?? resolvedRunError}
          subject={
            reportSnapshot?.subject ?? {
              agentFrameworkId: activeSession?.agentFrameworkId,
              agentBackendId: activeSession?.agentBackendId,
              model: activeSession?.agentModel
            }
          }
          onClose={() => {
            setIsReportOpen(false)
            setReportSnapshot(undefined)
          }}
        />
        <ContextWindowDialog
          open={isContextWindowOpen}
          session={activeSession}
          contextUsage={contextUsage}
          onOpenChange={setIsContextWindowOpen}
        />
      </ProjectPackageDropZone>
    </>
  )
}

export { ConversationPanel }
