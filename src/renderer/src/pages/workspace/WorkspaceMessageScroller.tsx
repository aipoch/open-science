import { pastedSessionKey } from '../../../../shared/session-secrets'
import { ScheduleMessageCards, SessionScheduleBanner } from './schedules/ScheduleMessageCard'
import { ImageToolPreviewContext } from './image-tool-preview-context'
import { LiteratureCandidateSessionContext } from './literature-candidate-session-context'
import { Alert } from '@/components/ui/alert'
import { cn } from '@/lib/utils'
import { flushSync } from 'react-dom'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller
} from '@/components/ui/message-scroller'
import { useDesktopRuntimeRecoveryStore } from '@/stores/desktop-runtime-recovery-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import {
  createProjectMarketplacePreviewItem,
  createSessionReviewerPreviewItem,
  createSessionSubagentsPreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  selectProjectSessionReviewLoadError,
  selectProjectSessionReviews,
  selectReviewRunsForMessage,
  useReviewStore
} from '@/stores/review-store'
import {
  useSearchMessageFocusStore,
  type SearchMessageFocus
} from '@/stores/search-message-focus-store'
import { useSessionStore } from '@/stores/session-store'
import type { ChatMessage, ChatSession } from '@/stores/session-store-contract'
import { ArrowDownIcon, ChevronRight } from 'lucide-react'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { findMessageTarget } from './workspace-run-marks'

import { CompletedJobCard } from '@/components/CompletedJobCard'
import { JobDetailModal } from '@/components/JobDetailModal'
import { extractJobIdFromActivity } from '@/components/job-binding-utils'
import { MessageScrollerItem } from '@/components/ui/message-scroller'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import type { JobSummary } from '../../../../shared/compute'
import {
  resolveActiveConversationActivities,
  resolveActiveConversationMessages
} from '../../../../shared/conversation-graph'
import { resolveLocalPath } from '../../../../shared/local-fs'
import { resolveProjectId } from '../../../../shared/project-scope'
import { getAgentLoadingPhase } from './agent-loading-message'
import {
  createPreviewFileItemFromArtifact,
  createPreviewFileItemFromLocal,
  createPreviewFileItemFromMention,
  createPreviewFileItemFromUpload
} from './preview-file-item'
import { createPreviewRequestScope } from '@/lib/preview-file-reader'

import { ReviewerCard } from '@/components/ReviewerCard'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSessionJobHydration } from '@/lib/compute/useSessionJobHydration'
import { useSessionJobStore } from '@/stores/session-job-store'
import type { PendingElicitationRequest } from '../../../../shared/acp'
import type {
  Annotation,
  SessionTextAnnotationItemType,
  TextAnnotation
} from '../../../../shared/annotation-contract'
import type { AnnotationValidationError } from '../../../../shared/annotations'
import type { HandoffLifecycleEventSource } from '../../../../shared/handoff-lifecycle'
import type { CompletionHandoffCommand } from '../../../../shared/specialist'
import type { NotebookSessionReference } from '../../../../shared/notebook'
import type { GoToTranscriptIntent, ReviewWithChecks } from '../../../../shared/reviewer'
import { isHumanUserMessage, latestTurnAnchor } from '../../../../shared/session-persistence'
import type { WorkspaceMessageSendRecovery } from '@/lib/acp/useWorkspaceAgentRuntime'
import { sessionUsageMessages } from '../../../../shared/session-usage'
import { EmptyConversationBanner } from './EmptyConversationBanner'
import { HandoffLifecycleStatus } from './HandoffLifecycleStatus'
import { HistoricalTurnOutcome, type TurnOutcomeActions } from './TurnOutcomeNotice'
import { WorkspaceActivityGroup } from './WorkspaceActivityGroup'
import { WorkspaceCollapsibleAnimationProvider } from './WorkspaceCollapsiblePanel'
import { WorkspaceAgentLoadingRow } from './WorkspaceAgentLoadingRow'
import { createMessageFileReferenceResolver } from './message-working-files'
import { useWorkspaceArtifactVisibility, type MessageArtifact } from './WorkspaceArtifactVisibility'
import { WorkspaceContextCompactionActivityRow } from './WorkspaceContextCompactionActivityRow'
import { WorkspaceElicitationCard } from './WorkspaceElicitationCard'
import type {
  ArtifactMentionPart,
  EditAnnotationTarget,
  LibraryMentionScopeRequest
} from './WorkspaceMessageItem'
import { WorkspaceAssistantTurnCompletion, WorkspaceMessageItem } from './WorkspaceMessageItem'
import { WorkspacePlanActivityRecord } from './WorkspacePlanActivityRecord'
import { WorkspaceRunMarks } from './WorkspaceRunMarks'
import { WorkspaceSessionConfigChangeRow } from './WorkspaceSessionConfigChangeRow'
import { WorkspaceSubagentMessageRow } from './WorkspaceSubagentMessageRow'
import type { AnnotationPort } from './annotations/annotation-port'
import {
  subscribeAnnotationRevealPreparation,
  subscribeBookmarkRevealPreparation
} from './annotations/annotation-reveal'
import { parseGeneratePlanDocument } from './generate-plan-activity-projection'
import { useNotebookRunsById } from './use-notebook-runs-by-id'
import { useTranscriptWindow } from './use-transcript-window'
import { SessionHistoryLoadButton } from './SessionHistoryLoadButton'
import { ensureSessionContentLoaded } from '@/lib/session-persistence/session-history'
import { useHandoffLifecycleEvents } from './useHandoffLifecycleEvents'
import { speechAnswerAvailable } from '@/lib/session-package-capabilities'
import { useAnswerSpeech } from './use-answer-speech'
import {
  createConversationItems,
  hidesBehindPresentationBarrier
} from './workspace-conversation-items'
import {
  createWorkspaceConversationTimeline,
  resolveCollapsibleTurnProcesses,
  resolveForkBoundaryItemId
} from './workspace-conversation-timeline'
import type { SendEditedMessage } from './workspace-edited-message'
import { useWorkspaceMessageEditState } from './workspace-message-edit-state-context'
import { setWorkspacePresentationRevealing } from './workspace-presentation-revealing'
import { hasTerminalNotebookReceipt, isNotebookExecutionActivity } from './tool-execution-phase'
import { getNotebookRunIdFromActivity } from './workspace-tool-activity-details'
import type { ActivityExpansionOverrides } from './workspace-tool-activity-groups'
import {
  registerWindowFindParticipant,
  resolveWindowFindMatches,
  type WindowFindParticipantHandle,
  type WindowFindParticipantHandlers
} from './workspace-window-find'

import { TranscriptEndSync, MessageScrollerFollowIntent } from './use-transcript-window'

type WorkspaceMessageScrollerProps = {
  activeSession: ChatSession | undefined
  autoScroll?: boolean
  onScrollFollowingChange?: (following: boolean) => void
  scrollIntentActive?: boolean
  credentialPending?: boolean
  visiblePermissionPending?: boolean
  isResumingSession?: boolean
  sendPreparing?: boolean
  notebookReference?: NotebookSessionReference
  onSendEditedMessage: SendEditedMessage
  onStartResearch?: (prompt: string) => void
  researchTitle?: string
  // Gates the .science import entry on the empty state.
  sessionImport?: { projectId: string; canImport: boolean }
  onOpenLibraryMention?: (scope: LibraryMentionScopeRequest) => void
  optimisticMessage?: ChatMessage
  messageSendRecoveries?: ReadonlyMap<string, WorkspaceMessageSendRecovery>
  hasRetainedSendPreparation?: boolean
  messageSendActions?: {
    retryDisabled: boolean
    onRetry: (messageId: string) => Promise<void> | undefined
    onReportError: (error: string) => void
  }
  annotations?: readonly Annotation[]
  onAddAnnotation?: (annotation: TextAnnotation) => AnnotationValidationError | undefined
  onRemoveAnnotation?: (id: string) => void
  onUpdateAnnotationNote?: (id: string, note: string) => AnnotationValidationError | undefined
  onAnnotationError?: (error: AnnotationValidationError) => void
  canBranchInNewSession?: boolean
  onBranchInNewSession?: (messageId: string) => void
  forkSourceContent?: ReactNode
  trailingContent?: ReactNode
  pendingElicitations?: PendingElicitationRequest[]
  pendingElicitationControl?: { activityId: string; onReveal: () => void }
  // Events are read-only projections; retry sends an intent that main validates against its state.
  handoffLifecycleSource?: HandoffLifecycleEventSource
  onRetryHandoff?: (request: CompletionHandoffCommand) => Promise<unknown>
  onCancelHandoff?: (request: CompletionHandoffCommand) => Promise<void>
  // Opt-in (main panel only): report smooth-streaming reveal activity so the workspace
  // message queue can hold queued sends until the transcript finishes presenting.
  reportPresentationRevealing?: boolean
  turnOutcomeActions?: TurnOutcomeActions
}

type TerminalAnnouncement = {
  messageId: string
  status: 'complete' | 'error'
}

type TerminalMessageSnapshot = {
  scopeId: string | undefined
  statuses: Map<string, ChatMessage['status']>
}

type SessionScopedActivityGroupState = {
  sessionId: string | undefined
  groupIds: Set<string>
}

type SessionScopedActivityExpansionState = {
  sessionId: string | undefined
  overrides: ActivityExpansionOverrides
}

type SessionItemRevealRequest = Readonly<{
  requestId: number
  itemId: string
  itemType: SessionTextAnnotationItemType
  sectionId?: string
}>

type SessionScopedNearViewportNotebookRunState = {
  sessionId: string | undefined
  runIds: Set<string>
}

const EMPTY_ACTIVITY_EXPANSION_OVERRIDES: ActivityExpansionOverrides = {}
const EMPTY_NOTEBOOK_RUN_IDS: ReadonlySet<string> = new Set()
const EMPTY_ANNOTATIONS: readonly Annotation[] = []
const EMPTY_FILE_REFERENCES: MessageArtifact[] = []
const EMPTY_TEXT_ANNOTATIONS: readonly TextAnnotation[] = []

// Extra hold after the paced reveal drains, so a queued message dispatches into a settled
// transcript instead of the same moment as the final reveal frame.
const PRESENTATION_SETTLE_MS = 500

type SessionScopedMessagePresentationState = {
  scopeId: string | undefined
  messageIds: Set<string>
}

type VisibleMessageSnapshot = {
  scopeId: string | undefined
  messageIds: Set<string>
}

type QueryScrollAnchor = {
  scopeId: string | undefined
  atBottom: boolean
  messageId?: string
  offset: number
}

const captureViewportScrollAnchor = (
  scopeId: string | undefined,
  viewport: HTMLElement | null
): QueryScrollAnchor | undefined => {
  if (!viewport) return undefined
  if (
    viewport.scrollHeight > viewport.clientHeight &&
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 0.5
  ) {
    return { scopeId, atBottom: true, offset: 0 }
  }
  const viewportTop = viewport.getBoundingClientRect().top
  for (const row of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom <= viewportTop) continue
    const messageId = row.dataset.messageId
    if (!messageId) continue
    return { scopeId, atBottom: false, messageId, offset: rect.top - viewportTop }
  }
  return undefined
}

const restoreViewportScrollAnchor = (
  viewport: HTMLElement | null,
  anchor: QueryScrollAnchor
): void => {
  if (!viewport) return
  let nextTop: number | undefined
  if (anchor.atBottom) {
    if (viewport.scrollHeight > viewport.clientHeight) {
      nextTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    }
  } else if (anchor.messageId) {
    for (const row of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
      if (row.dataset.messageId !== anchor.messageId) continue
      nextTop = Math.max(
        0,
        viewport.scrollTop +
          row.getBoundingClientRect().top -
          viewport.getBoundingClientRect().top -
          anchor.offset
      )
      break
    }
  }
  if (nextTop !== undefined && Math.abs(nextTop - viewport.scrollTop) > 0.5) {
    if (typeof viewport.scrollTo === 'function')
      viewport.scrollTo({ top: nextTop, behavior: 'auto' })
    else viewport.scrollTop = nextTop
  }
}

const findVisibleMatchInViewport = (
  viewport: HTMLElement | null,
  query: string
): { node: Text; offset: number } | undefined => {
  if (!viewport || query.length === 0) return undefined
  const ownerDocument = viewport.ownerDocument
  const needle = query.toLocaleLowerCase()
  const viewportRect = viewport.getBoundingClientRect()
  const hasLayoutGeometry = viewportRect.height > 0
  const messageRows = Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]'))
  const candidates =
    messageRows.length > 0
      ? hasLayoutGeometry
        ? messageRows.filter((row) => {
            const rect = row.getBoundingClientRect()
            return (
              rect.height > 0 && rect.bottom > viewportRect.top && rect.top < viewportRect.bottom
            )
          })
        : messageRows
      : [viewport]

  let partialFallback: { node: Text; offset: number } | undefined
  for (const container of candidates) {
    const walker = ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      const textNode = current as Text
      current = walker.nextNode()
      const text = textNode.nodeValue
      if (!text || textNode.parentElement?.closest('.sr-only')) continue
      const lowerText = text.toLocaleLowerCase()
      let searchFrom = 0
      while (searchFrom <= lowerText.length - needle.length) {
        const offset = lowerText.indexOf(needle, searchFrom)
        if (offset < 0) break
        searchFrom = offset + Math.max(1, needle.length)
        if (!hasLayoutGeometry) return { node: textNode, offset }
        const range = ownerDocument.createRange()
        range.setStart(textNode, offset)
        range.setEnd(textNode, offset + query.length)
        const rect = range.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        if (rect.top >= viewportRect.top && rect.bottom <= viewportRect.bottom) {
          return { node: textNode, offset }
        }
        if (!partialFallback && rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
          partialFallback = { node: textNode, offset }
        }
      }
    }
  }
  return partialFallback
}

type FindRefreshTarget = { kind: 'turn' | 'group' | 'row'; id: string }

const expandedTargetContainsQuery = (
  viewport: HTMLElement | null,
  target: FindRefreshTarget,
  query: string,
  turnProcesses: ReadonlyMap<string, { promptMessageId: string; itemIds: readonly string[] }>
): boolean => {
  if (!viewport || query.length === 0) return false
  const needle = query.toLocaleLowerCase()
  if (target.kind === 'row') {
    const sanitizedId = target.id.replace(/[^A-Za-z0-9_-]/gu, '_') || 'row'
    const panel = viewport.ownerDocument.getElementById(`tool-details-${sanitizedId}`)
    if (panel) return Boolean(panel.textContent?.toLocaleLowerCase().includes(needle))
    return Array.from(
      viewport.querySelectorAll<HTMLElement>('[data-testid="manage-packages-details"]')
    ).some((el) => Boolean(el.textContent?.toLocaleLowerCase().includes(needle)))
  }
  if (target.kind === 'group') {
    const row = Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (el) => el.dataset.messageId === target.id
    )
    const groupEl = row?.querySelector<HTMLElement>('[data-testid="tool-group"]')
    if (!groupEl) return false
    return Array.from(groupEl.children).some(
      (child) =>
        child.getAttribute('data-testid') !== 'tool-group-header' &&
        Boolean(child.textContent?.toLocaleLowerCase().includes(needle))
    )
  }
  let itemIds: ReadonlySet<string> | undefined
  for (const process of turnProcesses.values()) {
    if (process.promptMessageId === target.id) {
      itemIds = new Set(process.itemIds)
      break
    }
  }
  if (!itemIds) return false
  return Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]')).some(
    (el) =>
      el.dataset.messageId !== undefined &&
      itemIds.has(el.dataset.messageId) &&
      Boolean(el.textContent?.toLocaleLowerCase().includes(needle))
  )
}

const VisibleMessageSnapshotCommit = ({
  scopeId,
  messageIdsKey,
  onCommit
}: {
  scopeId: string | undefined
  messageIdsKey: string
  onCommit: (scopeId: string | undefined, messageIds: Set<string>) => void
}): null => {
  useLayoutEffect(() => {
    onCommit(scopeId, new Set(JSON.parse(messageIdsKey)))
  }, [messageIdsKey, onCommit, scopeId])
  return null
}

const AnnotationMessageReveal = ({ target }: { target?: { messageId: string } }): null => {
  const { scrollToMessage } = useMessageScroller()
  useLayoutEffect(() => {
    if (target) scrollToMessage(target.messageId, { align: 'center', behavior: 'instant' })
  }, [target, scrollToMessage])
  return null
}

const SearchMessageReveal = ({
  target,
  viewport,
  onRevealed
}: {
  target?: SearchMessageFocus
  viewport: HTMLDivElement | null
  onRevealed: () => void
}): null => {
  const { scrollToMessage } = useMessageScroller()
  useEffect(() => {
    if (!target || !viewport || !findMessageTarget(viewport, target.messageId)) return
    const frame = requestAnimationFrame(() => {
      if (!scrollToMessage(target.messageId, { align: 'center', behavior: 'instant' })) return
      const element = findMessageTarget(viewport, target.messageId)
      if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        element?.animate?.(
          [{ backgroundColor: 'var(--bg-200)' }, { backgroundColor: 'transparent' }],
          { duration: 1800 }
        )
      }
      // Save the explicit position before consuming focus causes another layout pass.
      // The browser's scroll event can arrive after transcript window restoration.
      onRevealed()
      useSearchMessageFocusStore.getState().consume(target)
    })
    return () => cancelAnimationFrame(frame)
  }, [target, viewport, scrollToMessage, onRevealed])
  return null
}

type MessageUploadAttachment = NonNullable<ChatSession['messages'][number]['uploads']>[number]
type ConversationMessageNode = NonNullable<ChatSession['conversationGraph']>['messages'][number]
const SCROLL_TO_FIRST_MESSAGE_MIN_USER_TURNS = 2
const SCROLL_TO_FIRST_MESSAGE_MIN_HEIGHT_VIEWPORTS = 2
const SCROLL_TO_FIRST_MESSAGE_MIN_PROGRESS = 0.1
const SCROLL_TO_FIRST_MESSAGE_MIN_DISTANCE_VIEWPORTS = 1
const SCROLL_TO_FIRST_MESSAGE_IDLE_TIMEOUT_MS = 3000
// How long a "no longer available" mention notice stays visible before auto-dismissing.
const MENTION_NOTICE_TIMEOUT_MS = 3000

const structurallyMatches = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

// The Plan tool call can outlive the durable artifact it created while waiting for review. Attribute
// that artifact to exactly one generation call so a timeout/restart cannot rewrite success as failure,
// while a later retry from the same Conversation Turn remains independent.
const findDurablePlanOwnerActivityId = (
  session: ChatSession | undefined,
  conversationItems: ReturnType<typeof createConversationItems>
): string | undefined => {
  const projection = session?.activePlanProjection
  const plan = projection ?? session?.runtimeContext?.plan
  const originatingPromptMessageId = plan?.originatingPromptMessageId
  if (!session || !plan || !originatingPromptMessageId) return undefined

  const projectedDocument =
    projection?.artifactId === plan.artifactId &&
    projection.artifactVersionId === plan.artifactVersionId &&
    projection.artifactChecksum === plan.artifactChecksum
      ? projection.document
      : undefined
  const materializedAt = plan.materializedAt ?? projection?.materializedAt
  if (materializedAt === undefined && !projectedDocument) return undefined

  const planActivities = conversationItems.flatMap((item) =>
    item.type === 'plan-activity' ? [item.activity] : []
  )
  const graph = session.conversationGraph
  if (session.runtimeTranscriptOwner === 'main' && !graph) return undefined
  const visibleActivityIds = graph
    ? new Set(resolveActiveConversationActivities(graph).activities.map(({ id }) => id))
    : undefined
  const activePrompt = graph
    ? resolveActiveConversationMessages(graph).find(
        (message) => message.id === originatingPromptMessageId && message.role === 'user'
      )
    : undefined
  const candidates = planActivities.filter((activity) => {
    const document = parseGeneratePlanDocument(activity.rawInput)
    let promptMessageId = activity.promptMessageId
    if (graph) {
      // Main's flat presentation intentionally omits graph identities. Recover ownership only
      // from the exact visible graph activity, never from the nearest prompt or Plan alone.
      const matches = graph.activities.filter((candidate) => candidate.id === activity.id)
      const canonical = matches.length === 1 ? matches[0] : undefined
      const canonicalDocument = canonical && parseGeneratePlanDocument(canonical.rawInput)
      if (
        !canonical ||
        !activePrompt ||
        !visibleActivityIds?.has(activity.id) ||
        planActivities.filter((candidate) => candidate.id === activity.id).length !== 1 ||
        canonical.agentFrameId !== activePrompt.agentFrameId ||
        !graph.branches.some(
          (branch) =>
            branch.id === canonical.messageBranchId &&
            branch.agentFrameId === canonical.agentFrameId
        ) ||
        !graph.runtimeSegments.some(
          (segment) =>
            segment.id === canonical.runtimeSegmentId &&
            segment.agentFrameId === canonical.agentFrameId
        ) ||
        (promptMessageId !== undefined && promptMessageId !== canonical.promptMessageId) ||
        activity.providerToolName !== canonical.providerToolName ||
        activity.title !== canonical.title ||
        activity.createdAt !== canonical.createdAt ||
        activity.sortIndex !== canonical.sortIndex ||
        !document ||
        !canonicalDocument ||
        !structurallyMatches(document, canonicalDocument)
      ) {
        return false
      }
      promptMessageId = canonical.promptMessageId
    }
    return Boolean(
      promptMessageId === originatingPromptMessageId &&
      (materializedAt === undefined || activity.createdAt <= materializedAt) &&
      document &&
      (!projectedDocument || structurallyMatches(document, projectedDocument))
    )
  })

  const ordered = candidates.sort(
    (left, right) =>
      left.createdAt - right.createdAt ||
      left.sortIndex - right.sortIndex ||
      left.id.localeCompare(right.id)
  )
  // New Plans persist an exact materialization boundary. Legacy projections without it remain
  // fail-closed unless a single matching call makes ownership unambiguous.
  if (materializedAt === undefined) return ordered.length === 1 ? ordered[0]?.id : undefined
  return ordered.at(-1)?.id
}

// Sends an app-managed generated file to the preview workbench instead of opening it locally.
const previewArtifact = (
  artifact: MessageArtifact,
  sessionId: string,
  projectId?: string
): void => {
  const previewItem = createPreviewFileItemFromArtifact(
    artifact,
    artifact.resolvedSessionId ?? sessionId,
    artifact.resolvedProjectId ?? projectId
  )

  // Generated files keep their artifact id so repeated clicks refresh the existing preview tab.
  if (previewItem) usePreviewWorkbenchStore.getState().upsertAndActivateItem(previewItem)
}

// Opens an artifact-backed Markdown image in the existing transient file-preview dialog.
const previewArtifactModal = (
  artifact: MessageArtifact,
  sessionId: string,
  projectId?: string
): void => {
  const previewItem = createPreviewFileItemFromArtifact(
    artifact,
    artifact.resolvedSessionId ?? sessionId,
    artifact.resolvedProjectId ?? projectId
  )

  if (previewItem) usePreviewWorkbenchStore.getState().openFileDialog(previewItem)
}

// Sends an app-managed uploaded file to the preview workbench.
const previewUploadAttachment = (
  attachment: MessageUploadAttachment,
  sessionId: string,
  projectId?: string
): void => {
  // Upload ids are namespaced away from artifact ids while preserving one tab per uploaded file.
  usePreviewWorkbenchStore
    .getState()
    .upsertAndActivateItem(createPreviewFileItemFromUpload(attachment, sessionId, projectId))
}

// Opens the Session reviewer panel in the preview workbench, positioned at the finding's locator.
const openSessionReviewer = (sessionId: string, intent: GoToTranscriptIntent): void => {
  usePreviewWorkbenchStore.getState().upsertAndActivateItem(
    createSessionReviewerPreviewItem({
      sessionId,
      reviewId: intent.reviewId,
      findingId: intent.checkId ?? intent.findingId,
      locator: intent.locator
    })
  )
}

type WorkspaceMessageReviewProps = {
  projectId: string | undefined
  sessionId: string
  turnMessageId: string
  activeBranchMessageIds: ReadonlySet<string>
  onGoToTranscript: (intent: GoToTranscriptIntent) => void
  onRerun?: (review: ReviewWithChecks) => Promise<boolean>
}

// Keep reviewer updates local to their card. Subscribing the transcript parent to the whole Session
// review array made every reviewer push rebuild every rich Markdown message in large conversations.
const WorkspaceMessageReview = ({
  projectId,
  sessionId,
  turnMessageId,
  activeBranchMessageIds,
  onGoToTranscript,
  onRerun
}: WorkspaceMessageReviewProps): React.JSX.Element | null => {
  const reviewIds = useReviewStore(
    useShallow((state) => {
      const reviews = selectReviewRunsForMessage(
        state.reviewsBySession,
        projectId,
        sessionId,
        turnMessageId,
        activeBranchMessageIds
      )
      const seenScopes = new Set<string>()
      const visibleIds: string[] = []
      // The newest attempt owns progress or an incomplete warning for this scope.
      // Keep earlier results in the transcript and all attempts in history.
      for (let index = reviews.length - 1; index >= 0; index--) {
        const review = reviews[index]
        const { turnMessageId, agentFrameId, messageBranchId } = review.scope
        const scopeKey = JSON.stringify([turnMessageId, agentFrameId, messageBranchId])
        const hasResult =
          review.outcome !== null || review.checks.length > 0 || !!review.submittedChecks?.length
        if (seenScopes.has(scopeKey) && !hasResult) continue
        seenScopes.add(scopeKey)
        visibleIds.push(review.id)
      }
      return visibleIds.reverse()
    })
  )

  if (reviewIds.length === 0) return null
  return (
    <MessageScrollerItem messageId={`review-${turnMessageId}`} className="min-w-0">
      <div className="px-4 pb-1 md:px-6" data-review-anchor-message-id={turnMessageId}>
        <div className="mx-auto flex w-full max-w-[56rem] flex-col gap-2">
          {reviewIds.map((reviewId) => (
            <WorkspaceReviewCard
              key={reviewId}
              projectId={projectId}
              sessionId={sessionId}
              reviewId={reviewId}
              onGoToTranscript={onGoToTranscript}
              onRerun={onRerun}
            />
          ))}
        </div>
      </div>
    </MessageScrollerItem>
  )
}

const WorkspaceReviewCard = ({
  projectId,
  sessionId,
  reviewId,
  onGoToTranscript,
  onRerun
}: Omit<WorkspaceMessageReviewProps, 'turnMessageId' | 'activeBranchMessageIds'> & {
  reviewId: string
}): React.JSX.Element | null => {
  const review = useReviewStore((state) =>
    selectProjectSessionReviews(state.reviewsBySession, projectId, sessionId).find(
      (candidate) => candidate.id === reviewId
    )
  )
  if (!review) return null
  return (
    <ReviewerCard
      review={review}
      onGoToTranscript={onGoToTranscript}
      onRerun={onRerun}
      onRetryVerification={() =>
        useReviewStore.getState().loadReviewsForSession(sessionId, projectId)
      }
    />
  )
}

type EditableWorkspaceMessageItemProps = Omit<
  ComponentProps<typeof WorkspaceMessageItem>,
  'canEditMessage'
>

// Only user-message edit controls subscribe to review-sensitive edit availability. Agent rows remain
// outside this context subscription, so a reviewer lifecycle transition cannot rebuild rich output.
const EditableWorkspaceMessageItem = (
  props: EditableWorkspaceMessageItemProps
): React.JSX.Element => {
  const canEditMessage = useWorkspaceMessageEditState()
  return <WorkspaceMessageItem {...props} canEditMessage={canEditMessage} />
}

// Owns transcript scrolling and session-scoped expansion state for activity groups.
const WorkspaceMessageScrollerImpl = ({
  activeSession,
  autoScroll = true,
  onScrollFollowingChange,
  scrollIntentActive = true,
  credentialPending = false,
  visiblePermissionPending = false,
  isResumingSession = false,
  sendPreparing = false,
  notebookReference,
  onSendEditedMessage,
  onOpenLibraryMention,
  onStartResearch,
  researchTitle,
  sessionImport,
  annotations = EMPTY_ANNOTATIONS,
  onAddAnnotation,
  onUpdateAnnotationNote,
  onRemoveAnnotation,
  onAnnotationError,
  optimisticMessage,
  messageSendRecoveries,
  hasRetainedSendPreparation = false,
  messageSendActions,
  canBranchInNewSession = false,
  onBranchInNewSession,
  forkSourceContent,
  trailingContent,
  pendingElicitations = [],
  pendingElicitationControl,
  handoffLifecycleSource,
  onRetryHandoff,
  onCancelHandoff,
  reportPresentationRevealing = false,
  turnOutcomeActions
}: WorkspaceMessageScrollerProps): React.JSX.Element => {
  const { t } = useTranslation()
  const packageLocked = usePackageOperationStore((state) =>
    sessionExportLocked(state.operation, activeSession)
  )
  const editAnnotationTargetRef = useRef<EditAnnotationTarget | undefined>(undefined)
  const handleEditAnnotationTargetChange = useCallback(
    (messageId: string, target: EditAnnotationTarget | undefined): void => {
      if (target || editAnnotationTargetRef.current?.messageId === messageId) {
        editAnnotationTargetRef.current = target
      }
    },
    []
  )
  const handleAddTextAnnotation = useCallback(
    (annotation: TextAnnotation): AnnotationValidationError | undefined =>
      editAnnotationTargetRef.current?.add(annotation) ?? onAddAnnotation?.(annotation),
    [onAddAnnotation]
  )
  const currentSessionId = activeSession?.id
  const activeTextAnnotations = useMemo(
    () =>
      annotations.filter((annotation): annotation is TextAnnotation => annotation.kind === 'text'),
    [annotations]
  )
  const annotationsByMessageId = useMemo(() => {
    const groups = new Map<string, TextAnnotation[]>()
    for (const annotation of activeTextAnnotations) {
      if (annotation.source.kind !== 'agent-message') continue
      const messageId = annotation.source.messageId
      const group = groups.get(messageId)
      if (group) group.push(annotation)
      else groups.set(messageId, [annotation])
    }
    return groups
  }, [activeTextAnnotations])
  const annotationPortFor = (
    activeAnnotations: readonly TextAnnotation[]
  ): AnnotationPort | undefined =>
    currentSessionId && onAddAnnotation && onAnnotationError
      ? {
          sessionId: currentSessionId,
          activeAnnotations,
          onAdd: handleAddTextAnnotation,
          onUpdateNote: onUpdateAnnotationNote,
          onRemove: onRemoveAnnotation,
          onError: onAnnotationError
        }
      : undefined
  const activityAnnotationPort = useMemo<AnnotationPort | undefined>(
    () =>
      currentSessionId && onAddAnnotation && onAnnotationError
        ? {
            sessionId: currentSessionId,
            activeAnnotations: activeTextAnnotations,
            onAdd: handleAddTextAnnotation,
            onUpdateNote: onUpdateAnnotationNote,
            onRemove: onRemoveAnnotation,
            onError: onAnnotationError
          }
        : undefined,
    [
      currentSessionId,
      onAddAnnotation,
      onAnnotationError,
      activeTextAnnotations,
      handleAddTextAnnotation,
      onUpdateAnnotationNote,
      onRemoveAnnotation
    ]
  )
  const revisionNavigationDisabledReason =
    activeSession &&
    (activeSession.activeRun ||
      activeSession.status === 'running' ||
      activeSession.status === 'waiting-for-user' ||
      activeSession.status === 'waiting-permission' ||
      activeSession.status === 'waiting-plan-approval' ||
      activeSession.fixLoopActive ||
      activeSession.compacting ||
      activeSession.branchSwitchBlocked ||
      activeSession.conversationGraphSyncBlocked)
      ? t('Message revisions are unavailable while this session is busy or blocked.')
      : undefined
  const currentProjectId = activeSession?.projectId
  const statusAllowsScrollToFirstMessage = Boolean(
    activeSession &&
    activeSession.status !== 'running' &&
    !activeSession.status.startsWith('waiting-') &&
    !activeSession.compacting
  )
  const messageScrollerViewportRef = useRef<HTMLDivElement | null>(null)
  const [messageScrollerViewport, setMessageScrollerViewport] = useState<HTMLDivElement | null>(
    null
  )
  const messageScrollerContentRef = useRef<HTMLDivElement | null>(null)
  const scrollToFirstMessageButtonRef = useRef<HTMLButtonElement | null>(null)
  const scrollToFirstMessageHoveredRef = useRef(false)
  const scrollToFirstMessageFocusedRef = useRef(false)
  const [scrollToFirstMessageFocused, setScrollToFirstMessageFocused] = useState(false)
  const previousMessageScrollerScrollTopRef = useRef(0)
  const scrollToFirstMessageHideTimeoutRef = useRef<number | undefined>(undefined)
  const [scrollThresholdAllowsFirstMessage, setScrollThresholdAllowsFirstMessage] = useState(false)
  const handleMessageScrollerViewportRef = useCallback((node: HTMLDivElement | null): void => {
    messageScrollerViewportRef.current = node
    setMessageScrollerViewport(node)
  }, [])
  const conversationGraph = activeSession?.conversationGraph
  const activeConversationFrame = conversationGraph?.frames.find(
    (frame) => frame.id === conversationGraph.activeFrameId
  )
  const currentPresentationScopeId = currentSessionId
    ? JSON.stringify([
        currentSessionId,
        activeConversationFrame?.activeBranchId ??
          activeSession?.historyPage?.messageBranchId ??
          'legacy'
      ])
    : undefined
  const answerSpeechEnabled = speechAnswerAvailable()
  const answerSpeech = useAnswerSpeech(currentPresentationScopeId, answerSpeechEnabled)
  const {
    failedMessageId,
    read: readAnswer,
    readingMessageId,
    readingStatus,
    stop: stopAnswer
  } = answerSpeech
  const activeReadStatus =
    readingStatus === 'loading' || readingStatus === 'playing' ? readingStatus : undefined
  const handleReadAloud = useCallback(
    (messageId: string, content: string, retry = false): void => {
      if (!retry && readingMessageId === messageId) stopAnswer()
      else void readAnswer(messageId, content)
    },
    [readAnswer, readingMessageId, stopAnswer]
  )
  const { artifactsForMessage } = useWorkspaceArtifactVisibility(activeSession)

  const [resolveFileReferences] = useState(createMessageFileReferenceResolver)
  const notebookRoot = notebookReference?.notebookSessionRoot
  const fileReferencesByMessage = useMemo(
    () => resolveFileReferences(activeSession, artifactsForMessage, notebookRoot),
    [resolveFileReferences, activeSession, artifactsForMessage, notebookRoot]
  )
  const handoffEvents = useHandoffLifecycleEvents(handoffLifecycleSource, currentSessionId)
  // The whole-window find bar is an Electron overlay owned by main. Announce that this transcript is
  // searchable via the shared participant coordinator so auxiliary preview scrollers neither
  // tear down primary readiness on close nor acknowledge queries before all mounted views expand.
  const windowFindParticipantRef = useRef<WindowFindParticipantHandle | undefined>(undefined)
  const windowFindHandlersRef = useRef<WindowFindParticipantHandlers>({
    onShow: () => {},
    onHide: () => {},
    onQuery: () => {},
    onRefreshDone: () => {}
  })
  useEffect(() => {
    const handle = registerWindowFindParticipant(
      () => windowFindHandlersRef.current,
      (attached) => {
        windowFindParticipantRef.current = attached
      }
    )
    return () => {
      if (windowFindParticipantRef.current === handle) {
        windowFindParticipantRef.current = undefined
      }
      handle.unregister()
    }
  }, [])
  const loadReviewsForSession = useReviewStore((state) => state.loadReviewsForSession)
  const reviewLoadError = useReviewStore((state) =>
    selectProjectSessionReviewLoadError(
      state.loadErrorsBySession,
      currentProjectId,
      currentSessionId
    )
  )

  // Job store for binding and CompletedJobCard rendering
  const jobsById = useSessionJobStore((s) => s.jobsById)
  const jobHydration = useSessionJobHydration(currentSessionId)

  // Job detail modal state
  const [modalOpen, setModalOpen] = useState(false)
  const [modalJob, setModalJob] = useState<JobSummary | undefined>(undefined)

  const handleOpenJobDetail = useCallback((job: JobSummary) => {
    setModalJob(job)
    setModalOpen(true)
  }, [])

  const handleCloseModal = useCallback(() => {
    setModalOpen(false)
  }, [])

  // Load persisted reviews whenever the active session changes.
  useEffect(() => {
    if (currentSessionId) {
      void loadReviewsForSession(currentSessionId, currentProjectId)
    }
  }, [currentProjectId, currentSessionId, loadReviewsForSession])

  // Reload (which recomputes staleness against current artifact bytes) when the window regains focus.
  // An artifact edited outside the app while this session stays open would otherwise keep showing its
  // review as current until the user switched sessions away and back; a focus return is the natural
  // moment an out-of-app edit could have happened.
  useEffect(() => {
    if (!currentSessionId) return

    const onFocus = (): void => {
      // A closing guest can return focus after the runtime has stopped accepting requests.
      const { closing, phase } = useDesktopRuntimeRecoveryStore.getState()
      if (closing || phase !== 'connected') return
      void loadReviewsForSession(currentSessionId, currentProjectId)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [currentProjectId, currentSessionId, loadReviewsForSession])

  // Group expansion is keyed by session so switching conversations never reuses stale UI state.
  const [expandedActivityGroupState, setExpandedActivityGroupState] =
    useState<SessionScopedActivityGroupState>(() => ({
      sessionId: undefined,
      groupIds: new Set()
    }))
  // Detail rows choose their defaults; overrides remember only explicit user toggles.
  const [activityExpansionOverrideState, setActivityExpansionOverrideState] =
    useState<SessionScopedActivityExpansionState>(() => ({
      sessionId: undefined,
      overrides: {}
    }))
  const [sessionItemRevealRequest, setSessionItemRevealRequest] =
    useState<SessionItemRevealRequest>()
  const annotationRevealRequestIdRef = useRef(0)
  const [messagePresentationState, setMessagePresentationState] =
    useState<SessionScopedMessagePresentationState>(() => ({
      scopeId: undefined,
      messageIds: new Set()
    }))
  const expandedActivityGroups =
    expandedActivityGroupState.sessionId === currentSessionId
      ? expandedActivityGroupState.groupIds
      : new Set<string>()
  const activityExpansionOverrides =
    activityExpansionOverrideState.sessionId === currentSessionId
      ? activityExpansionOverrideState.overrides
      : EMPTY_ACTIVITY_EXPANSION_OVERRIDES
  const [nearViewportNotebookRunState, setNearViewportNotebookRunState] =
    useState<SessionScopedNearViewportNotebookRunState>(() => ({
      sessionId: undefined,
      runIds: new Set()
    }))
  const nearViewportNotebookRunIds =
    nearViewportNotebookRunState.sessionId === currentSessionId
      ? nearViewportNotebookRunState.runIds
      : EMPTY_NOTEBOOK_RUN_IDS
  const rawConversationItems = useMemo(
    () => createConversationItems(activeSession, handoffEvents),
    [activeSession, handoffEvents]
  )
  const latestSendMessageId = messageSendRecoveries
    ? latestTurnAnchor(activeSession?.messages ?? [])?.id
    : undefined
  const graph = activeSession?.conversationGraph
  const sendBranchId = messageSendRecoveries
    ? graph?.frames.find(({ id }) => id === graph.activeFrameId)?.activeBranchId
    : undefined
  const showTurnOutcomes = turnOutcomeActions !== undefined
  const historyItems = useMemo(
    () => createWorkspaceConversationTimeline(activeSession, handoffEvents, showTurnOutcomes),
    [activeSession, handoffEvents, showTurnOutcomes]
  )
  const fullConversationItems = useMemo(() => {
    if (!optimisticMessage || historyItems.some(({ id }) => id === optimisticMessage.id))
      return historyItems
    // Insert the pending bubble into the list so the saved row with the same ID inherits its scroll anchor.
    return [
      ...historyItems,
      {
        id: optimisticMessage.id,
        type: 'message' as const,
        createdAt: optimisticMessage.createdAt,
        sortIndex: optimisticMessage.sortIndex ?? 0,
        message: optimisticMessage
      }
    ]
  }, [historyItems, optimisticMessage])
  const [expandedTurnState, setExpandedTurnState] = useState<{
    scopeId: string | undefined
    ids: Set<string>
  }>({ scopeId: undefined, ids: new Set() })
  const [windowFindOpen, setWindowFindOpen] = useState(false)
  const [windowFindQueryState, setWindowFindQueryState] = useState<{
    queryId: number
    text: string
    reexpanded: boolean
  }>({ queryId: 0, text: '', reexpanded: false })
  const windowFindQuery = windowFindOpen ? windowFindQueryState.text : ''
  const [windowFindTurnOverrides, setWindowFindTurnOverrides] = useState<{
    scopeId: string | undefined
    query: string
    overrides: Map<string, boolean>
  }>({ scopeId: undefined, query: '', overrides: new Map() })
  const [windowFindGroupOverrides, setWindowFindGroupOverrides] = useState<{
    sessionId: string | undefined
    query: string
    overrides: Map<string, boolean>
  }>({ sessionId: undefined, query: '', overrides: new Map() })
  const [windowFindRowOverrides, setWindowFindRowOverrides] = useState<{
    sessionId: string | undefined
    query: string
    overrides: Map<string, boolean>
  }>({ sessionId: undefined, query: '', overrides: new Map() })
  const pendingQueryScrollAnchorRef = useRef<QueryScrollAnchor | undefined>(undefined)
  const acknowledgedFindQueryIdRef = useRef(0)
  const pendingFindRefreshTargetRef = useRef<FindRefreshTarget | undefined>(undefined)
  const awaitingFindRefreshResetRef = useRef(false)
  const pendingFindRefreshFrameRef = useRef<number | undefined>(undefined)
  const findRefreshScrollLockRef = useRef<
    { scrollTop: number; timer: ReturnType<typeof setTimeout> } | undefined
  >(undefined)
  const windowFindSyncRef = useRef({
    open: false,
    query: '',
    hasCollapsed: false,
    ready: false
  })
  const clearFindRefreshScrollLock = useCallback((): void => {
    const lock = findRefreshScrollLockRef.current
    if (!lock) return
    clearTimeout(lock.timer)
    findRefreshScrollLockRef.current = undefined
  }, [])
  const cancelPendingFindRefresh = useCallback((): void => {
    pendingFindRefreshTargetRef.current = undefined
    awaitingFindRefreshResetRef.current = false
    if (pendingFindRefreshFrameRef.current !== undefined) {
      window.cancelAnimationFrame(pendingFindRefreshFrameRef.current)
      pendingFindRefreshFrameRef.current = undefined
    }
    clearFindRefreshScrollLock()
  }, [clearFindRefreshScrollLock])
  const armFindRefreshScrollLock = useCallback(
    (viewport: HTMLElement | null): void => {
      clearFindRefreshScrollLock()
      if (!viewport) return
      const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      const clampedScrollTop = Math.max(0, Math.min(viewport.scrollTop, maxScrollTop))
      if (Math.abs(clampedScrollTop - viewport.scrollTop) > 0.5) {
        if (typeof viewport.scrollTo === 'function') {
          viewport.scrollTo({ top: clampedScrollTop, behavior: 'auto' })
        } else {
          viewport.scrollTop = clampedScrollTop
        }
        previousMessageScrollerScrollTopRef.current = clampedScrollTop
      }
      const timer = setTimeout(() => {
        findRefreshScrollLockRef.current = undefined
      }, 250)
      findRefreshScrollLockRef.current = { scrollTop: clampedScrollTop, timer }
    },
    [clearFindRefreshScrollLock]
  )
  const presentingMessageIds = useMemo(
    () =>
      messagePresentationState.scopeId === currentPresentationScopeId
        ? messagePresentationState.messageIds
        : new Set<string>(),
    [messagePresentationState, currentPresentationScopeId]
  )
  const turnProcesses = useMemo(
    () =>
      resolveCollapsibleTurnProcesses(
        showTurnOutcomes ? activeSession : undefined,
        fullConversationItems,
        presentingMessageIds
      ),
    [showTurnOutcomes, activeSession, fullConversationItems, presentingMessageIds]
  )
  // Build a map from job_id → JobSummary for all session jobs (used in binding and find matching)
  const sessionJobs = useMemo((): JobSummary[] => {
    if (!currentSessionId) return []
    return Array.from(jobsById.values()).filter((j) => j.session_id === currentSessionId)
  }, [jobsById, currentSessionId])

  // Build a map from job_id → JobSummary for quick lookup in WorkspaceActivityGroup
  // Also track which job_ids are bound to activities so we know which are unbound (CompletedJobCard)
  const { jobsByActivityId, boundJobIds } = useMemo(() => {
    const byActivityId = new Map<string, JobSummary>()
    const bound = new Set<string>()
    const jobsByJobId = new Map(sessionJobs.map((job) => [job.job_id, job]))

    for (const activity of activeSession?.activities ?? []) {
      const jobId = extractJobIdFromActivity(activity)
      if (!jobId) continue
      const job = jobsByJobId.get(jobId)
      if (!job) continue
      byActivityId.set(jobId, job)
      bound.add(jobId)
    }

    return { jobsByActivityId: byActivityId, boundJobIds: bound }
  }, [sessionJobs, activeSession?.activities])

  const notebookRunIdByActivityId = useMemo(
    () =>
      new Map(
        fullConversationItems.flatMap((item) => {
          const activities =
            item.type === 'activity-group'
              ? item.activities
              : item.type === 'activity'
                ? [item.activity]
                : []
          return activities.flatMap((activity) => {
            const runId = getNotebookRunIdFromActivity(activity)
            return runId ? [[activity.id, runId] as const] : []
          })
        })
      ),
    [fullConversationItems]
  )
  const requestedNotebookRunIds = useMemo(() => {
    const expandedRunIds = Object.entries(activityExpansionOverrides).flatMap(
      ([activityId, expanded]) => {
        const runId = expanded ? notebookRunIdByActivityId.get(activityId) : undefined
        return runId ? [runId] : []
      }
    )
    const findRunIds =
      windowFindOpen && windowFindQuery.length > 0 ? notebookRunIdByActivityId.values() : []
    return [...new Set([...expandedRunIds, ...nearViewportNotebookRunIds, ...findRunIds])]
  }, [
    activityExpansionOverrides,
    nearViewportNotebookRunIds,
    notebookRunIdByActivityId,
    windowFindOpen,
    windowFindQuery
  ])
  // Only activity groups consume Notebook previews. A text-only transcript can open without
  // transferring recent Run outputs, including when the Session has standalone Notebook cells.
  const hasActivityGroup = useMemo(
    () => fullConversationItems.some((item) => item.type === 'activity-group'),
    [fullConversationItems]
  )
  const needsRecentRuns = useMemo(
    () =>
      fullConversationItems.some((item) => {
        const activities =
          item.type === 'activity-group'
            ? item.activities
            : item.type === 'activity'
              ? [item.activity]
              : []
        return activities.some(
          (activity) =>
            isNotebookExecutionActivity(activity) && !hasTerminalNotebookReceipt(activity)
        )
      }),
    [fullConversationItems]
  )
  const {
    runsById: notebookRunsById,
    retries: notebookRunRetries,
    isHydratingRequestedRuns
  } = useNotebookRunsById(
    hasActivityGroup ? notebookReference : undefined,
    requestedNotebookRunIds,
    needsRecentRuns
  )
  const isHydratingFindNotebookRuns =
    windowFindOpen && windowFindQuery.length > 0 && isHydratingRequestedRuns
  const windowFindMatches = useMemo(
    () =>
      resolveWindowFindMatches({
        query: windowFindQuery,
        fullConversationItems,
        turnProcesses,
        notebookRunsById,
        jobsByActivityId,
        permission: activeSession?.runtimeContext?.permission,
        t
      }),
    [
      windowFindQuery,
      fullConversationItems,
      turnProcesses,
      notebookRunsById,
      jobsByActivityId,
      activeSession?.runtimeContext?.permission,
      t
    ]
  )
  const effectiveActivityExpansionOverrides = useMemo(() => {
    if (!windowFindOpen) return activityExpansionOverrides
    const rowOverrides =
      windowFindRowOverrides.sessionId === currentSessionId &&
      windowFindRowOverrides.query === windowFindQuery
        ? windowFindRowOverrides.overrides
        : undefined
    if (
      windowFindMatches.matchedActivityIds.size === 0 &&
      (!rowOverrides || rowOverrides.size === 0)
    ) {
      return activityExpansionOverrides
    }
    let nextOverrides: ActivityExpansionOverrides | undefined
    for (const activityId of windowFindMatches.matchedActivityIds) {
      if (rowOverrides?.has(activityId)) continue
      if (activityExpansionOverrides[activityId] !== true) {
        nextOverrides ??= { ...activityExpansionOverrides }
        nextOverrides[activityId] = true
      }
    }
    if (rowOverrides) {
      for (const [activityId, expanded] of rowOverrides.entries()) {
        if (activityExpansionOverrides[activityId] !== expanded) {
          nextOverrides ??= { ...activityExpansionOverrides }
          nextOverrides[activityId] = expanded
        }
      }
    }
    return nextOverrides ?? activityExpansionOverrides
  }, [
    activityExpansionOverrides,
    currentSessionId,
    windowFindMatches.matchedActivityIds,
    windowFindOpen,
    windowFindQuery,
    windowFindRowOverrides
  ])
  const getWindowFindTurnOverride = useCallback(
    (promptId: string): boolean | undefined =>
      windowFindOpen &&
      windowFindTurnOverrides.scopeId === currentPresentationScopeId &&
      windowFindTurnOverrides.query === windowFindQuery
        ? windowFindTurnOverrides.overrides.get(promptId)
        : undefined,
    [currentPresentationScopeId, windowFindOpen, windowFindQuery, windowFindTurnOverrides]
  )
  const isTurnExpanded = useCallback(
    (promptId: string): boolean => {
      const findOverride = getWindowFindTurnOverride(promptId)
      if (findOverride !== undefined) return findOverride
      return (
        (windowFindOpen && windowFindMatches.matchedTurnPromptIds.has(promptId)) ||
        (expandedTurnState.scopeId === currentPresentationScopeId &&
          expandedTurnState.ids.has(promptId))
      )
    },
    [
      currentPresentationScopeId,
      expandedTurnState,
      getWindowFindTurnOverride,
      windowFindMatches.matchedTurnPromptIds,
      windowFindOpen
    ]
  )
  const setTurnExpanded = useCallback(
    (promptId: string, expanded: boolean, refresh = true): void => {
      if (
        refresh &&
        expanded &&
        windowFindSyncRef.current.open &&
        windowFindSyncRef.current.query.length > 0
      ) {
        pendingFindRefreshTargetRef.current = { kind: 'turn', id: promptId }
      }
      if (windowFindOpen) {
        setWindowFindTurnOverrides((current) => {
          const overrides = new Map(
            current.scopeId === currentPresentationScopeId && current.query === windowFindQuery
              ? current.overrides
              : []
          )
          if (overrides.get(promptId) === expanded) return current
          overrides.set(promptId, expanded)
          return { scopeId: currentPresentationScopeId, query: windowFindQuery, overrides }
        })
        return
      }
      setExpandedTurnState((current) => {
        const ids = new Set(current.scopeId === currentPresentationScopeId ? current.ids : [])
        if (expanded === ids.has(promptId)) return current
        if (expanded) ids.add(promptId)
        else ids.delete(promptId)
        return { scopeId: currentPresentationScopeId, ids }
      })
    },
    [currentPresentationScopeId, windowFindOpen, windowFindQuery]
  )
  const conversationItems = useMemo(
    () =>
      fullConversationItems.filter((item) => {
        const group = turnProcesses.get(item.id)
        return !group || isTurnExpanded(group.promptMessageId) || group.itemIds[0] === item.id
      }),
    [fullConversationItems, turnProcesses, isTurnExpanded]
  )
  const handleNotebookRunNearViewport = useCallback(
    (runId: string, isNearViewport: boolean): void => {
      if (!currentSessionId) return
      setNearViewportNotebookRunState((current) => {
        const runIds =
          current.sessionId === currentSessionId ? new Set(current.runIds) : new Set<string>()
        const hadRunId = runIds.has(runId)

        if (isNearViewport) {
          runIds.add(runId)
        } else {
          runIds.delete(runId)
        }

        if (current.sessionId === currentSessionId && hadRunId === runIds.has(runId)) return current
        return { sessionId: currentSessionId, runIds }
      })
    },
    [currentSessionId]
  )
  const [visibleMessageSnapshot, setVisibleMessageSnapshot] = useState<VisibleMessageSnapshot>(
    () => ({ scopeId: undefined, messageIds: new Set() })
  )
  const presentationScopeRemainedVisible =
    visibleMessageSnapshot.scopeId === currentPresentationScopeId
  const presentationRevealing = presentingMessageIds.size > 0
  // Let the workspace message queue hold queued sends until this transcript's reveal finishes,
  // plus a short settle delay so the dispatched message's scroll anchor lands after the final
  // frame. Session switch/unmount clears immediately so a stale flag can't deadlock a queue.
  useEffect(() => {
    if (!reportPresentationRevealing || !currentSessionId) return
    if (presentationRevealing) {
      setWorkspacePresentationRevealing(currentSessionId, true)
      return
    }
    const settleTimer = setTimeout(
      () => setWorkspacePresentationRevealing(currentSessionId, false),
      PRESENTATION_SETTLE_MS
    )
    return () => clearTimeout(settleTimer)
  }, [reportPresentationRevealing, currentSessionId, presentationRevealing])
  useEffect(() => {
    if (!reportPresentationRevealing || !currentSessionId) return
    return () => setWorkspacePresentationRevealing(currentSessionId, false)
  }, [reportPresentationRevealing, currentSessionId])
  const presentationBarrierIndex = conversationItems.findIndex(
    (item) => item.type === 'message' && presentingMessageIds.has(item.message.id)
  )
  const presentedConversationItems =
    presentationBarrierIndex >= 0
      ? conversationItems.slice(0, presentationBarrierIndex + 1)
      : conversationItems
  const [scrollState, setScrollState] = useState({
    scopeId: undefined as string | undefined,
    paused: false,
    away: false
  })
  const followingPaused = scrollState.scopeId === currentPresentationScopeId && scrollState.paused
  const handleScrollStateChange = useCallback(
    (paused: boolean, away: boolean): void => {
      setScrollState((current) =>
        current.scopeId === currentPresentationScopeId &&
        current.paused === paused &&
        current.away === away
          ? current
          : { scopeId: currentPresentationScopeId, paused, away }
      )
    },
    [currentPresentationScopeId]
  )
  const transcriptWindow = useTranscriptWindow(
    currentPresentationScopeId,
    conversationItems,
    presentationBarrierIndex,
    messageScrollerViewportRef,
    followingPaused,
    // Imported rows can each mount Markdown, review controls and multiple artifact previews.
    activeSession?.packageOrigin ? 8 : undefined
  )
  // A newly mounted prompt anchor would pull a reader out of history on send.
  const skipScrollAnchorOnMount =
    !transcriptWindow.isFollowingEnd ||
    (scrollState.scopeId === currentPresentationScopeId && scrollState.away)
  const pendingProcessReveal = useRef<{ scopeId: string | undefined; id: string }>(undefined)
  const revealWindowMessage = transcriptWindow.revealMessage
  const revealTranscriptItem = useCallback(
    (id: string): void => {
      const group = turnProcesses.get(id)
      if (
        group &&
        !(
          expandedTurnState.scopeId === currentPresentationScopeId &&
          expandedTurnState.ids.has(group.promptMessageId)
        )
      ) {
        pendingProcessReveal.current = { scopeId: currentPresentationScopeId, id }
        setTurnExpanded(group.promptMessageId, true, false)
      } else revealWindowMessage(id)
    },
    [
      turnProcesses,
      expandedTurnState,
      currentPresentationScopeId,
      setTurnExpanded,
      revealWindowMessage
    ]
  )
  useLayoutEffect(() => {
    const pending = pendingProcessReveal.current
    if (!pending) return
    pendingProcessReveal.current = undefined
    if (pending.scopeId === currentPresentationScopeId) revealWindowMessage(pending.id)
  }, [currentPresentationScopeId, conversationItems, revealWindowMessage])
  const fullPresentationBarrierIndex = fullConversationItems.findIndex(
    (item) => item.type === 'message' && presentingMessageIds.has(item.message.id)
  )
  const partialHistory = activeSession?.contentLoaded === false
  const [historyLoadFailedSessionId, setHistoryLoadFailedSessionId] = useState<string>()
  const ensureFullHistory = useCallback(async (): Promise<void> => {
    if (!partialHistory || !currentProjectId || !currentSessionId) return
    try {
      await ensureSessionContentLoaded({ projectId: currentProjectId, sessionId: currentSessionId })
      setHistoryLoadFailedSessionId((failed) => (failed === currentSessionId ? undefined : failed))
    } catch {
      setHistoryLoadFailedSessionId(currentSessionId)
    }
  }, [currentProjectId, currentSessionId, partialHistory])
  const requestedEarlierPage = useRef<{ scopeId?: string; page: ChatSession['historyPage'] }>(
    undefined
  )
  const revealEarlier = transcriptWindow.revealEarlier
  useLayoutEffect(() => {
    const previous = requestedEarlierPage.current
    const next = activeSession?.historyPage
    if (previous && (next !== previous.page || currentPresentationScopeId !== previous.scopeId)) {
      requestedEarlierPage.current = undefined
      if (
        next &&
        previous.scopeId === currentPresentationScopeId &&
        previous.page?.revision === next.revision
      )
        revealEarlier()
    }
  }, [activeSession?.historyPage, currentPresentationScopeId, revealEarlier])
  const searchFocus = useSearchMessageFocusStore((state) => state.pending)
  const navigationRevision = useNavigationStore((state) => state.userNavigationRevision)
  useEffect(() => {
    if (!searchFocus) return
    if (searchFocus.navigationRevision !== navigationRevision) {
      useSearchMessageFocusStore.getState().consume(searchFocus)
      return
    }
    if (searchFocus.projectId !== currentProjectId || searchFocus.sessionId !== currentSessionId)
      return
    const index = fullConversationItems.findIndex(
      (item) => item.type === 'message' && item.message.id === searchFocus.messageId
    )
    if (index < 0 && partialHistory) {
      void Promise.resolve().then(ensureFullHistory)
      return
    }
    if (index < 0 || (fullPresentationBarrierIndex >= 0 && index > fullPresentationBarrierIndex))
      return
    const frame = requestAnimationFrame(() => revealTranscriptItem(searchFocus.messageId))
    return () => cancelAnimationFrame(frame)
  }, [
    searchFocus,
    navigationRevision,
    currentProjectId,
    currentSessionId,
    fullConversationItems,
    fullPresentationBarrierIndex,
    partialHistory,
    ensureFullHistory,
    revealTranscriptItem
  ])
  const [annotationScrollTarget, setAnnotationScrollTarget] = useState<{
    sessionId: string
    messageId: string
  }>()
  if (annotationScrollTarget && annotationScrollTarget.sessionId !== currentSessionId) {
    setAnnotationScrollTarget(undefined)
  }
  const lastBookmarkPreparation = useRef<object | undefined>(undefined)
  useEffect(() => {
    const prepare = (annotation: Pick<TextAnnotation, 'source'>): void => {
      const source = annotation.source
      if (
        (source.kind !== 'agent-message' && source.kind !== 'session-item') ||
        source.sessionId !== currentSessionId
      ) {
        return
      }

      const targetIndex = fullConversationItems.findIndex((item) => {
        if (source.kind === 'agent-message') {
          return item.type === 'message' && item.message.id === source.messageId
        }
        if (source.itemType === 'tool-activity') {
          return (
            item.type === 'activity-group' &&
            item.activities.some((activity) => activity.id === source.itemId)
          )
        }
        if (source.itemType === 'plan') {
          return item.type === 'plan-activity' && item.activity.id === source.itemId
        }
        if (source.itemType === 'elicitation') {
          return item.type === 'activity' && item.activity.id === source.itemId
        }
        if (source.itemType === 'subagent-message') {
          return item.type === 'subagent-message' && item.message.messageId === source.itemId
        }
        return false
      })
      if (
        targetIndex < 0 ||
        (fullPresentationBarrierIndex >= 0 && targetIndex > fullPresentationBarrierIndex)
      ) {
        return
      }

      const target = fullConversationItems[targetIndex]!
      revealTranscriptItem(target.id)
      setAnnotationScrollTarget({ sessionId: source.sessionId, messageId: target.id })
      if (source.kind !== 'session-item') return

      const request = {
        requestId: ++annotationRevealRequestIdRef.current,
        itemId: source.itemId,
        itemType: source.itemType,
        ...(source.sectionId ? { sectionId: source.sectionId } : {})
      }
      setSessionItemRevealRequest(request)
      if (source.itemType !== 'tool-activity' || target.type !== 'activity-group') return

      setExpandedActivityGroupState((current) => {
        const groupIds =
          current.sessionId === currentSessionId ? new Set(current.groupIds) : new Set<string>()
        groupIds.add(target.id)
        return { sessionId: currentSessionId, groupIds }
      })
      setActivityExpansionOverrideState((current) => ({
        sessionId: currentSessionId,
        overrides: {
          ...(current.sessionId === currentSessionId ? current.overrides : {}),
          [source.itemId]: true
        }
      }))
    }
    const stopAnnotation = subscribeAnnotationRevealPreparation((annotation) => {
      if (annotation.kind === 'text') prepare(annotation)
    })
    const stopBookmark = subscribeBookmarkRevealPreparation((bookmark) => {
      if (bookmark.kind !== 'text' || lastBookmarkPreparation.current === bookmark) return
      lastBookmarkPreparation.current = bookmark
      prepare(bookmark)
    })
    return () => {
      stopAnnotation()
      stopBookmark()
    }
  }, [fullConversationItems, currentSessionId, fullPresentationBarrierIndex, revealTranscriptItem])
  const revealFullTranscript = transcriptWindow.revealAll
  const windowFindAcknowledgedScopeRef = useRef<{ scopeId: string | undefined } | undefined>(
    undefined
  )
  const showWindowFind = useCallback((): void => {
    if (partialHistory) void ensureFullHistory()
    const acknowledgedScope = windowFindAcknowledgedScopeRef.current
    if (
      acknowledgedScope &&
      acknowledgedScope.scopeId === currentPresentationScopeId &&
      !partialHistory &&
      presentationBarrierIndex < 0 &&
      transcriptWindow.entries.length === conversationItems.length
    ) {
      windowFindParticipantRef.current?.reportContentReady(currentPresentationScopeId)
      return
    }
    windowFindAcknowledgedScopeRef.current = undefined
    setWindowFindOpen(true)
    revealFullTranscript()
  }, [
    conversationItems.length,
    currentPresentationScopeId,
    presentationBarrierIndex,
    revealFullTranscript,
    transcriptWindow.entries.length,
    partialHistory,
    ensureFullHistory
  ])
  const hasWindowFindCollapsedTurns =
    windowFindTurnOverrides.scopeId === currentPresentationScopeId &&
    windowFindTurnOverrides.query === windowFindQuery &&
    Array.from(windowFindTurnOverrides.overrides.entries()).some(
      ([promptId, expanded]) => !expanded && windowFindMatches.matchedTurnPromptIds.has(promptId)
    )
  const hasWindowFindCollapsedGroups =
    windowFindGroupOverrides.sessionId === currentSessionId &&
    windowFindGroupOverrides.query === windowFindQuery &&
    Array.from(windowFindGroupOverrides.overrides.entries()).some(
      ([groupId, expanded]) => !expanded && windowFindMatches.matchedActivityGroupIds.has(groupId)
    )
  const hasWindowFindCollapsedRows =
    windowFindRowOverrides.sessionId === currentSessionId &&
    windowFindRowOverrides.query === windowFindQuery &&
    Array.from(windowFindRowOverrides.overrides.entries()).some(
      ([activityId, expanded]) => !expanded && windowFindMatches.matchedActivityIds.has(activityId)
    )
  useLayoutEffect(() => {
    windowFindSyncRef.current = {
      open: windowFindOpen,
      query: windowFindQuery,
      hasCollapsed:
        hasWindowFindCollapsedTurns || hasWindowFindCollapsedGroups || hasWindowFindCollapsedRows,
      ready:
        !partialHistory &&
        presentationBarrierIndex < 0 &&
        transcriptWindow.entries.length === conversationItems.length &&
        !isHydratingFindNotebookRuns
    }
  }, [
    conversationItems.length,
    hasWindowFindCollapsedGroups,
    hasWindowFindCollapsedRows,
    hasWindowFindCollapsedTurns,
    isHydratingFindNotebookRuns,
    partialHistory,
    presentationBarrierIndex,
    transcriptWindow.entries.length,
    windowFindOpen,
    windowFindQuery
  ])
  const restoreTranscriptWindow = transcriptWindow.restoreWindow
  const hideWindowFind = useCallback((): void => {
    windowFindAcknowledgedScopeRef.current = undefined
    pendingQueryScrollAnchorRef.current = undefined
    acknowledgedFindQueryIdRef.current = 0
    cancelPendingFindRefresh()
    setWindowFindOpen(false)
    setWindowFindQueryState({ queryId: 0, text: '', reexpanded: false })
    setWindowFindTurnOverrides({ scopeId: undefined, query: '', overrides: new Map() })
    setWindowFindGroupOverrides({ sessionId: undefined, query: '', overrides: new Map() })
    setWindowFindRowOverrides({ sessionId: undefined, query: '', overrides: new Map() })
    restoreTranscriptWindow()
  }, [
    cancelPendingFindRefresh,
    restoreTranscriptWindow,
    setWindowFindGroupOverrides,
    setWindowFindRowOverrides
  ])
  useEffect(() => cancelPendingFindRefresh, [cancelPendingFindRefresh])
  const handleWindowFindRefreshDone = useCallback(
    (phase: 'reset' | 'scan'): void => {
      if (phase === 'reset') {
        if (!awaitingFindRefreshResetRef.current) return
        awaitingFindRefreshResetRef.current = false
        if (pendingFindRefreshFrameRef.current !== undefined) {
          window.cancelAnimationFrame(pendingFindRefreshFrameRef.current)
        }
        pendingFindRefreshFrameRef.current = window.requestAnimationFrame(() => {
          pendingFindRefreshFrameRef.current = undefined
          const snapshot = windowFindSyncRef.current
          if (!snapshot.open || snapshot.query.length === 0) return
          const viewport = messageScrollerViewportRef.current
          const match = findVisibleMatchInViewport(viewport, snapshot.query)
          if (!match) return
          viewport?.ownerDocument.defaultView?.getSelection()?.collapse(match.node, match.offset)
          armFindRefreshScrollLock(viewport)
          window.api?.window?.refreshWindowFind?.('scan')
        })
        return
      }
      const lock = findRefreshScrollLockRef.current
      if (!lock) return
      const viewport = messageScrollerViewportRef.current
      if (viewport) {
        const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
        const restoredTop = Math.max(0, Math.min(lock.scrollTop, maxScrollTop))
        if (Math.abs(restoredTop - viewport.scrollTop) > 0.5) {
          if (typeof viewport.scrollTo === 'function') {
            viewport.scrollTo({ top: restoredTop, behavior: 'auto' })
          } else {
            viewport.scrollTop = restoredTop
          }
        }
        previousMessageScrollerScrollTopRef.current = viewport.scrollTop
      }
      clearFindRefreshScrollLock()
    },
    [armFindRefreshScrollLock, clearFindRefreshScrollLock]
  )
  const handleWindowFindQuery = useCallback(
    (query: { queryId: number; text: string }): void => {
      cancelPendingFindRefresh()
      const snapshot = windowFindSyncRef.current
      if (
        query.queryId > 0 &&
        snapshot.open &&
        snapshot.ready &&
        query.text === snapshot.query &&
        !snapshot.hasCollapsed
      ) {
        acknowledgedFindQueryIdRef.current = query.queryId
        windowFindParticipantRef.current?.reportQueryReady({
          queryId: query.queryId,
          reexpanded: false
        })
        return
      }
      const reexpanded = query.text.length > 0 && snapshot.hasCollapsed
      setWindowFindTurnOverrides({ scopeId: undefined, query: '', overrides: new Map() })
      setWindowFindGroupOverrides({ sessionId: undefined, query: '', overrides: new Map() })
      setWindowFindRowOverrides({ sessionId: undefined, query: '', overrides: new Map() })
      pendingQueryScrollAnchorRef.current = captureViewportScrollAnchor(
        currentPresentationScopeId,
        messageScrollerViewportRef.current
      )
      setWindowFindQueryState({ queryId: query.queryId, text: query.text, reexpanded })
    },
    [
      cancelPendingFindRefresh,
      currentPresentationScopeId,
      setWindowFindGroupOverrides,
      setWindowFindRowOverrides
    ]
  )
  useLayoutEffect(() => {
    windowFindHandlersRef.current = {
      onShow: showWindowFind,
      onHide: hideWindowFind,
      onQuery: handleWindowFindQuery,
      onRefreshDone: handleWindowFindRefreshDone
    }
  }, [handleWindowFindQuery, handleWindowFindRefreshDone, hideWindowFind, showWindowFind])
  useLayoutEffect(() => {
    if (windowFindOpen) revealFullTranscript()
  }, [currentPresentationScopeId, revealFullTranscript, windowFindOpen])
  useLayoutEffect(() => {
    if (
      !windowFindOpen ||
      partialHistory ||
      presentationBarrierIndex >= 0 ||
      transcriptWindow.entries.length !== conversationItems.length
    ) {
      return
    }
    const acknowledgedScope = windowFindAcknowledgedScopeRef.current
    if (!acknowledgedScope || acknowledgedScope.scopeId !== currentPresentationScopeId) {
      windowFindAcknowledgedScopeRef.current = { scopeId: currentPresentationScopeId }
      windowFindParticipantRef.current?.reportContentReady(currentPresentationScopeId)
    }
    if (isHydratingFindNotebookRuns) return
    const pendingAnchor = pendingQueryScrollAnchorRef.current
    if (pendingAnchor && pendingAnchor.scopeId === currentPresentationScopeId) {
      pendingQueryScrollAnchorRef.current = undefined
      restoreViewportScrollAnchor(messageScrollerViewportRef.current, pendingAnchor)
    }
    if (
      windowFindQueryState.queryId > 0 &&
      acknowledgedFindQueryIdRef.current !== windowFindQueryState.queryId
    ) {
      acknowledgedFindQueryIdRef.current = windowFindQueryState.queryId
      windowFindParticipantRef.current?.reportQueryReady({
        queryId: windowFindQueryState.queryId,
        reexpanded: windowFindQueryState.reexpanded
      })
    }
  }, [
    conversationItems.length,
    currentPresentationScopeId,
    isHydratingFindNotebookRuns,
    presentationBarrierIndex,
    transcriptWindow.entries.length,
    partialHistory,
    windowFindOpen,
    windowFindQueryState
  ])
  useLayoutEffect(() => {
    const target = pendingFindRefreshTargetRef.current
    if (!target) return
    pendingFindRefreshTargetRef.current = undefined
    if (!windowFindOpen || windowFindQuery.length === 0) return
    const viewport = messageScrollerViewportRef.current
    if (
      !expandedTargetContainsQuery(viewport, target, windowFindQuery, turnProcesses) ||
      !findVisibleMatchInViewport(viewport, windowFindQuery)
    ) {
      return
    }
    if (pendingFindRefreshFrameRef.current !== undefined) {
      window.cancelAnimationFrame(pendingFindRefreshFrameRef.current)
      pendingFindRefreshFrameRef.current = undefined
    }
    awaitingFindRefreshResetRef.current = true
    window.api?.window?.refreshWindowFind?.('reset')
  }, [
    expandedTurnState,
    windowFindTurnOverrides,
    expandedActivityGroupState,
    windowFindGroupOverrides,
    windowFindRowOverrides,
    activityExpansionOverrideState,
    windowFindOpen,
    windowFindQuery,
    turnProcesses
  ])
  // Brand-new conversation (nothing presented, no resume in flight): invite the first prompt with
  // a centered placeholder banner over the empty transcript area.
  const showEmptyConversationBanner =
    presentedConversationItems.length === 0 && !optimisticMessage && !isResumingSession
  const visibleMessageIds = presentedConversationItems.flatMap((item) =>
    item.type === 'message' ? [item.message.id] : []
  )
  const visibleMessageIdsKey = JSON.stringify(visibleMessageIds)
  const activeBranchMessageIds = useMemo(
    () =>
      new Set(
        conversationItems.flatMap((item) => (item.type === 'message' ? [item.message.id] : []))
      ),
    [conversationItems]
  )
  const responseByPromptMessageId = useMemo(
    () =>
      new Map(
        conversationItems.flatMap((item) =>
          item.type === 'message' &&
          item.message.role === 'agent' &&
          item.message.responseToMessageId
            ? [[item.message.responseToMessageId, item.message] as const]
            : []
        )
      ),
    [conversationItems]
  )
  const userTurnCount = presentedConversationItems.filter(
    (item) => item.type === 'message' && item.message.role === 'user'
  ).length
  const updateScrollToFirstMessageEligibility = useCallback((): boolean => {
    const viewport = messageScrollerViewportRef.current
    if (!viewport || viewport.clientHeight <= 0) {
      setScrollThresholdAllowsFirstMessage(false)
      return false
    }

    const maximumScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const hasEnoughConversation =
      userTurnCount >= SCROLL_TO_FIRST_MESSAGE_MIN_USER_TURNS ||
      viewport.scrollHeight >= viewport.clientHeight * SCROLL_TO_FIRST_MESSAGE_MIN_HEIGHT_VIEWPORTS
    const hasScrolledFarEnough =
      maximumScrollTop > 0 &&
      (viewport.scrollTop >= maximumScrollTop * SCROLL_TO_FIRST_MESSAGE_MIN_PROGRESS ||
        viewport.scrollTop >=
          viewport.clientHeight * SCROLL_TO_FIRST_MESSAGE_MIN_DISTANCE_VIEWPORTS)
    const eligible = hasEnoughConversation && hasScrolledFarEnough
    setScrollThresholdAllowsFirstMessage(eligible)
    return eligible
  }, [userTurnCount])
  const clearScrollToFirstMessageHideTimeout = useCallback((): void => {
    if (scrollToFirstMessageHideTimeoutRef.current !== undefined) {
      window.clearTimeout(scrollToFirstMessageHideTimeoutRef.current)
      scrollToFirstMessageHideTimeoutRef.current = undefined
    }
  }, [])
  const setScrollToFirstMessageRevealed = useCallback((revealed: boolean): void => {
    const button = scrollToFirstMessageButtonRef.current
    if (!button) return
    button.dataset.revealed = String(revealed)
    button.setAttribute('aria-hidden', String(!revealed))
    button.tabIndex = revealed ? 0 : -1
  }, [])
  const hideScrollToFirstMessage = useCallback((): void => {
    clearScrollToFirstMessageHideTimeout()
    if (scrollToFirstMessageFocusedRef.current) return
    setScrollToFirstMessageRevealed(false)
  }, [clearScrollToFirstMessageHideTimeout, setScrollToFirstMessageRevealed])
  const scheduleScrollToFirstMessageHide = useCallback((): void => {
    clearScrollToFirstMessageHideTimeout()
    if (scrollToFirstMessageHoveredRef.current || scrollToFirstMessageFocusedRef.current) return
    scrollToFirstMessageHideTimeoutRef.current = window.setTimeout(() => {
      scrollToFirstMessageHideTimeoutRef.current = undefined
      if (scrollToFirstMessageHoveredRef.current || scrollToFirstMessageFocusedRef.current) return
      setScrollToFirstMessageRevealed(false)
    }, SCROLL_TO_FIRST_MESSAGE_IDLE_TIMEOUT_MS)
  }, [clearScrollToFirstMessageHideTimeout, setScrollToFirstMessageRevealed])
  const revealScrollToFirstMessage = useCallback((): void => {
    setScrollToFirstMessageRevealed(true)
    scheduleScrollToFirstMessageHide()
  }, [scheduleScrollToFirstMessageHide, setScrollToFirstMessageRevealed])
  const handleMessageScrollerScroll = (): void => {
    const viewport = messageScrollerViewportRef.current
    if (!viewport) return

    const lock = findRefreshScrollLockRef.current
    if (lock) {
      const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      const restoredTop = Math.max(0, Math.min(lock.scrollTop, maxScrollTop))
      if (Math.abs(restoredTop - viewport.scrollTop) > 0.5) {
        if (typeof viewport.scrollTo === 'function') {
          viewport.scrollTo({ top: restoredTop, behavior: 'auto' })
        } else {
          viewport.scrollTop = restoredTop
        }
      }
      previousMessageScrollerScrollTopRef.current = viewport.scrollTop
      return
    }

    const previousScrollTop = previousMessageScrollerScrollTopRef.current
    previousMessageScrollerScrollTopRef.current = viewport.scrollTop
    const eligible = updateScrollToFirstMessageEligibility()
    transcriptWindow.expandAtScrollEdge(previousScrollTop)
    if (
      viewport.scrollTop < previousScrollTop &&
      (eligible || scrollToFirstMessageFocusedRef.current)
    )
      revealScrollToFirstMessage()
    else if (viewport.scrollTop > previousScrollTop) hideScrollToFirstMessage()
  }
  useLayoutEffect(() => {
    updateScrollToFirstMessageEligibility()
  }, [currentSessionId, updateScrollToFirstMessageEligibility, visibleMessageIdsKey])
  useEffect(() => {
    if (statusAllowsScrollToFirstMessage) return
    scrollToFirstMessageHoveredRef.current = false
    scrollToFirstMessageFocusedRef.current = false
    const frame = window.requestAnimationFrame(() => setScrollToFirstMessageFocused(false))
    return () => window.cancelAnimationFrame(frame)
  }, [statusAllowsScrollToFirstMessage])
  useLayoutEffect(() => {
    previousMessageScrollerScrollTopRef.current = messageScrollerViewportRef.current?.scrollTop ?? 0
    hideScrollToFirstMessage()
  }, [currentSessionId, hideScrollToFirstMessage])
  useEffect(() => clearScrollToFirstMessageHideTimeout, [clearScrollToFirstMessageHideTimeout])
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    let eligibilityFrame = 0
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(eligibilityFrame)
      eligibilityFrame = window.requestAnimationFrame(updateScrollToFirstMessageEligibility)
    })
    const viewport = messageScrollerViewportRef.current
    const content = messageScrollerContentRef.current
    if (viewport) observer.observe(viewport)
    if (content) observer.observe(content)
    return () => {
      window.cancelAnimationFrame(eligibilityFrame)
      observer.disconnect()
    }
  }, [currentSessionId, updateScrollToFirstMessageEligibility])
  const showScrollToFirstMessage =
    statusAllowsScrollToFirstMessage &&
    (scrollThresholdAllowsFirstMessage || scrollToFirstMessageFocused)
  const handleVisibleMessageSnapshotCommit = useCallback(
    (scopeId: string | undefined, messageIds: Set<string>): void => {
      setVisibleMessageSnapshot({ scopeId, messageIds })
    },
    []
  )
  const handleMessagePresentationChange = useCallback(
    (messageId: string, presenting: boolean): void => {
      setMessagePresentationState((currentState) => {
        const currentMessageIds =
          currentState.scopeId === currentPresentationScopeId
            ? currentState.messageIds
            : new Set<string>()
        if (currentMessageIds.has(messageId) === presenting) return currentState

        const nextMessageIds = new Set(currentMessageIds)
        if (presenting) nextMessageIds.add(messageId)
        else nextMessageIds.delete(messageId)
        return { scopeId: currentPresentationScopeId, messageIds: nextMessageIds }
      })
    },
    [currentPresentationScopeId]
  )
  const durablePlanOwnerActivityId = useMemo(
    () => findDurablePlanOwnerActivityId(activeSession, rawConversationItems),
    [activeSession, rawConversationItems]
  )
  const latestScheduleFooterId = fullConversationItems.findLast(
    (item) => item.type === 'turn-completion'
  )?.id
  // Visible and announced completion share the same turn-level timeline authority.
  const assistantFooterMessageIds = useMemo(() => {
    return new Set(
      conversationItems.flatMap((item) =>
        item.type === 'turn-completion' ? [item.message.id] : []
      )
    )
  }, [conversationItems])
  const ownsSendPresentation =
    optimisticMessage ||
    hasRetainedSendPreparation ||
    (latestSendMessageId && messageSendRecoveries?.get(latestSendMessageId)?.status === 'retrying')
  const agentLoadingPhase = ownsSendPresentation
    ? 'hidden'
    : getAgentLoadingPhase(activeSession, { credentialPending, sendPreparing })
  const [terminalAnnouncement, setTerminalAnnouncement] = useState<
    TerminalAnnouncement | undefined
  >()
  const terminalMessageSnapshotRef = useRef<TerminalMessageSnapshot>({
    scopeId: undefined,
    statuses: new Map()
  })

  // Persisted terminal messages are history, not live events. Establish a fresh snapshot whenever
  // the visible session/branch changes, then announce only terminal states observed afterwards.
  useEffect(() => {
    const terminalMessages = (activeSession?.messages ?? []).filter(
      (message) => message.role === 'agent' && assistantFooterMessageIds.has(message.id)
    )
    const nextStatuses = new Map(
      terminalMessages.map((message) => [message.id, message.status] as const)
    )
    const previousSnapshot = terminalMessageSnapshotRef.current
    let nextAnnouncement: TerminalAnnouncement | undefined

    if (currentPresentationScopeId && previousSnapshot.scopeId === currentPresentationScopeId) {
      for (const message of terminalMessages) {
        if (
          (message.status === 'complete' || message.status === 'error') &&
          previousSnapshot.statuses.get(message.id) !== message.status
        ) {
          nextAnnouncement = { messageId: message.id, status: message.status }
        }
      }
    }

    terminalMessageSnapshotRef.current = {
      scopeId: currentPresentationScopeId,
      statuses: nextStatuses
    }
    if (previousSnapshot.scopeId !== currentPresentationScopeId) {
      setTerminalAnnouncement(undefined)
    } else if (nextAnnouncement) {
      setTerminalAnnouncement(nextAnnouncement)
    }
  }, [activeSession?.messages, assistantFooterMessageIds, currentPresentationScopeId])

  // Legacy sessions synthesize one runtime identity from session-level fields; hoist it so a
  // per-chunk transcript rebuild keeps the same reference and memoized message items can bail out.
  const legacyAgentBackendId = activeSession?.agentBackendId
  const legacyAgentModel = activeSession?.agentModel
  const legacyRuntimeIdentity = useMemo(
    () =>
      legacyAgentBackendId || legacyAgentModel
        ? { backendId: legacyAgentBackendId, model: legacyAgentModel }
        : undefined,
    [legacyAgentBackendId, legacyAgentModel]
  )
  const { conversationMessageById, runtimeSegmentById, revisionsByRootMessageId } = useMemo(() => {
    const messageById = new Map(conversationGraph?.messages.map((message) => [message.id, message]))
    const segmentById = new Map(
      conversationGraph?.runtimeSegments.map((segment) => [segment.id, segment])
    )
    const revisionsByRoot = new Map<string, ConversationMessageNode[]>()
    for (const message of conversationGraph?.messages ?? []) {
      if (message.role !== 'user' || !message.revisionRootMessageId) continue
      const revisions = revisionsByRoot.get(message.revisionRootMessageId) ?? []
      revisions.push(message)
      revisionsByRoot.set(message.revisionRootMessageId, revisions)
    }
    for (const revisions of revisionsByRoot.values()) {
      revisions.sort(
        (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)
      )
    }
    return {
      conversationMessageById: messageById,
      runtimeSegmentById: segmentById,
      revisionsByRootMessageId: revisionsByRoot
    }
  }, [conversationGraph])
  const transcriptMessageById = useMemo(
    () => new Map(activeSession?.messages.map((message) => [message.id, message]) ?? []),
    [activeSession?.messages]
  )

  // Counts the user turns after each message; the destructive-resend warning keys off turns, not
  // raw message count, so a single follow-up turn stays warning-free.
  const subsequentTurnCountByMessageId = useMemo(() => {
    const counts = new Map<string, number>()
    let subsequentTurns = 0
    for (let index = (activeSession?.messages.length ?? 0) - 1; index >= 0; index -= 1) {
      const message = activeSession?.messages[index]
      if (!message) continue
      counts.set(message.id, subsequentTurns)
      if (message.role === 'user') subsequentTurns += 1
    }
    return counts
  }, [activeSession?.messages])

  // Unbound completed jobs: jobs not found in any activity rawOutput — go into timeline
  const unboundCompletedJobs = useMemo((): JobSummary[] => {
    const terminalStatuses = new Set(['success', 'failed', 'timeout', 'error'])
    return sessionJobs.filter((j) => !boundJobIds.has(j.job_id) && terminalStatuses.has(j.status))
  }, [sessionJobs, boundJobIds])

  // Assign each unbound completed job to exactly one slot in the conversation timeline so
  // it is rendered at most once.  A job is placed immediately before the first conversation
  // item whose createdAt is GREATER than the job's created_at; if no such item exists the
  // job falls into the "trailing" slot rendered after all conversation items.
  //
  // Using an index-keyed Map (item index → jobs[]) instead of per-render filter on the full
  // array is the key correctness fix: every job is consumed by a single pass and never
  // re-matched against later items.
  const { jobSlotsByItemIndex, trailingJobs } = useMemo(() => {
    const sorted = [...unboundCompletedJobs].sort((a, b) => a.created_at - b.created_at)
    const byIndex = new Map<number, JobSummary[]>()
    const trailing: JobSummary[] = []

    let conversationIndex = 0
    for (const job of sorted) {
      // Both arrays are chronological, so advance one cursor instead of rescanning the timeline.
      while (
        conversationIndex < conversationItems.length &&
        conversationItems[conversationIndex].createdAt <= job.created_at
      ) {
        conversationIndex += 1
      }
      const insertBeforeIndex =
        conversationIndex < conversationItems.length ? conversationIndex : -1
      if (insertBeforeIndex === -1) {
        // No later item — job goes in the trailing slot.
        trailing.push(job)
      } else {
        const existing = byIndex.get(insertBeforeIndex) ?? []
        existing.push(job)
        byIndex.set(insertBeforeIndex, existing)
      }
    }

    return { jobSlotsByItemIndex: byIndex, trailingJobs: trailing }
  }, [unboundCompletedJobs, conversationItems])

  // Transient "no longer available" pill shown when a mention target can't be opened.
  const [mentionNotice, setMentionNotice] = useState<string | null>(null)
  const mentionNoticeTimerRef = useRef<number | undefined>(undefined)

  // Clears any pending auto-dismiss timer so unmounting never fires setState on a dead component.
  useEffect(
    () => () => {
      if (mentionNoticeTimerRef.current !== undefined) {
        window.clearTimeout(mentionNoticeTimerRef.current)
      }
    },
    []
  )

  // Shows a transient notice and schedules its auto-dismiss, replacing any in-flight timer.
  const showMentionNotice = useCallback((message: string): void => {
    if (mentionNoticeTimerRef.current !== undefined) {
      window.clearTimeout(mentionNoticeTimerRef.current)
    }

    setMentionNotice(message)
    mentionNoticeTimerRef.current = window.setTimeout(() => {
      setMentionNotice(null)
      mentionNoticeTimerRef.current = undefined
    }, MENTION_NOTICE_TIMEOUT_MS)
  }, [])

  // Routes a generated-file click to the preview workbench, scoped to the active session.
  // These handlers stay referentially stable so memoized message items can skip re-rendering.
  const onPreviewArtifact = useCallback(
    (artifact: MessageArtifact): void => {
      if (currentSessionId) previewArtifact(artifact, currentSessionId, currentProjectId)
    },
    [currentProjectId, currentSessionId]
  )

  const onPreviewArtifactModal = useCallback(
    (artifact: MessageArtifact): void => {
      if (currentSessionId) previewArtifactModal(artifact, currentSessionId, currentProjectId)
    },
    [currentProjectId, currentSessionId]
  )

  // Routes a sent-message upload click to the preview workbench for the active session.
  const onPreviewUploadAttachment = useCallback(
    (attachment: MessageUploadAttachment): void => {
      if (currentSessionId) {
        previewUploadAttachment(attachment, currentSessionId, currentProjectId)
      }
    },
    [currentProjectId, currentSessionId]
  )

  // Opens an artifact mention in the preview panel, probing existence first so a stale link warns.
  const onPreviewMentionArtifact = useCallback(
    async (part: ArtifactMentionPart): Promise<void> => {
      if (!currentSessionId) return
      if (part.source === 'linked-folder') {
        // Linked-folder mentions resolve through the granted-roots store: the root's absolute path
        // plus the mention's relative path gives the local file to preview. A revoked root keeps
        // the "not available" notice.
        const grantedState = useGrantedFoldersStore.getState()
        const roots = grantedState.loaded
          ? grantedState.roots
          : await grantedState.refresh().catch(() => [])
        const root = roots.find((candidate) => candidate.id === part.rootId)
        if (!root) {
          showMentionNotice('Linked-folder files are not available until the folder is connected.')
          return
        }
        usePreviewWorkbenchStore.getState().upsertAndActivateItem(
          createPreviewFileItemFromLocal({
            sessionId: currentSessionId,
            path: resolveLocalPath(root.path, part.relativePath, window.api.platform),
            name: part.name
          })
        )
        return
      }

      const read =
        part.source === 'upload' ? window.api.uploads.readPreview : window.api.artifacts.readPreview

      try {
        await read({
          ...createPreviewRequestScope({
            projectId: currentProjectId,
            sessionId: currentSessionId,
            source: part.source,
            path: part.path
          }),
          path: part.path,
          maxBytes: 1,
          encoding: 'utf8'
        })
      } catch {
        showMentionNotice(`"${part.name}" is no longer available.`)
        return
      }

      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(
          createPreviewFileItemFromMention(part, currentSessionId, currentProjectId)
        )
    },
    [currentProjectId, currentSessionId, showMentionNotice]
  )

  // Reveal Skill details beside the conversation, warning when the Skill no longer exists.
  const onOpenSkillMention = useCallback(
    async (skillId: string, name: string): Promise<void> => {
      const projectId = useNavigationStore.getState().activeProjectId
      const detail = await window.api.settings.getSkillDetail(skillId).catch(() => null)
      if (useNavigationStore.getState().activeProjectId !== projectId) return

      if (!detail) {
        showMentionNotice(`Skill "${name}" is no longer available.`)
        return
      }

      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(createProjectMarketplacePreviewItem({ resource: 'skills', skillId }))
    },
    [showMentionNotice]
  )

  const getWindowFindGroupOverride = (groupId: string): boolean | undefined =>
    windowFindOpen &&
    windowFindGroupOverrides.sessionId === currentSessionId &&
    windowFindGroupOverrides.query === windowFindQuery
      ? windowFindGroupOverrides.overrides.get(groupId)
      : undefined

  const isActivityGroupExpanded = (groupId: string): boolean => {
    const findOverride = getWindowFindGroupOverride(groupId)
    if (findOverride !== undefined) return findOverride
    return (
      (windowFindOpen && windowFindMatches.matchedActivityGroupIds.has(groupId)) ||
      expandedActivityGroups.has(groupId)
    )
  }

  // Toggles a whole adjacent tool-activity group without affecting other sessions.
  const toggleActivityGroup = (groupId: string): void => {
    const nextExpanded = !isActivityGroupExpanded(groupId)
    if (
      nextExpanded &&
      windowFindSyncRef.current.open &&
      windowFindSyncRef.current.query.length > 0
    ) {
      pendingFindRefreshTargetRef.current = { kind: 'group', id: groupId }
    }
    if (windowFindOpen) {
      setWindowFindGroupOverrides((currentState) => {
        const overrides = new Map(
          currentState.sessionId === currentSessionId && currentState.query === windowFindQuery
            ? currentState.overrides
            : []
        )
        if (overrides.get(groupId) === nextExpanded) return currentState
        overrides.set(groupId, nextExpanded)
        return {
          sessionId: currentSessionId,
          query: windowFindQuery,
          overrides
        }
      })
      return
    }
    setExpandedActivityGroupState((currentState) => {
      const currentGroupIds =
        currentState.sessionId === currentSessionId ? currentState.groupIds : new Set<string>()
      const nextGroupIds = new Set(currentGroupIds)

      if (nextGroupIds.has(groupId)) {
        nextGroupIds.delete(groupId)
      } else {
        nextGroupIds.add(groupId)
      }

      return {
        sessionId: currentSessionId,
        groupIds: nextGroupIds
      }
    })
  }

  // Records the user's explicit expansion choice for a single tool-activity detail row.
  const toggleActivityRow = useCallback(
    (activityId: string, nextExpanded: boolean): void => {
      if (
        nextExpanded &&
        windowFindSyncRef.current.open &&
        windowFindSyncRef.current.query.length > 0
      ) {
        pendingFindRefreshTargetRef.current = { kind: 'row', id: activityId }
      }
      if (windowFindOpen) {
        setWindowFindRowOverrides((currentState) => {
          const overrides = new Map(
            currentState.sessionId === currentSessionId && currentState.query === windowFindQuery
              ? currentState.overrides
              : []
          )
          if (overrides.get(activityId) === nextExpanded) return currentState
          overrides.set(activityId, nextExpanded)
          return {
            sessionId: currentSessionId,
            query: windowFindQuery,
            overrides
          }
        })
        return
      }
      setActivityExpansionOverrideState((currentState) => {
        const currentOverrides =
          currentState.sessionId === currentSessionId ? currentState.overrides : {}

        return {
          sessionId: currentSessionId,
          overrides: {
            ...currentOverrides,
            [activityId]: nextExpanded
          }
        }
      })
    },
    [currentSessionId, setWindowFindRowOverrides, windowFindOpen, windowFindQuery]
  )

  // Opens the Session reviewer panel positioned at the finding the user clicked.
  // Only the "Go to transcript" button on a finding fires this; clicking the card itself does not.
  const handleGoToTranscript = (intent: GoToTranscriptIntent): void => {
    if (!currentSessionId) return
    openSessionReviewer(currentSessionId, intent)
  }

  // Re-runs the review for a specific (stale) turn — the actionable refresh the stale notice offers.
  // Unlike the composer's last-turn-only "Request review", this reaches any turn's review. The row is
  // grouped under review.turnMessageId (so a fix-loop review refreshes in place), but the audited
  // content is review.scope.turnMessageId — the turn whose bytes actually changed. Fire-and-forget:
  // a fresh review supersedes the stale one via reviewer:updated; concurrent runs are deduped in main.
  const handleRerunReview = async (review: ReviewWithChecks): Promise<boolean> => {
    try {
      const result = await window.api.reviewer.run({
        sessionId: review.sessionId,
        turnMessageId: review.turnMessageId,
        scopeTurnMessageId: review.scope.turnMessageId,
        scopeMessageBranchId: review.scope.messageBranchId,
        projectId: review.projectId,
        mainSessionId: review.sessionId,
        // Explicit user Re-run: bypass main's auto-only per-turn idempotency so the stale/error review
        // is genuinely re-run rather than refused as already-reviewed.
        origin: 'manual'
      })
      return result?.started ?? false
    } catch {
      return false
    }
  }

  const forkBoundaryItemId = resolveForkBoundaryItemId(activeSession, conversationItems)
  const forkDivider = (itemId: string): ReactNode =>
    forkSourceContent && itemId === forkBoundaryItemId ? (
      <MessageScrollerItem messageId={`fork-source-${currentSessionId}`} className="min-w-0">
        <div className="mx-auto w-full max-w-4xl px-4 py-3 md:px-6">{forkSourceContent}</div>
      </MessageScrollerItem>
    ) : null

  const transcriptEntries = transcriptWindow.entries.flatMap((entry) => {
    const process = turnProcesses.get(entry.item.id)
    return process?.itemIds[0] === entry.item.id
      ? [
          { ...entry, processHeader: true },
          ...(isTurnExpanded(process.promptMessageId) ? [{ ...entry, processHeader: false }] : [])
        ]
      : [{ ...entry, processHeader: false }]
  })

  return (
    <WorkspaceCollapsibleAnimationProvider enabled={!windowFindOpen}>
      <TooltipProvider
        key={activeSession?.id ?? 'empty-conversation'}
        delayDuration={200}
        skipDelayDuration={300}
      >
        <MessageScrollerProvider
          key={activeSession?.id ?? 'empty-conversation'}
          autoScroll={autoScroll}
          defaultScrollPosition="last-anchor"
          scrollPreviousItemPeek={64}
        >
          <MessageScrollerFollowIntent
            active={scrollIntentActive}
            onChange={onScrollFollowingChange}
            onScrollStateChange={handleScrollStateChange}
          />
          <MessageScroller className="relative min-h-0 flex-1 bg-bg-10">
            <AnnotationMessageReveal
              target={
                annotationScrollTarget?.sessionId === currentSessionId
                  ? annotationScrollTarget
                  : undefined
              }
            />
            <SearchMessageReveal
              target={
                searchFocus?.navigationRevision === navigationRevision &&
                searchFocus.projectId === currentProjectId &&
                searchFocus.sessionId === currentSessionId &&
                (!turnProcesses.has(searchFocus.messageId) ||
                  isTurnExpanded(turnProcesses.get(searchFocus.messageId)!.promptMessageId)) &&
                transcriptWindow.entries.some(
                  ({ item }) => item.type === 'message' && item.message.id === searchFocus.messageId
                )
                  ? searchFocus
                  : undefined
              }
              viewport={messageScrollerViewport}
              onRevealed={handleMessageScrollerScroll}
            />
            <WorkspaceRunMarks
              key={currentPresentationScopeId}
              items={presentedConversationItems}
              viewport={messageScrollerViewport}
              onRevealMessage={presentationBarrierIndex >= 0 ? undefined : revealTranscriptItem}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-bg-10 to-bg-10/0"
            />
            {showEmptyConversationBanner ? (
              <EmptyConversationBanner
                onStartResearch={onStartResearch}
                researchTitle={researchTitle}
                sessionImport={sessionImport}
              />
            ) : null}
            <MessageScrollerViewport
              ref={handleMessageScrollerViewportRef}
              aria-label={t('Conversation')}
              onScroll={(event) => {
                if (event.target === event.currentTarget) handleMessageScrollerScroll()
              }}
              onWheel={(event) => {
                if (!event.defaultPrevented && !event.ctrlKey) {
                  clearFindRefreshScrollLock()
                  if (event.deltaY < 0) transcriptWindow.recordUserScroll()
                }
              }}
              onTouchMove={(event) => {
                if (!event.defaultPrevented) {
                  clearFindRefreshScrollLock()
                  transcriptWindow.recordUserScroll()
                }
              }}
              onPointerDown={(event) => {
                if (!event.defaultPrevented && event.target === event.currentTarget) {
                  clearFindRefreshScrollLock()
                  transcriptWindow.recordUserScroll(true)
                }
              }}
              onPointerUp={transcriptWindow.finishUserScroll}
              onPointerCancel={transcriptWindow.finishUserScroll}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  (event.target instanceof HTMLElement &&
                    event.target.closest(
                      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
                    ))
                )
                  return
                if (
                  ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(
                    event.key
                  ) ||
                  event.key === ' '
                ) {
                  clearFindRefreshScrollLock()
                }
                if (
                  ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
                  (event.key === ' ' && event.shiftKey)
                ) {
                  transcriptWindow.recordUserScroll()
                }
              }}
            >
              {/* No wrapper div: message-scroller only measures/anchors Content's direct children. */}
              <MessageScrollerContent
                ref={messageScrollerContentRef}
                className={cn(
                  'mx-auto w-full max-w-4xl gap-0 px-4 pb-[56px]',
                  // Find and history navigation need final row heights. History remains
                  // bounded by the transcript window; the following tail still defers layout.
                  (windowFindOpen || !transcriptWindow.isFollowingEnd) &&
                    '[&>[data-message-id]]:[content-visibility:visible]'
                )}
              >
                {historyLoadFailedSessionId && historyLoadFailedSessionId === currentSessionId ? (
                  <MessageScrollerItem
                    messageId={`history-error-${currentSessionId}`}
                    className="min-w-0"
                  >
                    <Alert
                      level="warning"
                      description={t('Could not load conversation history.')}
                      actions={{
                        primary: { label: t('Retry'), onClick: () => void ensureFullHistory() }
                      }}
                    />
                  </MessageScrollerItem>
                ) : null}
                {activeSession?.historyPage ? (
                  <MessageScrollerItem
                    messageId={`history-load-${activeSession.id}`}
                    className="min-w-0"
                  >
                    <SessionHistoryLoadButton
                      onRequestEarlier={() => {
                        requestedEarlierPage.current = {
                          scopeId: currentPresentationScopeId,
                          page: activeSession.historyPage
                        }
                      }}
                      viewport={messageScrollerViewport}
                      key={currentPresentationScopeId}
                      session={activeSession}
                    />
                  </MessageScrollerItem>
                ) : null}
                {reviewLoadError ? (
                  <MessageScrollerItem
                    messageId={`review-load-error-${currentSessionId ?? 'unknown'}`}
                    className="min-w-0"
                  >
                    <Alert
                      level="warning"
                      role="alert"
                      className="mx-4 mb-2 w-auto md:mx-6"
                      description={t('Could not load review history.')}
                      actions={{
                        primary: {
                          label: t('Retry'),
                          onClick: () => {
                            if (currentSessionId)
                              void loadReviewsForSession(currentSessionId, currentProjectId)
                          }
                        }
                      }}
                    />
                  </MessageScrollerItem>
                ) : null}
                {jobHydration.error ? (
                  <MessageScrollerItem
                    messageId={`job-load-error-${currentSessionId ?? 'unknown'}`}
                    className="min-w-0"
                  >
                    <Alert
                      level="warning"
                      role="alert"
                      className="mx-4 mb-2 w-auto md:mx-6"
                      description={t('Unable to load remote jobs.')}
                      actions={{ primary: { label: t('Retry'), onClick: jobHydration.retry } }}
                    />
                  </MessageScrollerItem>
                ) : null}
                <VisibleMessageSnapshotCommit
                  scopeId={currentPresentationScopeId}
                  messageIdsKey={visibleMessageIdsKey}
                  onCommit={handleVisibleMessageSnapshotCommit}
                />
                {/* Messages and tool activities share one sorted transcript timeline. */}
                {transcriptEntries.map(({ item, itemIndex, processHeader }, entryIndex) => {
                  const process = turnProcesses.get(item.id)
                  const expanded = process ? isTurnExpanded(process.promptMessageId) : false
                  const disclosure =
                    processHeader && process ? (
                      <MessageScrollerItem
                        key={`process-${process.promptMessageId}`}
                        messageId={expanded ? `process-${process.promptMessageId}` : item.id}
                        className="min-w-0"
                      >
                        <div className="mx-4 border-b border-border-200 py-2 md:mx-6">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => setTurnExpanded(process.promptMessageId, !expanded)}
                            className="inline-flex items-center gap-2 rounded-sm py-1 text-sm text-text-300 hover:text-text-100 focus-visible:keyboard-focus"
                          >
                            <ChevronRight
                              aria-hidden="true"
                              className={cn(
                                'size-4 transition-transform motion-reduce:transition-none',
                                expanded && 'rotate-90'
                              )}
                            />
                            {t('{{count}} previous messages', {
                              count: process.messageCount,
                              defaultValue_one: '{{count}} previous message'
                            })}
                            {process.outcome === 'failed' ? (
                              <span className="text-status-failure-foreground dark:text-status-failure-dark-foreground">
                                {t('Failed')}
                              </span>
                            ) : null}
                          </button>
                        </div>
                      </MessageScrollerItem>
                    ) : null
                  if (processHeader) return disclosure
                  // Later text messages and their config-change dividers stay behind the
                  // presentation barrier. Tool, activity, and other non-message rows render
                  // in real time so their running state stays visible while the reply paces
                  // above them.
                  if (
                    presentationBarrierIndex >= 0 &&
                    itemIndex > presentationBarrierIndex &&
                    hidesBehindPresentationBarrier(item)
                  ) {
                    return null
                  }

                  if (item.type === 'message') {
                    const artifacts = artifactsForMessage(item.message)
                    // Jobs pre-assigned to this slot: each job appears in exactly one slot.
                    const jobsBeforeMessage = jobSlotsByItemIndex.get(itemIndex) ?? []
                    const messageNode = conversationMessageById.get(item.message.id)
                    const runtimeSegment = messageNode?.runtimeSegmentId
                      ? runtimeSegmentById.get(messageNode.runtimeSegmentId)
                      : undefined
                    // Legacy sessions synthesize this segment with a fallback framework. Keep only
                    // the session-level values that were actually persisted.
                    const synthesizedLegacyRuntime =
                      runtimeSegment?.id === `runtime-segment-${activeSession?.id}` &&
                      !activeSession?.agentFrameworkId
                    const runtimeIdentity = synthesizedLegacyRuntime
                      ? legacyRuntimeIdentity
                      : runtimeSegment
                    const isHumanUser = isHumanUserMessage(item.message)
                    const sendRecovery = messageSendRecoveries?.get(item.message.id)
                    const isPendingSend =
                      item.message.id === optimisticMessage?.id ||
                      sendRecovery?.status === 'retrying'
                    const canRetrySend =
                      sendRecovery?.status === 'failed' &&
                      sendRecovery.failure.messageBranchId === sendBranchId &&
                      item.message.id === latestSendMessageId &&
                      !optimisticMessage
                    const revisionRootMessageId = isHumanUser
                      ? messageNode?.revisionRootMessageId
                      : undefined
                    const revisions = revisionRootMessageId
                      ? (revisionsByRootMessageId.get(revisionRootMessageId) ?? [])
                      : []
                    const revisionIndex = revisions.findIndex(
                      (message) => message.id === item.message.id
                    )
                    const activateRevision = (index: number): (() => void) | undefined => {
                      if (packageLocked) return undefined
                      const revision = revisions[index]
                      return revision && activeSession
                        ? () =>
                            useSessionStore
                              .getState()
                              .activateMessageBranch(
                                activeSession.id,
                                revision.introducedOnBranchId
                              )
                        : undefined
                    }
                    const messageItemProps: EditableWorkspaceMessageItemProps = {
                      message: item.message,
                      ...(isPendingSend ? { sending: true, showUserActions: false } : {}),
                      sendRecovery,
                      canRetrySend,
                      retrySendDisabled: messageSendActions?.retryDisabled,
                      onRetrySend: messageSendActions?.onRetry,
                      onReportSendError: messageSendActions?.onReportError,
                      contentPaddingClassName: transcriptEntries[entryIndex - 1]?.processHeader
                        ? 'pt-2'
                        : undefined,
                      projectId: currentProjectId,
                      workspaceCwd: activeSession?.cwd,
                      notebookReference,
                      isPackageSession: Boolean(activeSession?.packageOrigin),
                      deletedDiscussionSourceId: activeSession?.deletedDiscussionSourceId,
                      onPreviewArtifact,
                      onPreviewArtifactModal,
                      onPreviewUploadAttachment,
                      onOpenSkillMention,
                      onOpenLibraryMention,
                      onPreviewMentionArtifact,
                      onSendEditedMessage,
                      onEditAnnotationTargetChange: isHumanUser
                        ? handleEditAnnotationTargetChange
                        : undefined,
                      annotationPort: annotationPortFor(
                        annotationsByMessageId.get(item.message.id) ?? EMPTY_TEXT_ANNOTATIONS
                      ),
                      canBranchInNewSession,
                      onBranchInNewSession,
                      reading: readingMessageId === item.message.id,
                      readStatus:
                        readingMessageId === item.message.id ? activeReadStatus : undefined,
                      readError: failedMessageId === item.message.id,
                      onReadAloud: answerSpeechEnabled ? handleReadAloud : undefined,
                      turnStartedAt: item.message.responseToMessageId
                        ? transcriptMessageById.get(item.message.responseToMessageId)?.createdAt
                        : undefined,
                      runtimeIdentity,
                      showAssistantFooter: item.message.role !== 'agent',
                      showUserInterruption: !showTurnOutcomes,
                      subsequentTurns: subsequentTurnCountByMessageId.get(item.message.id) ?? 0,
                      revisionNavigation:
                        revisionIndex >= 0 && revisions.length > 1
                          ? {
                              index: revisionIndex,
                              total: revisions.length,
                              disabledReason: revisionNavigationDisabledReason,
                              onPrevious: activateRevision(revisionIndex - 1),
                              onNext: activateRevision(revisionIndex + 1)
                            }
                          : undefined,
                      artifacts,
                      fileReferences:
                        fileReferencesByMessage.get(item.message.id) ?? EMPTY_FILE_REFERENCES,
                      reviewerCorrectionState: (() => {
                        const response = responseByPromptMessageId.get(item.message.id)
                        if (response?.status === 'complete') return 'completed'
                        if (response?.status === 'error') return 'failed'

                        const runIsActive =
                          activeSession?.activeRun?.promptMessageId === item.message.id &&
                          activeSession.status !== 'idle' &&
                          activeSession.status !== 'error'
                        if (runIsActive) return response ? 'responding' : 'waiting'
                        return 'failed'
                      })(),
                      disableScrollAnchor: windowFindOpen,
                      skipScrollAnchorOnMount
                    }
                    if (item.message.role === 'agent') {
                      const nextConversationItem = conversationItems[itemIndex + 1]
                      // Completed activity rows remain visible too. Any following activity row means
                      // this message is not replacing the trailing loading row and needs no reserve.
                      const hasFollowingActivityRow =
                        nextConversationItem?.type === 'activity' ||
                        nextConversationItem?.type === 'activity-group'
                      messageItemProps.onPresentationChange = handleMessagePresentationChange
                      messageItemProps.presentationSourceOpen =
                        itemIndex === conversationItems.length - 1
                      messageItemProps.presentationAnimateOnMount =
                        presentationScopeRemainedVisible &&
                        !visibleMessageSnapshot.messageIds.has(item.message.id)
                      messageItemProps.reserveLoadingRowHeight =
                        !hasFollowingActivityRow &&
                        !isResumingSession &&
                        agentLoadingPhase === 'hidden'
                    }

                    return (
                      <Fragment key={item.id}>
                        {/* Unbound completed jobs that belong chronologically before this message */}
                        {jobsBeforeMessage.map((job) => (
                          <MessageScrollerItem
                            key={`completed-job-${job.job_id}`}
                            messageId={`completed-job-${job.job_id}`}
                            className="min-w-0"
                          >
                            <div className="px-4 py-1 md:px-6">
                              <div className="mx-auto w-full max-w-4xl">
                                <CompletedJobCard job={job} onOpen={handleOpenJobDetail} />
                              </div>
                            </div>
                          </MessageScrollerItem>
                        ))}
                        {/* #1124: the composite key remounts the message row when the presentation
                          scope changes; the surrounding fragment keeps sibling rows stable. */}
                        {isHumanUser ? (
                          <EditableWorkspaceMessageItem
                            key={JSON.stringify([currentPresentationScopeId, item.id])}
                            {...messageItemProps}
                          />
                        ) : (
                          <WorkspaceMessageItem
                            key={JSON.stringify([currentPresentationScopeId, item.id])}
                            {...messageItemProps}
                            canEditMessage={false}
                          />
                        )}
                        {currentSessionId &&
                        item.message.role === 'agent' &&
                        !assistantFooterMessageIds.has(item.message.id) &&
                        !presentingMessageIds.has(item.message.id) ? (
                          <WorkspaceMessageReview
                            projectId={currentProjectId}
                            sessionId={currentSessionId}
                            turnMessageId={item.message.id}
                            activeBranchMessageIds={activeBranchMessageIds}
                            onGoToTranscript={handleGoToTranscript}
                            onRerun={activeSession?.packageOrigin ? undefined : handleRerunReview}
                          />
                        ) : null}
                        {forkDivider(item.id)}
                      </Fragment>
                    )
                  }

                  if (item.type === 'turn-completion') {
                    const promptMessage = item.message.responseToMessageId
                      ? transcriptMessageById.get(item.message.responseToMessageId)
                      : undefined
                    const messageNode = conversationMessageById.get(item.message.id)
                    const runtimeSegment = messageNode?.runtimeSegmentId
                      ? runtimeSegmentById.get(messageNode.runtimeSegmentId)
                      : undefined
                    const synthesizedLegacyRuntime =
                      runtimeSegment?.id === `runtime-segment-${activeSession?.id}` &&
                      !activeSession?.agentFrameworkId
                    const runtimeIdentity = synthesizedLegacyRuntime
                      ? legacyRuntimeIdentity
                      : runtimeSegment

                    return presentingMessageIds.has(item.message.id) ? null : (
                      <Fragment key={item.id}>
                        <MessageScrollerItem
                          messageId={item.id}
                          className="min-w-0"
                          disableContainment
                        >
                          {/* Match the loading row's 60px minimum so completion cannot pull
                            bottom-follow back after the final text has appeared. */}
                          <div className="min-h-[60px] px-4 pb-1 md:px-6">
                            <div className="mx-auto w-full max-w-[56rem]">
                              {item.message.responseToMessageId && (
                                <ScheduleMessageCards promptId={item.message.responseToMessageId} />
                              )}
                              {promptMessage?.role === 'user' &&
                                !promptMessage.attribution &&
                                promptMessage.turnOutcome?.kind === 'completed' &&
                                item.message.status === 'complete' &&
                                pastedSessionKey(promptMessage.content) && (
                                  <Alert
                                    level="warning"
                                    variant="inline"
                                    role="note"
                                    description={t(
                                      'Your message may contain a key that was sent to the model. Revoke it and create a new one on the provider’s site as soon as possible.'
                                    )}
                                  />
                                )}
                              <WorkspaceAssistantTurnCompletion
                                message={item.message}
                                // Only Main conversation opts into explicit turn authority; legacy
                                // and isolated Subagent footers retain their Message lifecycle.
                                turnOutcome={
                                  showTurnOutcomes ? promptMessage?.turnOutcome : undefined
                                }
                                turnStartedAt={promptMessage?.createdAt}
                                runtimeIdentity={runtimeIdentity}
                                canBranchInNewSession={canBranchInNewSession}
                                onBranchInNewSession={onBranchInNewSession}
                                reading={readingMessageId === item.message.id}
                                readStatus={
                                  readingMessageId === item.message.id
                                    ? activeReadStatus
                                    : undefined
                                }
                                readError={failedMessageId === item.message.id}
                                onReadAloud={answerSpeechEnabled ? handleReadAloud : undefined}
                              />
                              {(item.id === latestScheduleFooterId ||
                                promptMessage?.attribution?.feature === 'schedule') && (
                                <SessionScheduleBanner
                                  promptId={item.message.responseToMessageId}
                                  latest={item.id === latestScheduleFooterId}
                                />
                              )}
                            </div>
                          </div>
                        </MessageScrollerItem>
                        {currentSessionId ? (
                          <WorkspaceMessageReview
                            projectId={currentProjectId}
                            sessionId={currentSessionId}
                            turnMessageId={item.message.id}
                            activeBranchMessageIds={activeBranchMessageIds}
                            onGoToTranscript={handleGoToTranscript}
                            onRerun={activeSession?.packageOrigin ? undefined : handleRerunReview}
                          />
                        ) : null}
                        {forkDivider(item.id)}
                      </Fragment>
                    )
                  }

                  if (item.type === 'permission-denial') {
                    return (
                      <MessageScrollerItem key={item.id} messageId={item.id} className="min-w-0">
                        <div className="px-4 pb-1 pt-2 md:px-6">
                          <p className="mx-auto w-full max-w-[56rem] text-sm text-text-300">
                            {t('Permission was denied. The blocked actions were not performed.')}
                          </p>
                        </div>
                      </MessageScrollerItem>
                    )
                  }

                  if (item.type === 'turn-outcome') {
                    // Main-panel notices are opt-in; isolated Subagent transcripts keep their own
                    // Attempt status and error presentation.
                    if (!turnOutcomeActions) return null
                    return (
                      <MessageScrollerItem key={item.id} messageId={item.id} className="min-w-0">
                        <div className="px-4 pb-1 md:px-6">
                          <div className="mx-auto w-full max-w-[56rem]">
                            <HistoricalTurnOutcome
                              promptMessageId={item.promptMessageId}
                              outcome={item.outcome}
                              actions={turnOutcomeActions}
                            />
                          </div>
                        </div>
                      </MessageScrollerItem>
                    )
                  }

                  if (item.type === 'subagent-message') {
                    return (
                      <MessageScrollerItem key={item.id} messageId={item.id} className="min-w-0">
                        <div className="px-4 pb-1 pt-3 md:px-6">
                          <div className="mx-auto w-full max-w-[56rem]">
                            <WorkspaceSubagentMessageRow
                              message={item.message}
                              revealRequest={
                                sessionItemRevealRequest?.itemType === 'subagent-message' &&
                                sessionItemRevealRequest.itemId === item.message.messageId
                                  ? sessionItemRevealRequest
                                  : undefined
                              }
                              annotationPort={annotationPortFor(activeTextAnnotations)}
                              onOpenSource={() => {
                                if (!currentSessionId) return
                                usePreviewWorkbenchStore
                                  .getState()
                                  .upsertAndActivateItem(
                                    createSessionSubagentsPreviewItem(
                                      currentSessionId,
                                      currentProjectId,
                                      item.message.sourceFrameId
                                    )
                                  )
                              }}
                            />
                          </div>
                        </div>
                      </MessageScrollerItem>
                    )
                  }

                  if (item.type === 'handoff') {
                    const request = { sessionId: item.sessionId, id: item.handoffId }
                    return (
                      <MessageScrollerItem key={item.id} messageId={item.id} className="min-w-0">
                        <div className="px-4 pb-1 pt-3 md:px-6">
                          <div className="mx-auto w-full max-w-[56rem]">
                            <HandoffLifecycleStatus
                              key={JSON.stringify([item.handoffId, item.phase === 'failed'])}
                              handoff={item}
                              onRetry={onRetryHandoff && (() => onRetryHandoff(request))}
                              onCancel={onCancelHandoff && (() => onCancelHandoff(request))}
                            />
                          </div>
                        </div>
                      </MessageScrollerItem>
                    )
                  }

                  if (item.type === 'plan-activity') {
                    return (
                      <WorkspacePlanActivityRecord
                        key={item.id}
                        activity={item.activity}
                        hasDurablePlanAuthority={item.activity.id === durablePlanOwnerActivityId}
                        revealRequest={
                          sessionItemRevealRequest?.itemType === 'plan' &&
                          sessionItemRevealRequest.itemId === item.activity.id
                            ? sessionItemRevealRequest
                            : undefined
                        }
                        annotationPort={annotationPortFor(activeTextAnnotations)}
                      />
                    )
                  }

                  if (item.type === 'compaction-activity') {
                    return (
                      <WorkspaceContextCompactionActivityRow
                        key={item.id}
                        activity={item.activity}
                      />
                    )
                  }

                  if (item.type === 'session-config-change') {
                    return (
                      <WorkspaceSessionConfigChangeRow
                        key={item.id}
                        id={item.id}
                        agentTarget={item.agentTarget}
                      />
                    )
                  }

                  if (item.type === 'activity') {
                    if (!item.activity.elicitation) return null
                    const elicitationRequest =
                      pendingElicitations.find(
                        (request) => request.toolCallId === item.activity.id
                      ) ??
                      (activeSession && item.activity.elicitation.durable
                        ? {
                            requestId: item.activity.elicitation.durable.requestId,
                            sessionId: activeSession.id,
                            toolCallId: item.activity.id,
                            message: item.activity.elicitation.message,
                            fields: item.activity.elicitation.fields,
                            durable: item.activity.elicitation.durable
                          }
                        : undefined)
                    return (
                      <MessageScrollerItem key={item.id} messageId={item.id} className="min-w-0">
                        <div className="px-4 pb-1 pt-3 md:px-6">
                          <div className="mx-auto w-full max-w-4xl">
                            <WorkspaceElicitationCard
                              key={elicitationRequest?.requestId ?? item.activity.id}
                              elicitation={item.activity.elicitation}
                              request={elicitationRequest}
                              onReveal={
                                pendingElicitationControl?.activityId === item.activity.id
                                  ? pendingElicitationControl.onReveal
                                  : undefined
                              }
                              variant={
                                item.activity.elicitation.state === 'pending'
                                  ? 'pending-placeholder'
                                  : 'default'
                              }
                              annotationPort={
                                item.activity.elicitation.durable
                                  ? annotationPortFor(activeTextAnnotations)
                                  : undefined
                              }
                              annotationItemId={item.activity.id}
                              revealRequest={
                                sessionItemRevealRequest?.itemType === 'elicitation' &&
                                sessionItemRevealRequest.itemId === item.activity.id
                                  ? sessionItemRevealRequest
                                  : undefined
                              }
                            />
                          </div>
                        </div>
                      </MessageScrollerItem>
                    )
                  }

                  return (
                    <ImageToolPreviewContext.Provider
                      key={item.id}
                      value={{
                        projectId: activeSession?.projectId,
                        sessionId: activeSession?.id
                      }}
                    >
                      <WorkspaceActivityGroup
                        allowFolderAccess={Boolean(
                          activeSession &&
                          activeSession.contentLoaded !== false &&
                          !activeSession.packageOrigin
                        )}
                        group={item}
                        isExpanded={isActivityGroupExpanded(item.id)}
                        animate={!windowFindOpen}
                        onToggleGroup={toggleActivityGroup}
                        expansionOverrides={effectiveActivityExpansionOverrides}
                        onToggleRow={toggleActivityRow}
                        notebookRunRetries={notebookRunRetries}
                        notebookReference={notebookReference}
                        notebookRunsById={notebookRunsById}
                        onNotebookRunNearViewport={handleNotebookRunNearViewport}
                        permission={activeSession?.runtimeContext?.permission}
                        jobsByActivityId={jobsByActivityId}
                        onOpenJobDetail={handleOpenJobDetail}
                        annotationPort={activityAnnotationPort}
                        revealRequest={
                          sessionItemRevealRequest?.itemType === 'tool-activity'
                            ? sessionItemRevealRequest
                            : undefined
                        }
                      />
                    </ImageToolPreviewContext.Provider>
                  )
                })}

                {/* Render any remaining unbound completed jobs after all conversation items */}
                {transcriptWindow.end === conversationItems.length
                  ? trailingJobs.map((job) => (
                      <MessageScrollerItem
                        key={`completed-job-${job.job_id}`}
                        messageId={`completed-job-${job.job_id}`}
                        className="min-w-0"
                      >
                        <div className="px-4 py-1 md:px-6">
                          <div className="mx-auto w-full max-w-4xl">
                            <CompletedJobCard job={job} onOpen={handleOpenJobDetail} />
                          </div>
                        </div>
                      </MessageScrollerItem>
                    ))
                  : null}

                {presentationBarrierIndex < 0 ? trailingContent : null}

                {transcriptWindow.end === conversationItems.length &&
                isResumingSession &&
                activeSession ? (
                  <WorkspaceAgentLoadingRow
                    sessionId={activeSession.id}
                    phase="resuming"
                    visiblePermissionPending={visiblePermissionPending}
                  />
                ) : transcriptWindow.end === conversationItems.length &&
                  agentLoadingPhase !== 'hidden' &&
                  activeSession ? (
                  <WorkspaceAgentLoadingRow
                    sessionId={activeSession.id}
                    phase={agentLoadingPhase}
                    agentStatus={activeSession.agentStatus}
                    visiblePermissionPending={
                      visiblePermissionPending || activeSession.status === 'waiting-plan-approval'
                    }
                  />
                ) : null}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <TranscriptEndSync
              scopeId={currentPresentationScopeId}
              itemCount={conversationItems.length}
              mountedItemCount={transcriptWindow.entries.length}
              following={transcriptWindow.isFollowingEnd}
            />

            {showScrollToFirstMessage ? (
              <MessageScrollerButton
                ref={scrollToFirstMessageButtonRef}
                direction="start"
                behavior="instant"
                onClick={() => {
                  const firstMessage = conversationItems.find((item) => item.type === 'message')
                  if (firstMessage?.type === 'message') {
                    transcriptWindow.revealMessage(firstMessage.message.id)
                  }
                }}
                onPointerEnter={() => {
                  scrollToFirstMessageHoveredRef.current = true
                  clearScrollToFirstMessageHideTimeout()
                }}
                onPointerLeave={() => {
                  scrollToFirstMessageHoveredRef.current = false
                  scheduleScrollToFirstMessageHide()
                }}
                onFocusCapture={() => {
                  scrollToFirstMessageFocusedRef.current = true
                  setScrollToFirstMessageFocused(true)
                  clearScrollToFirstMessageHideTimeout()
                }}
                onBlurCapture={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget)) return
                  scrollToFirstMessageFocusedRef.current = false
                  setScrollToFirstMessageFocused(false)
                  scheduleScrollToFirstMessageHide()
                }}
                aria-label={t('Scroll to first message')}
                aria-hidden="true"
                data-revealed="false"
                tabIndex={-1}
                size="default"
                className="z-20 gap-1 rounded-full border-transparent bg-bg-000 px-3 text-sm shadow-card transition-[translate,scale,opacity] hover:bg-bg-200 data-[direction=start]:top-3 data-[revealed=false]:pointer-events-none data-[revealed=false]:-translate-y-2 data-[revealed=false]:opacity-0 motion-reduce:transition-none [&_svg]:size-3.5"
              >
                <ArrowDownIcon aria-hidden="true" />
                <span>{t('First message')}</span>
              </MessageScrollerButton>
            ) : null}

            <MessageScrollerButton
              aria-label={t('Scroll to end')}
              behavior="instant"
              onClick={() => {
                // The primitive's click handler measures the end immediately after this callback.
                flushSync(() => {
                  onScrollFollowingChange?.(true)
                  transcriptWindow.followEnd()
                })
              }}
              size="icon-lg"
              className="group/scroll-end z-10 rounded-full border-transparent bg-bg-000 shadow-card hover:bg-bg-200 data-[direction=end]:bottom-3"
            >
              {optimisticMessage || agentLoadingPhase !== 'hidden' || presentationRevealing ? (
                <>
                  <span
                    aria-hidden="true"
                    className="flex items-center gap-0.5 group-hover/scroll-end:hidden group-focus-visible/scroll-end:hidden"
                  >
                    {[0, 1, 2].map((index) => (
                      <span
                        key={index}
                        className="size-1 rounded-full bg-current motion-safe:animate-[scroll-indicator-wave_1.2s_ease-in-out_infinite]"
                        style={{ animationDelay: `${index * 120}ms` }}
                      />
                    ))}
                  </span>
                  <ArrowDownIcon
                    aria-hidden="true"
                    className="hidden group-hover/scroll-end:block group-focus-visible/scroll-end:block"
                  />
                </>
              ) : undefined}
            </MessageScrollerButton>
            <div
              data-testid="message-completion-live-region"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
            >
              {terminalAnnouncement?.status === 'complete' ? (
                <span key={`${terminalAnnouncement.messageId}:complete`}>
                  {t('Response completed.')}
                </span>
              ) : null}
            </div>
            <div
              data-testid="message-failure-live-region"
              aria-live="assertive"
              aria-atomic="true"
              className="sr-only"
            >
              {terminalAnnouncement?.status === 'error' ? (
                <span key={`${terminalAnnouncement.messageId}:error`}>{t('Response failed.')}</span>
              ) : null}
            </div>

            {/* Transient warning shown when a mention target no longer resolves to a file or skill. */}
            <div
              data-testid="mention-notice-live-region"
              aria-live="assertive"
              aria-atomic="true"
              className="pointer-events-none absolute inset-x-0 bottom-14 z-10 flex justify-center px-4"
            >
              {mentionNotice ? (
                <span className="rounded-full border border-border-200 bg-bg-000 px-3 py-1 text-[13px] text-text-100 shadow-card">
                  {mentionNotice}
                </span>
              ) : null}
            </div>
          </MessageScroller>
        </MessageScrollerProvider>

        {/* Job detail modal — opened from RemoteJobRow or CompletedJobCard */}
        {currentSessionId && (
          <JobDetailModal
            open={modalOpen}
            sessionId={currentSessionId}
            initialJob={modalJob}
            onClose={handleCloseModal}
          />
        )}
      </TooltipProvider>
    </WorkspaceCollapsibleAnimationProvider>
  )
}

// Composer controls above the transcript react to reviewer lifecycle changes. Keep those parent
// renders from rebuilding an unchanged transcript; review cards maintain their own scoped subscription.
const areSessionsEqualForTranscript = (
  previous: ChatSession | undefined,
  next: ChatSession | undefined
): boolean => {
  if (Object.is(previous, next)) return true
  if (!previous || !next) return false

  // Branch-switch blocking is visible in revision controls even when the transcript is unchanged.
  const previousKeys = Object.keys(previous) as Array<keyof ChatSession>
  const nextKeys = Object.keys(next) as Array<keyof ChatSession>

  return (
    previousKeys.length === nextKeys.length &&
    previousKeys.every((key) => Object.is(previous[key], next[key]))
  )
}

// The composer draft is immutable snapshots (add/update/remove rebuild the array while keeping
// element identity), so element-wise comparison is both exact and cheap.
const areAnnotationsEqual = (
  previous: readonly Annotation[] | undefined,
  next: readonly Annotation[] | undefined
): boolean => {
  if (previous === next) return true
  const left = previous ?? []
  const right = next ?? []
  return (
    left.length === right.length && left.every((annotation, index) => annotation === right[index])
  )
}

const areWorkspaceMessageScrollerPropsEqual = (
  previous: WorkspaceMessageScrollerProps,
  next: WorkspaceMessageScrollerProps
): boolean =>
  (previous.autoScroll ?? true) === (next.autoScroll ?? true) &&
  previous.onScrollFollowingChange === next.onScrollFollowingChange &&
  (previous.scrollIntentActive ?? true) === (next.scrollIntentActive ?? true) &&
  previous.onSendEditedMessage === next.onSendEditedMessage &&
  previous.onStartResearch === next.onStartResearch &&
  previous.researchTitle === next.researchTitle &&
  previous.sessionImport?.projectId === next.sessionImport?.projectId &&
  (previous.sessionImport?.canImport ?? false) === (next.sessionImport?.canImport ?? false) &&
  previous.onOpenLibraryMention === next.onOpenLibraryMention &&
  previous.turnOutcomeActions === next.turnOutcomeActions &&
  (previous.credentialPending ?? false) === (next.credentialPending ?? false) &&
  (previous.visiblePermissionPending ?? false) === (next.visiblePermissionPending ?? false) &&
  previous.optimisticMessage === next.optimisticMessage &&
  previous.messageSendRecoveries === next.messageSendRecoveries &&
  previous.hasRetainedSendPreparation === next.hasRetainedSendPreparation &&
  previous.messageSendActions === next.messageSendActions &&
  (previous.canBranchInNewSession ?? false) === (next.canBranchInNewSession ?? false) &&
  (previous.reportPresentationRevealing ?? false) === (next.reportPresentationRevealing ?? false) &&
  previous.onBranchInNewSession === next.onBranchInNewSession &&
  previous.forkSourceContent === next.forkSourceContent &&
  previous.trailingContent === next.trailingContent &&
  previous.isResumingSession === next.isResumingSession &&
  previous.sendPreparing === next.sendPreparing &&
  previous.onAddAnnotation === next.onAddAnnotation &&
  previous.onRemoveAnnotation === next.onRemoveAnnotation &&
  previous.onUpdateAnnotationNote === next.onUpdateAnnotationNote &&
  previous.onAnnotationError === next.onAnnotationError &&
  areAnnotationsEqual(previous.annotations, next.annotations) &&
  previous.notebookReference?.sessionId === next.notebookReference?.sessionId &&
  (previous.notebookReference ? resolveProjectId(previous.notebookReference) : undefined) ===
    (next.notebookReference ? resolveProjectId(next.notebookReference) : undefined) &&
  previous.notebookReference?.workspaceCwd === next.notebookReference?.workspaceCwd &&
  previous.notebookReference?.dataRoot === next.notebookReference?.dataRoot &&
  areSessionsEqualForTranscript(previous.activeSession, next.activeSession)

const WorkspaceMessageScroller = memo((props: WorkspaceMessageScrollerProps) => {
  const literatureSession = useMemo(() => {
    const session = props.activeSession
    if (!session || session.packageOrigin) return null
    if (!session.forkOrigin && !session.branchSource) return { sessionId: session.id }
    const graph = session.conversationGraph
    const liveActivityIds = new Set<string>()
    if (graph) {
      const prompts = new Map(graph.messages.map((message) => [message.id, message]))
      const inheritedPromptIds = new Set(
        sessionUsageMessages(session)
          .filter(({ inherited }) => inherited)
          .map(({ message }) => message.id)
      )
      const visibleIds = new Set(
        resolveActiveConversationActivities(graph).activities.map(({ id }) => id)
      )
      // Reuse copied-message provenance, including legacy Branch head ancestry. Resolve
      // the exact activity's prompt: flat Main projections may omit its promptMessageId.
      for (const activity of graph.activities) {
        const prompt = prompts.get(activity.promptMessageId)
        if (
          visibleIds.has(activity.id) &&
          prompt?.role === 'user' &&
          !inheritedPromptIds.has(prompt.id) &&
          prompt.agentFrameId === activity.agentFrameId
        ) {
          liveActivityIds.add(activity.id)
        }
      }
    }
    return { sessionId: session.id, liveActivityIds }
  }, [props.activeSession])
  return (
    <LiteratureCandidateSessionContext.Provider value={literatureSession}>
      <WorkspaceMessageScrollerImpl {...props} />
    </LiteratureCandidateSessionContext.Provider>
  )
}, areWorkspaceMessageScrollerPropsEqual)
WorkspaceMessageScroller.displayName = 'WorkspaceMessageScroller'

export { WorkspaceMessageScroller }
