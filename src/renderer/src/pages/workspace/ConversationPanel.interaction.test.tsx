import { createLinearConversationGraph } from '../../../../shared/conversation-graph'
import {
  pendingWorkspaceElicitations,
  useWorkspaceElicitationFailures
} from '@/lib/acp/useWorkspaceElicitation'
import { applyWorkspaceRuntimeEvent } from '@/lib/acp/workspace-events'
import type { ElicitationResponse } from '../../../../shared/elicitation'
import {
  EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE,
  NO_ACTIVE_PROVIDER_MESSAGE
} from '../../../../shared/failure/messages'
import { getResumeFailureMessage } from '@/lib/acp/workspace-runtime-prompt-preparation-owner'
import {
  confirmWorkspaceSendRollback,
  reportWorkspaceOperationError,
  clearWorkspaceOperationError,
  useWorkspaceOperationErrors
} from '@/lib/acp/workspace-operation-error'
import { annotationTransfers, ANNOTATION_DRAG_TYPE } from './annotations/annotation-transfer'
import { parseSideChatAnnotationText, type Annotation } from '../../../../shared/annotations'
import { SideChatPanel } from './SideChatPanel'
// @vitest-environment jsdom
import { act, useState } from 'react'
import {
  ImageComposerBridgeProvider,
  useImageComposerTarget
} from './image-edit/image-composer-bridge'
import { imageEditorScope } from './image-edit/image-editor-state'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { forkSessionMock, scrollerProps } = vi.hoisted(() => ({
  forkSessionMock: vi.fn(async () => undefined),
  scrollerProps: { turnOutcomeActions: undefined as unknown, onStartResearch: undefined as unknown }
}))
vi.mock('@/lib/session-fork', () => ({
  forkSession: forkSessionMock,
  sessionForkAvailable: () => true
}))

import { ConversationPanel } from './ConversationPanel'
import { WorkspacePackageDropZone } from '@/components/WorkspacePackageDropZone'
import { TabPresentationContext } from './workspace-tab-presentation'
import type { DictationTarget } from './dictation/draft-delivery'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  draftTab,
  openWorkspaceTab,
  sessionTab,
  useWorkspaceTabs
} from '@/stores/workspace-tabs-store'
import { createSessionDiscussionAnnotation } from './session-discussion-annotation'
import { SessionPromptPreparationOwner } from '../../../../main/session-persistence/prompt-preparation-owner'
import { AcpDurableContinuationContextOwner } from '../../../../main/acp/durable-continuation-context-owner'
import { recordRestartTurnOutcome } from '../../../../main/session-persistence/turn-outcome-authority'
import {
  materializeSessionConversationGraph,
  normalizeSessionAfterRestore,
  rearmUnacceptedElicitationContinuations
} from '../../../../shared/session-persistence'
import type { SessionConversationCommand } from '../../../../shared/session-conversation-command'
import { HistoricalTurnOutcome, type TurnOutcomeActions } from './TurnOutcomeNotice'
import { createWorkspaceConversationTimeline } from './workspace-conversation-timeline'
import { useConversationSubmissions } from './use-conversation-submissions'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-events'
import { subscribeAnnotationReveal } from './annotations/annotation-reveal'
import {
  docFromTemplate,
  docFromText,
  emptyDoc,
  plainTextFromTemplate,
  type ComposerDoc
} from './composer/composer-doc'

import {
  createInitialGrantedFoldersState,
  useGrantedFoldersStore
} from '@/stores/granted-folders-store'
import {
  createInitialPreviewWorkbenchState,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  useSessionStore,
  createInitialSessionState,
  createSessionStore,
  toPersistedSession,
  hydrateSession,
  type ChatSession
} from '@/stores/session-store'
import type { ActivePlanProjection } from '../../../../shared/session-plan/contract'
import type {
  DelegatedQuestionRequest,
  PersistedChatSession
} from '../../../../shared/session-persistence'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { useComputeStore } from '@/stores/compute-store'
import { createInitialSkillImportState, useSkillImportStore } from '@/stores/skill-import-store'

// React's act() refuses to run unless the environment opts in to act-aware scheduling.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let dictationTarget: DictationTarget | undefined
vi.mock('./dictation/ComposerDictation', () => ({
  ComposerDictation: ({ target }: { target?: DictationTarget }): null => {
    dictationTarget = target
    return null
  }
}))

// Child regions pull in stores/UI unrelated to composer intake, so stub them to plain markers.
vi.mock('@/components/ui/resizable', () => ({
  ResizablePanel: ({ children }: PropsWithChildren): React.JSX.Element => <div>{children}</div>
}))

// Radix DropdownMenu calls pointer-capture APIs that jsdom does not implement.
// Replace with a flat render so items are always visible in the DOM.
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: PropsWithChildren): React.JSX.Element => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: PropsWithChildren): React.JSX.Element => <>{children}</>,
  DropdownMenuContent: ({ children }: PropsWithChildren): React.JSX.Element => (
    <div>{children}</div>
  ),
  DropdownMenuSub: ({ children }: PropsWithChildren): React.JSX.Element => <div>{children}</div>,
  DropdownMenuSubTrigger: ({
    children,
    ...rest
  }: PropsWithChildren<{ 'data-testid'?: string }>): React.JSX.Element => (
    <div {...rest}>{children}</div>
  ),
  DropdownMenuSubContent: ({ children }: PropsWithChildren): React.JSX.Element => (
    <div>{children}</div>
  ),
  DropdownMenuSeparator: (): React.JSX.Element => <hr />,
  DropdownMenuLabel: ({ children }: PropsWithChildren): React.JSX.Element => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    disabled,
    onSelect,
    ...rest
  }: PropsWithChildren<{
    disabled?: boolean
    onSelect?: () => void
    'data-testid'?: string
  }>): React.JSX.Element => (
    <button type="button" disabled={disabled} onClick={onSelect} {...rest}>
      {children}
    </button>
  )
}))

vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: PropsWithChildren): React.JSX.Element => <>{children}</>,
  Tooltip: ({ children }: PropsWithChildren): React.JSX.Element => <>{children}</>,
  TooltipTrigger: ({
    children,
    onFocus
  }: PropsWithChildren<{
    onFocus?: (event: React.FocusEvent<HTMLElement>) => void
  }>): React.JSX.Element => (onFocus ? <span onFocus={onFocus}>{children}</span> : <>{children}</>),
  TooltipContent: ({ children }: PropsWithChildren): React.JSX.Element => (
    <span data-testid="tooltip-content">{children}</span>
  )
}))

vi.mock('./ComposerModelPicker', () => ({
  ComposerModelPicker: (): React.JSX.Element => (
    <button type="button" data-testid="mock-model-picker">
      Model
    </button>
  )
}))

vi.mock('./ComposerAgentControlsMenu', () => ({
  ComposerAgentControlsMenu: (props: {
    readOnly?: boolean
    memoryReadOnly?: boolean
    delegationReadOnly?: boolean
    delegationHasLiveAttempts?: boolean
    delegationDisabledReason?: string
    autoReviewReadOnly?: boolean
    permissionProfileReadOnly?: boolean
    grantActionsReadOnly?: boolean
    autoReviewDisabled?: boolean
    specialistReadOnly?: boolean
    openRequest?: number
  }): React.JSX.Element => (
    <button
      type="button"
      data-testid="mock-agent-controls"
      data-read-only={String(props.readOnly === true)}
      data-memory-read-only={String(props.memoryReadOnly)}
      data-delegation-read-only={String(props.delegationReadOnly)}
      data-delegation-live={String(props.delegationHasLiveAttempts)}
      data-delegation-disabled-reason={props.delegationDisabledReason}
      data-auto-review-read-only={String(props.autoReviewReadOnly)}
      data-permission-read-only={String(props.permissionProfileReadOnly === true)}
      data-grants-read-only={String(props.grantActionsReadOnly === true)}
      data-auto-review-disabled={String(props.autoReviewDisabled === true)}
      data-specialist-read-only={String(props.specialistReadOnly)}
      data-open-request={props.openRequest ?? 0}
    >
      Agent controls
    </button>
  )
}))

// session-job-store mock: controls whether the active session has running/finished jobs.
// Default: no jobs. Override mockHasRunningJobs / mockAllJobs per test.
let mockHasRunningJobs = false
let mockAllJobs: unknown[] = []
let resizeCallbacks: ResizeObserverCallback[] = []

const notifyResize = (): void => {
  for (const callback of resizeCallbacks) callback([], {} as ResizeObserver)
}

vi.mock('@/stores/session-job-store', () => ({
  useSessionJobStore: (
    selector: (s: {
      runningJobsForSession: (id: string) => unknown[]
      allJobsForSession: (id: string) => unknown[]
    }) => unknown
  ) =>
    selector({
      runningJobsForSession: () => (mockHasRunningJobs ? [{ job_id: 'job-1' }] : []),
      allJobsForSession: () => mockAllJobs
    })
}))

// BackgroundTasksChip renders a sentinel element when tasks are visible so tests can assert
// presence; clicking it toggles the ledger instead of opening the job list.
vi.mock('./BackgroundTasksChip', () => ({
  BackgroundTasksChip: ({
    summary,
    expanded,
    onToggle
  }: {
    summary: { activeCount: number; totalTasks: number }
    expanded: boolean
    onToggle: () => void
  }): React.JSX.Element | null =>
    summary.activeCount > 0 || summary.totalTasks > 0 ? (
      <span
        data-testid="background-tasks-chip"
        data-expanded={expanded ? 'true' : 'false'}
        onClick={onToggle}
      >
        chip
      </span>
    ) : null
}))

// The shared data hook is mocked so chip visibility stays driven by the same
// mockAllJobs / mockHasRunningJobs knobs the old badge tests used.
vi.mock('./use-session-background-tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-session-background-tasks')>()),
  useSessionBackgroundTasks: () => ({
    runs: [],
    jobs: mockAllJobs,
    now: 0,
    summary: {
      activeCount: mockHasRunningJobs ? mockAllJobs.length : 0,
      oldestActiveStartedAt: mockHasRunningJobs ? 0 : undefined,
      totalTasks: mockAllJobs.length
    }
  })
}))

vi.mock('./WorkspaceMessageScroller', () => ({
  WorkspaceMessageScroller: ({
    forkSourceContent,
    credentialPending,
    isResumingSession,
    visiblePermissionPending,
    pendingElicitations = [],
    pendingElicitationControl,
    onStartResearch,
    activeSession,
    turnOutcomeActions
  }: {
    activeSession?: ChatSession
    turnOutcomeActions?: TurnOutcomeActions
    forkSourceContent?: React.ReactNode
    credentialPending?: boolean
    isResumingSession?: boolean
    visiblePermissionPending?: boolean
    pendingElicitations?: unknown[]
    pendingElicitationControl?: { activityId: string; onReveal: () => void }
    onStartResearch?: (prompt: string) => void
  }): React.JSX.Element => {
    scrollerProps.turnOutcomeActions = turnOutcomeActions
    scrollerProps.onStartResearch = onStartResearch
    return (
      <>
        {forkSourceContent}
        {activeSession && turnOutcomeActions
          ? createWorkspaceConversationTimeline(activeSession).map((item) =>
              item.type === 'turn-outcome' ? (
                <HistoricalTurnOutcome
                  key={item.id}
                  promptMessageId={item.promptMessageId}
                  outcome={item.outcome}
                  actions={turnOutcomeActions}
                />
              ) : null
            )
          : null}
        {onStartResearch ? (
          <button onClick={() => onStartResearch('Analyze my data')}>Start research</button>
        ) : null}
        {isResumingSession ? (
          <span data-testid="resume-progress-indicator">Resuming session</span>
        ) : null}
        <span data-testid="scroller-pending-elicitations">{pendingElicitations.length}</span>
        {pendingElicitationControl ? (
          <button
            data-testid="reveal-pending-elicitation"
            onClick={pendingElicitationControl.onReveal}
          >
            Reveal question
          </button>
        ) : null}
        <span data-testid="scroller-credential-pending">{String(credentialPending ?? false)}</span>
        <span data-testid="scroller-visible-permission-pending">
          {String(visiblePermissionPending ?? false)}
        </span>
      </>
    )
  }
}))

// The ledger is covered by its own test file; here it is a props-reflecting sentinel so
// wiring (toggle mounting, View all jobs) stays assertable.
vi.mock('./SessionBackgroundActivity', () => ({
  SessionBackgroundActivity: ({
    sessionId,
    runs,
    jobs,
    onOpenJobList
  }: {
    sessionId: string
    runs: unknown[]
    jobs: unknown[]
    onOpenJobList?: (sessionId: string) => void
  }): React.JSX.Element | null =>
    runs.length > 0 || jobs.length > 0 ? (
      <div data-testid="session-background-activity" data-session-id={sessionId}>
        {jobs.length > 0 && onOpenJobList ? (
          <button type="button" onClick={() => onOpenJobList(sessionId)}>
            View all jobs
          </button>
        ) : null}
      </div>
    ) : null
}))

vi.mock('./PermissionApprovalControls', () => ({
  PermissionApprovalControls: ({ requests }: { requests: unknown[] }): React.JSX.Element | null =>
    requests.length > 0 ? <span data-testid="permission-approval-controls" /> : null
}))

const { respondToSessionPlanMock } = vi.hoisted(() => ({
  respondToSessionPlanMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('./session-plan/respond-to-session-plan', () => ({
  respondToSessionPlan: respondToSessionPlanMock
}))

let container: HTMLDivElement
let root: Root

const onStageAttachmentFiles = vi.fn()

const completedPlanProjection: ActivePlanProjection = {
  artifactId: 'artifact-1',
  artifactVersionId: 'version-1',
  artifactChecksum: 'a'.repeat(64),
  originatingPromptMessageId: 'plan-origin',
  revision: 4,
  approval: 'approved',
  lifecycle: 'completed',
  document: {
    schema_version: 1,
    task_summary: 'Analyze one dataset',
    phases: [
      {
        name: 'Analysis',
        delegations: [
          {
            name: 'Primary agent',
            steps: [{ title: 'Analyze data', description: 'Produce the result.' }]
          }
        ]
      }
    ],
    desired_outputs: [],
    feasibility: { confidence: 'high', rationale: 'Inputs are available.' }
  },
  stepStatuses: { 'Analyze data': { status: 'completed', updatedAt: 1 } },
  stepStates: { 'Analyze data': { status: 'completed' } },
  counts: { phases: 1, delegations: 1, steps: 1, completed: 1, inProgress: 0 }
}

const planOriginMessages = (): ChatSession['messages'] => [
  {
    id: 'plan-origin',
    role: 'user',
    content: 'Create the Plan.',
    status: 'complete',
    eventIds: [],
    createdAt: 1,
    updatedAt: 1
  }
]

const delegatedQuestionSession = (): ChatSession => ({
  id: 'session-delegated-question',
  projectId: 'project-a',
  title: 'Delegated question',
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  activities: [],
  createdAt: 1,
  updatedAt: 3,
  conversationGraph: {
    schemaVersion: 1,
    rootFrameId: 'root',
    activeFrameId: 'root',
    frames: [
      {
        id: 'root',
        originBindingState: 'root',
        kind: 'root',
        status: 'completed',
        activeBranchId: 'root-branch',
        createdAt: 1
      },
      {
        id: 'child',
        parentFrameId: 'root',
        originMessageId: 'root-prompt',
        originBindingState: 'validated',
        kind: 'delegate',
        delegateName: 'Researcher',
        status: 'completed',
        activeBranchId: 'child-branch',
        createdAt: 2
      }
    ],
    branches: [
      {
        id: 'root-branch',
        agentFrameId: 'root',
        headMessageId: 'root-prompt',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'child-branch',
        agentFrameId: 'child',
        headMessageId: 'child-message',
        createdAt: 2,
        updatedAt: 2
      }
    ],
    messages: [
      {
        id: 'root-prompt',
        role: 'user',
        content: 'Research this topic',
        status: 'complete',
        eventIds: [],
        agentFrameId: 'root',
        introducedOnBranchId: 'root-branch',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'child-message',
        role: 'agent',
        content: 'I need one detail.',
        status: 'complete',
        eventIds: [],
        agentFrameId: 'child',
        introducedOnBranchId: 'child-branch',
        createdAt: 2,
        updatedAt: 2
      }
    ],
    activities: [],
    activityGroups: [],
    runtimeSegments: []
  },
  runtimeContext: {
    version: 1,
    revision: 1,
    delegatedWork: {
      records: [],
      questionRequests: [
        {
          requestId: 'question-1',
          canonicalDigest: 'a'.repeat(64),
          sourceFrameId: 'child',
          sourceAttemptId: 'attempt-1',
          sourceRuntimeSegmentId: 'runtime-1',
          sourceMessageBranchId: 'child-branch',
          rootOriginMessageId: 'root-prompt',
          rootBranchId: 'root-branch',
          sourceName: 'Researcher',
          questions: [
            { question: 'Which scope?', options: [{ label: 'Narrow' }, { label: 'Broad' }] }
          ],
          sequence: 1,
          askedAt: 2,
          status: 'pending',
          draftAnswers: [],
          draftQuestionIndex: 0
        }
      ]
    }
  }
})

describe('ConversationPanel annotation composer integration', () => {
  it('Q01 identifies a restored historical revision and exposes the exit action', () => {
    const cancelQueuedEdit = vi.fn()
    renderPanel({
      composer: {
        view: {
          queuedEdit: {
            kind: 'user',
            revisionMessageId: 'message-1',
            sessionId: 'session-1',
            projectId: 'project-1',
            cwd: undefined,
            agentFrameId: 'frame-1',
            messageBranchId: 'branch-1',
            permissionProfile: 'full',
            agentConfiguration: { providerId: 'provider', model: 'model', reasoningEffort: 'high' },
            specialistId: undefined
          }
        },
        actions: { cancelQueuedEdit }
      }
    })
    expect(container.textContent).toContain('Editing a historical revision')
    const exit = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Exit queued editing'
    )
    expect(exit).toBeDefined()
    act(() => exit!.click())
    expect(cancelQueuedEdit).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'accepts a Side chat annotation into the main composer only after validation (accepted=%s)',
    (accepted) => {
      const annotation: Annotation = {
        id: 'return-annotation',
        kind: 'text',
        target: 'agent',
        quote: 'Return this evidence',
        source: { kind: 'agent-message', sessionId: 'session-return', messageId: 'message-1' }
      }
      const addAnnotation = vi.fn(() => (accepted ? undefined : ('too-many' as const)))
      const removeSource = vi.fn()
      const changeDoc = vi.fn()
      renderPanel({
        view: {
          activeSession: {
            id: 'session-return',
            projectId: 'project-a',
            title: 'Main',
            cwd: '/workspace',
            status: 'idle',
            messages: planOriginMessages(),
            createdAt: 1,
            updatedAt: 1
          }
        },
        composer: {
          view: { doc: { nodes: [{ type: 'text', text: 'Keep main draft' }] } },
          actions: { addAnnotation, changeDoc }
        }
      })
      const unregister = annotationTransfers.register('side-return', {
        read: () => ({
          originId: 'side-chat:return',
          parentSessionId: 'session-return',
          projectId: 'project-a',
          annotation
        }),
        remove: removeSource
      })
      const token = annotationTransfers.begin('side-return')!
      const event = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: [ANNOTATION_DRAG_TYPE], getData: () => token }
      })
      act(() => {
        container.querySelector('[data-testid="ordinary-composer-form"]')!.dispatchEvent(event)
      })
      expect(addAnnotation).toHaveBeenCalledExactlyOnceWith(annotation)
      expect(removeSource).toHaveBeenCalledTimes(accepted ? 1 : 0)
      expect(changeDoc).not.toHaveBeenCalled()
      unregister()
      annotationTransfers.cancel()
    }
  )

  it('renders a compact annotation chip, reveals its source, returns focus on Esc, and removes it', async () => {
    const removeAnnotation = vi.fn()
    renderPanel({
      composer: {
        view: {
          annotations: [
            {
              id: 'annotation-1',
              kind: 'text',
              target: 'agent',
              quote: 'Quoted Agent evidence',
              note: 'Explain this evidence.',
              source: {
                kind: 'agent-message',
                sessionId: 'session-1',
                messageId: 'message-1'
              }
            }
          ]
        },
        actions: { removeAnnotation }
      }
    })

    const card = container.querySelector('[aria-label="Annotations for Agent"]')
    const chip = card?.querySelector('[data-annotation-draft-chip]')
    const chipBody = chip?.querySelector<HTMLButtonElement>('[data-annotation-quote]')
    expect(chipBody?.querySelector('span')?.textContent).toBe('Explain this evidence.')
    expect(chip?.getAttribute('data-annotation-hover-label')).toBe(
      'Explain this evidence. - Agent Message'
    )

    // The draft cards live INSIDE the composer input card, above the editor —
    // like the attachments strip — not above the composer box.
    const form = container.querySelector('[data-testid="ordinary-composer-form"]')
    expect(form).not.toBeNull()
    expect(form?.contains(card!)).toBe(true)

    // The compact label shows the note; its body still reveals the quoted
    // source through the cross-surface annotation reveal seam.
    const reveal = vi.fn()
    const unsubscribe = subscribeAnnotationReveal(reveal)
    await act(async () => chipBody?.click())
    expect(reveal).toHaveBeenCalledWith('annotation-1')
    unsubscribe()

    const edit = card?.querySelector<HTMLButtonElement>('[aria-label="Edit annotation note"]')
    await act(async () => edit?.click())
    const note = document.body.querySelector<HTMLTextAreaElement>(
      '[data-annotation-note-editor] textarea[id^="edit-annotation-"]'
    )
    expect(note).not.toBeNull()
    expect(chip?.contains(note ?? null)).toBe(false)
    await act(async () => {
      note?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(document.activeElement).toBe(edit)

    act(() => {
      card?.querySelector<HTMLButtonElement>('[aria-label="Remove annotation"]')?.click()
    })
    expect(removeAnnotation).toHaveBeenCalledWith('annotation-1')
  })
})

type PanelProps = Parameters<typeof ConversationPanel>[0]
type DeepPartial<T> = {
  [Key in keyof T]?: T[Key] extends readonly unknown[]
    ? T[Key]
    : T[Key] extends (...args: infer Args) => infer Result
      ? (...args: Args) => Result
      : T[Key] extends object
        ? DeepPartial<T[Key]>
        : T[Key]
}

type DraftSubmitCallbacks = {
  send?: (forcedSkillIds: string[]) => void
  planFirst?: (forcedSkillIds: string[]) => void
  branch?: (forcedSkillIds: string[]) => void
  reconfigure?: () => void
}

const routeDraftSubmit =
  ({
    send = vi.fn(),
    planFirst = vi.fn(),
    branch = vi.fn(),
    reconfigure = vi.fn()
  }: DraftSubmitCallbacks): PanelProps['conversation']['actions']['submit']['draft'] =>
  ({ forcedSkillIds, mode = 'continue' }): void => {
    if (mode === 'plan-first') planFirst(forcedSkillIds)
    else if (mode === 'branch') branch(forcedSkillIds)
    else if (mode === 'retry-reconfigure') reconfigure()
    else send(forcedSkillIds)
  }

const createPanelDefaults = (): PanelProps => ({
  view: {
    activeSession: undefined,
    canEditDraft: true,
    actionError: null
  },
  composer: {
    view: {
      doc: emptyDoc,
      annotations: [],
      attachments: [],
      transfers: [],
      error: null,
      historyStatus: '',
      isHistoryBrowsing: false,
      isUploading: false,
      isWslSetupDraft: false,
      caretRequest: undefined,
      readingContext: {
        bindings: [],
        pendingBindingId: undefined,
        isPending: false,
        automaticAttachments: [],
        automaticAttachmentCount: 0
      }
    },
    actions: {
      discardWslSetupDraft: vi.fn(() => false),
      changeDoc: vi.fn(),
      appendLiterature: vi.fn(() => true),
      addAnnotation: vi.fn(),
      updateAnnotationNote: vi.fn(),
      removeAnnotation: vi.fn(),
      navigateHistory: vi.fn(() => false),
      stageFiles: onStageAttachmentFiles,
      stagePastedText: vi.fn(),
      cancelTransfer: vi.fn(),
      retryTransfer: vi.fn(),
      removeAttachment: vi.fn(),
      restorePastedText: vi.fn(),
      undo: vi.fn(() => false),
      redo: vi.fn(() => false),
      setError: vi.fn(),
      setPreviewError: vi.fn(),
      linkReadingContext: vi.fn().mockResolvedValue(undefined),
      openReadingContext: vi.fn(),
      unlinkReadingContext: vi.fn(),
      dismissAutomaticReading: vi.fn()
    }
  },
  conversation: {
    runtimeInteractionInFlight: false,
    optimisticMessage: undefined,
    sendStorageSlow: false,
    planProjectionRecoveryError: false,
    availability: {
      submit: false,
      submitMode: undefined,
      revise: true,
      resume: true,
      branch: true,
      planResponse: true
    },
    actions: {
      submit: {
        draft: vi.fn(),
        restoredPlan: vi.fn().mockResolvedValue(undefined)
      },
      revise: vi.fn(),
      branch: vi.fn(),
      sideChat: { start: vi.fn() },
      reportSessionSizeLimit: vi.fn(),
      resume: vi.fn().mockResolvedValue(undefined),
      recoverCodexSession: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn(),
      delete: vi.fn()
    },
    queue: {
      items: [],
      announcement: '',
      hasPendingWork: false,
      actions: {
        move: vi.fn(),
        moveTo: vi.fn(),
        remove: vi.fn(),
        edit: vi.fn(),
        sendNow: vi.fn().mockResolvedValue(undefined)
      }
    },
    admitApplicationMessage: vi.fn().mockResolvedValue(undefined)
  },
  sideChat: {
    createDraft: vi.fn(() => 'side-draft'),
    view: undefined,
    start: vi.fn().mockResolvedValue(false),
    send: vi.fn().mockResolvedValue(false),
    setModelSelection: vi.fn(),
    setDraft: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn()
  },
  specialist: {
    view: {
      specialist: {
        newConversationId: undefined,
        historyId: undefined,
        unavailable: false,
        hasPendingSwitch: false,
        barrierInFlight: false,
        sendAvailable: true,
        reconfigureError: null
      }
    },
    actions: {
      selectSpecialist: vi.fn(),
      retrySpecialistSelection: vi.fn(() => false),
      chooseOtherSpecialist: vi.fn(),
      useMainAgent: vi.fn()
    }
  },
  layout: {
    isPreviewPanelCollapsed: false,
    togglePreviewPanel: vi.fn(),
    openSidebar: vi.fn()
  },
  permissions: {
    requests: [],
    credentialRequests: [],
    permissionProfile: 'ask',
    permissionProfileState: undefined,
    permissionGrants: [],
    canChangePermissionProfile: true,
    respond: vi.fn(),
    changeProfile: vi.fn(),
    revokeGrant: vi.fn(),
    clearGrants: vi.fn()
  },
  elicitation: {
    requests: [],
    respond: vi.fn()
  },
  agentControls: {
    canChange: true,
    canChangeAutoReview: true,
    canChangeMemory: true,
    canChangeSpecialist: true,
    autoReviewEnabled: true,
    enabledComputeHosts: [],
    selectedComputeHosts: [],
    toggleAutoReview: vi.fn(),
    setComputeHostEnabled: vi.fn(),
    setComputeHostSelected: vi.fn()
  },
  contextWindow: {
    usage: undefined,
    canCompact: false,
    compactDisabledReason: '',
    compact: vi.fn()
  },
  workflows: {
    artifactFinalization: {
      running: false,
      request: vi.fn()
    },
    review: {
      disabled: false,
      running: false,
      request: vi.fn()
    },
    saveAsSkill: {
      disabled: false,
      running: false,
      request: vi.fn()
    },
    wslSetup: {
      start: vi.fn().mockResolvedValue(true)
    }
  },
  sessionTools: {
    notebookReference: undefined,
    openNotebook: vi.fn(),
    openJobs: vi.fn()
  },
  subagents: {
    stop: vi.fn()
  },
  submissions: {
    stopBySessionId: new Map(),
    resumePendingSessionIds: new Set(),
    submitStop: vi.fn(),
    submitResume: vi.fn()
  }
})

const mergePanelProps = (defaults: PanelProps, overrides: DeepPartial<PanelProps>): PanelProps => {
  const merge = (base: unknown, override: unknown): unknown => {
    if (override === undefined) return base
    if (
      override === null ||
      typeof override !== 'object' ||
      Array.isArray(override) ||
      override instanceof Map
    ) {
      return override
    }
    const baseRecord =
      base !== null && typeof base === 'object' && !Array.isArray(base)
        ? (base as Record<string, unknown>)
        : {}
    const merged: Record<string, unknown> = { ...baseRecord }
    for (const [key, value] of Object.entries(override)) {
      merged[key] = merge(baseRecord[key], value)
    }
    return merged
  }

  return merge(defaults, overrides) as PanelProps
}

const PanelHarness = (props: PanelProps): React.JSX.Element => {
  const submissions = useConversationSubmissions()
  return (
    <WorkspacePackageDropZone projectId="target" projectName="Research" canImport={false}>
      <ConversationPanel {...props} submissions={submissions} />
    </WorkspacePackageDropZone>
  )
}

const renderPanel = (props: DeepPartial<PanelProps> = {}): void => {
  const panelProps = mergePanelProps(createPanelDefaults(), props)
  act(() => {
    root.render(<PanelHarness {...panelProps} />)
  })
}

it('keeps a right-hand dictation target current while the left session is selected', () => {
  const projectId = 'dictation-project'
  const rightSession: ChatSession = {
    id: 'dictation-right',
    projectId,
    title: 'Right session',
    cwd: '/workspace',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  }
  const navigation = useNavigationStore.getState()
  const sessions = useSessionStore.getState()
  const layouts = useWorkspaceTabs.getState().projects
  try {
    useNavigationStore.setState({ activeProjectId: projectId })
    useSessionStore.setState({ sessions: [rightSession], selectedSessionId: 'dictation-left' })
    openWorkspaceTab(projectId, sessionTab('dictation-left'), 'conversation')
    openWorkspaceTab(projectId, sessionTab(rightSession.id), 'preview')
    window.api.localModels = { transcribe: vi.fn() } as unknown as Window['api']['localModels']
    const panelProps = mergePanelProps(createPanelDefaults(), {
      view: { activeSession: rightSession, composerFocusKey: rightSession.id }
    })
    act(() => {
      root.render(
        <TabPresentationContext.Provider
          value={{
            project: projectId,
            layout: useWorkspaceTabs.getState().projects[projectId],
            slots: {
              conversation: { strip: null, body: null },
              preview: { strip: null, body: null }
            },
            start: vi.fn(),
            end: vi.fn(),
            select: vi.fn(),
            close: vi.fn()
          }}
        >
          <PanelHarness {...panelProps} />
        </TabPresentationContext.Provider>
      )
    })

    expect(dictationTarget?.draftKey).toBe(rightSession.id)
    expect(dictationTarget?.hasLeft()).toBe(false)
    openWorkspaceTab(projectId, draftTab(projectId), 'preview')
    expect(dictationTarget?.hasLeft()).toBe(true)
  } finally {
    act(() => root.render(null))
    useNavigationStore.setState(navigation)
    useSessionStore.setState(sessions)
    useWorkspaceTabs.setState({ projects: layouts })
    localStorage.removeItem(`open-science:workspace-tabs:v1:${projectId}`)
    dictationTarget = undefined
  }
})

// Transcript presentation tests mount the independent panel directly.
const renderSidePanel = (props: DeepPartial<PanelProps> = {}): void => {
  const { sideChat } = mergePanelProps(createPanelDefaults(), props)
  act(() =>
    root.render(
      sideChat.view ? (
        <SideChatPanel
          view={sideChat.view}
          onSend={sideChat.send}
          onDraftChange={sideChat.setDraft}
          onAnnotationsChange={sideChat.setAnnotations}
          onCancel={sideChat.cancel}
          onClose={sideChat.close}
        />
      ) : null
    )
  )
}

const getComposerForm = (): HTMLElement => {
  const form = container.querySelector('[data-testid="ordinary-composer-form"]')
  if (!form) throw new Error('composer form not found')
  return form as HTMLElement
}

const expectComposerCoveredByBlockingOverlay = (): void => {
  const form = getComposerForm()
  expect(form.hidden).toBe(false)
  expect(form.getAttribute('aria-hidden')).toBe('true')
  expect(form.hasAttribute('inert')).toBe(true)
  expect(form.classList.contains('invisible')).toBe(true)
  expect(form.classList.contains('pointer-events-none')).toBe(true)

  const overlay = container.querySelector('[data-testid="blocking-composer-overlay"]')
  expect(overlay).not.toBeNull()
  expect(overlay?.classList.contains('absolute')).toBe(true)
  expect(overlay?.classList.contains('bottom-0')).toBe(true)
}

const expectComposerChromeCovered = (selector: string): void => {
  const element = container.querySelector(selector)
  expect(element).not.toBeNull()
  const chrome = element?.closest('[aria-hidden="true"]')
  expect(chrome?.hasAttribute('inert')).toBe(true)
  expect(chrome?.classList.contains('invisible')).toBe(true)
  expect(chrome?.classList.contains('pointer-events-none')).toBe(true)
}

const getConversationHeader = (): HTMLElement => {
  const header = container.querySelector('[data-testid="conversation-header"]')
  if (!header) throw new Error('conversation header not found')
  return header as HTMLElement
}

const getComposerEditor = (): HTMLElement => {
  const editor = container.querySelector('[role="textbox"]')
  if (!editor) throw new Error('composer editor not found')
  return editor as HTMLElement
}

const dispatchPaste = (files: File[]): boolean => {
  const editor = getComposerEditor()
  const event = new Event('paste', { bubbles: true, cancelable: true })
  // The editor also reads text/plain, so the mock clipboard exposes both files and getData.
  Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => '' } })
  act(() => {
    editor.dispatchEvent(event)
  })
  return event.defaultPrevented
}

const dispatchDrag = (
  type: string,
  dataTransferTypes: string[],
  files: File[] = [],
  target = getComposerForm()
): void => {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: dataTransferTypes, files, dropEffect: 'none' }
  })
  act(() => {
    target.dispatchEvent(event)
  })
}

describe('ConversationPanel Web tool cancellation', () => {
  const activeSession: ChatSession = {
    id: 'web-session',
    projectId: 'web-project',
    title: 'Read web page',
    cwd: '/workspace',
    status: 'idle',
    messages: [],
    conversationGraph: createLinearConversationGraph({
      sessionId: 'web-session',
      messages: [],
      frameworkId: 'open-science-agent',
      createdAt: 1,
      updatedAt: 1
    }),
    createdAt: 1,
    updatedAt: 1
  }
  it('retains Stop after remount when the runtime still owns the turn', async () => {
    const cancel = vi.fn(async () => undefined)
    renderPanel({
      view: { activeSession },
      conversation: { runtimeInteractionInFlight: true, actions: { cancel } }
    })
    const stop = container.querySelector<HTMLButtonElement>('[aria-label="Cancel run"]')!
    expect(stop).not.toBeNull()
    await act(async () => stop.click())
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('ConversationPanel header spacing', () => {
  it('opens Model settings for an unavailable Subagent configuration', () => {
    useSettingsStore.setState({ isLoaded: true })
    renderPanel({
      subagents: {
        unavailable: {
          kind: 'unavailable',
          reason: 'The configured Subagent model is unavailable.'
        }
      }
    })

    const settingsButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="status"] button')
    ).find((button) => button.textContent === 'Open Settings')
    expect(settingsButton).toBeDefined()
    act(() => settingsButton!.click())

    expect(useSettingsStore.getState().isSettingsOpen).toBe(true)
    expect(useSettingsStore.getState().pendingSettingsIntent?.route).toEqual({
      panel: 'model',
      view: { kind: 'list' }
    })
  })

  it('keeps a storage-limit explanation local to the blocked conversation', () => {
    renderPanel({ view: { persistenceBlocked: true } })
    expect(container.textContent).toContain('Conversation storage limit reached')
    expect(container.textContent).toContain('Start a new conversation to keep working.')
    renderPanel({ view: { persistenceBlocked: false } })
    expect(container.textContent).not.toContain('Conversation storage limit reached')
  })

  it.each(['connection', 'conflict'] as const)(
    'keeps a %s write explanation and recovery entry local after the global warning closes',
    (kind) => {
      const retryPersistence = vi.fn()
      renderPanel({
        view: {
          persistenceBlocked: true,
          persistenceIssue: {
            target: 'session:session-1',
            sessionId: 'session-1',
            kind,
            state: 'failed',
            canDiscard: true,
            reviewRequired: true
          }
        },
        sessionTools: { retryPersistence }
      })

      expect(container.textContent).not.toContain('256 MiB')
      expect(container.textContent).not.toContain('Conversation storage limit reached')
      expect(container.textContent).toContain(
        kind === 'connection'
          ? 'Some conversation changes could not be confirmed as saved.'
          : 'This conversation changed in another window. Local changes are retained.'
      )
      const review = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Retry'
      )
      expect(review).toBeDefined()
      act(() => review!.click())
      expect(retryPersistence).toHaveBeenCalledExactlyOnceWith('session:session-1')
    }
  )

  it('keeps storage, turn and operation errors independent above the composer', () => {
    const activeSession: ChatSession = {
      id: 'blocked-failed-turn',
      projectId: 'project-a',
      title: 'Blocked failed turn',
      cwd: '/workspace',
      status: 'error',
      messages: [
        {
          ...planOriginMessages()[0],
          turnOutcome: {
            kind: 'failed',
            settledAt: 2,
            error: 'Admitted turn failed.',
            failure: { category: 'internal' as const, diagnostics: {} }
          }
        }
      ],
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({
      view: {
        activeSession,
        persistenceBlocked: true,
        actionError: 'Independent operation failed.'
      }
    })
    expect(container.textContent).toContain('Conversation storage limit reached')
    expect(container.querySelector('[data-slot="turn-outcome-notice"]')?.textContent).toContain(
      'Admitted turn failed.'
    )
    selectAdditionalNotice()
    expect(container.textContent).toContain('Independent operation failed.')

    renderPanel({ view: { activeSession, persistenceBlocked: false, actionError: null } })
    expect(container.textContent).not.toContain('Conversation storage limit reached')
    expect(container.textContent).not.toContain('Independent operation failed.')
    expect(container.querySelector('[data-slot="turn-outcome-notice"]')?.textContent).toContain(
      'Admitted turn failed.'
    )
  })

  it('shows background export progress in New conversation and Session workspace', () => {
    act(() =>
      usePackageOperationStore.setState({
        operation: {
          id: 'background-export',
          kind: 'export',
          state: 'running',
          progress: { phase: 'copying' },
          session: { projectId: 'project-1', sessionId: 'export-session' }
        },
        open: false,
        dismissedId: undefined
      })
    )
    renderPanel()
    expect(getConversationHeader().textContent).toContain('New conversation')
    expect(
      getConversationHeader().querySelector('[aria-label="Copying files… View progress"]')
    ).not.toBeNull()

    renderPanel({
      view: {
        activeSession: {
          id: 'workspace-session',
          projectId: 'project-1',
          title: 'Research Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      }
    })
    expect(getConversationHeader().textContent).toContain('Research Session')
    const progress = getConversationHeader().querySelector<HTMLButtonElement>(
      '[aria-label="Copying files… View progress"]'
    )!
    act(() => progress.click())
    expect(usePackageOperationStore.getState().open).toBe(true)
  })

  it('opens diagnostics from the header even while a running Session is not hydrated', () => {
    const session: ChatSession = {
      id: 'diagnostic-session',
      projectId: 'project-1',
      title: 'Session diagnostics',
      cwd: '/workspace',
      status: 'running',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      contentLoaded: false
    }
    const exportDiagnostics = vi.fn()
    renderPanel({ view: { activeSession: session }, sessionTools: { exportDiagnostics } })
    const button = getConversationHeader().querySelector<HTMLButtonElement>(
      '[aria-label="Export diagnostics…"]'
    )!
    expect(button).not.toBeNull()
    expect(button.disabled).toBe(false)
    act(() => button.click())
    expect(exportDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }))
  })

  it('keeps a failed Session body error inside the conversation region', () => {
    const session: ChatSession = {
      id: 'broken-session',
      projectId: 'project-1',
      title: 'Broken history',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      contentLoaded: false
    }
    const retry = vi.fn()
    renderPanel({
      view: {
        activeSession: session,
        sessionLoadError:
          'Could not reload the saved conversation. Retained changes were kept. Please try again.',
        onRetrySessionLoad: retry
      }
    })

    expect(container.querySelector('[data-testid="session-persistence-alert"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="session-switch-skeleton"]')).toBeNull()
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-persistence-retry"]'
    )
    expect(button).not.toBeNull()
    act(() => button?.click())
    expect(retry).toHaveBeenCalledOnce()
  })

  it('opens an empty side chat from the persistent header menu without sending the main draft', async () => {
    const createDraft = vi.fn(() => 'empty-side-chat')
    const start = vi.fn()
    const changeDoc = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'header-session',
          projectId: 'project-a',
          title: 'Research',
          cwd: '/workspace',
          status: 'running',
          messages: planOriginMessages(),
          createdAt: 1,
          updatedAt: 2
        }
      },
      composer: {
        view: { doc: docFromText('Keep this draft') },
        actions: { changeDoc }
      },
      sideChat: { createDraft },
      conversation: { actions: { sideChat: { start } } },
      sessionTools: { exportDiagnostics: vi.fn() }
    })
    const header = getConversationHeader()
    const trigger = header.querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!
    const diagnostics = header.querySelector('[aria-label="Export diagnostics…"]')!
    expect(
      diagnostics.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(trigger.className).not.toMatch(/opacity-0|invisible|hidden/)
    await act(async () => trigger.click())
    await act(async () =>
      document.querySelector<HTMLElement>('[data-action-id="new-side-chat"]')!.click()
    )
    expect(createDraft).toHaveBeenCalledExactlyOnceWith()
    expect(start).not.toHaveBeenCalled()
    expect(changeDoc).not.toHaveBeenCalled()
    expect(getComposerEditor().textContent).toContain('Keep this draft')
  })

  it('passes pending credential state to the header menu availability projection', async () => {
    const activeSession: ChatSession = {
      id: 'credential-header',
      projectId: 'project-a',
      title: 'Research',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const execute = vi.fn()
    const disabled = vi.fn(({ presentedStatus }: { presentedStatus: string }) =>
      presentedStatus.startsWith('waiting-')
    )
    renderPanel({
      view: { activeSession },
      permissions: {
        ...createPanelDefaults().permissions,
        credentialRequests: [
          {
            id: 'credential-1',
            credentialId: 'openalex',
            connector: 'literature',
            method: 'openalex_search_works',
            sessionId: activeSession.id
          }
        ]
      },
      sessionTools: {
        menuBindings: {
          fork: {
            execute,
            disabled
          }
        }
      }
    })
    await act(async () =>
      getConversationHeader()
        .querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!
        .click()
    )
    const fork = document.querySelector<HTMLButtonElement>('[data-action-id="fork"]')!
    expect(disabled).toHaveBeenLastCalledWith(
      expect.objectContaining({ presentedStatus: 'waiting-for-user' })
    )
    expect(fork.disabled).toBe(true)
    await act(async () => fork.click())
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps header actions waiting for a remote approval without creating an empty permission card', async () => {
    const activeSession: ChatSession = {
      id: 'remote-header',
      projectId: 'project-a',
      title: 'Remote research',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    useComputeStore.getState().enqueueApproval({
      id: 'remote-approval',
      session_id: activeSession.id,
      provider_id: 'ssh:cluster',
      provider_name: 'Cluster',
      shape: 'direct_ssh',
      intent: 'Run remote analysis',
      operation: 'call_command',
      command_preview: 'python analysis.py',
      command_full: 'python analysis.py'
    })
    const execute = vi.fn()
    const disabled = vi.fn(({ presentedStatus }: { presentedStatus: string }) =>
      presentedStatus.startsWith('waiting-')
    )
    renderPanel({
      view: { activeSession },
      conversation: { availability: { submit: true } },
      composer: { view: { doc: docFromText('Keep the research draft') } },
      sessionTools: { menuBindings: { fork: { execute, disabled } } }
    })
    await act(async () =>
      getConversationHeader()
        .querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!
        .click()
    )
    const fork = document.querySelector<HTMLButtonElement>('[data-action-id="fork"]')!
    expect(disabled).toHaveBeenLastCalledWith(
      expect.objectContaining({ presentedStatus: 'waiting-permission' })
    )
    expect(fork.disabled).toBe(true)
    expect(container.querySelector('[data-testid="permission-composer"]')).toBeNull()
    expect(getComposerForm().getAttribute('aria-hidden')).toBeNull()
    expect(getComposerEditor().textContent).toContain('Keep the research draft')
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled
    ).toBe(true)
    await act(async () => fork.click())
    expect(execute).not.toHaveBeenCalled()
  })

  it('opens Session information and routes editing through the owner', () => {
    const session: ChatSession = {
      id: 'info-session',
      projectId: 'project-1',
      title: 'Session details',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const editSession = vi.fn()
    renderPanel({ view: { activeSession: session }, sessionTools: { editSession } })
    act(() =>
      getConversationHeader()
        .querySelector<HTMLButtonElement>('[aria-label^="Session information:"]')!
        .click()
    )
    const edit = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Edit session'
    )!
    act(() => edit.click())
    expect(editSession).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('forwards the current Session pin action through the information card', async () => {
    const session: ChatSession = {
      id: 'pin-info-session',
      projectId: 'project-1',
      title: 'Session details',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    const toggle = vi.fn().mockResolvedValue(undefined)
    renderPanel({
      view: { activeSession: session },
      sessionTools: { togglePin: toggle }
    })
    act(() =>
      getConversationHeader()
        .querySelector<HTMLButtonElement>('[aria-label^="Session information:"]')!
        .click()
    )
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!.click())
    expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }))
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('closes the information card when switching Sessions', () => {
    const session: ChatSession = {
      id: 'first-info-session',
      projectId: 'project-1',
      title: 'First Session',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    renderPanel({ view: { activeSession: session } })
    act(() =>
      getConversationHeader()
        .querySelector<HTMLButtonElement>('[aria-label^="Session information:"]')!
        .click()
    )
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    renderPanel({
      view: { activeSession: { ...session, id: 'second-info-session', title: 'Second Session' } }
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(getConversationHeader().textContent).toContain('Second Session')
  })

  it('keeps stable title spacing independent of sidebar state', () => {
    renderPanel()

    expect(getConversationHeader().className.split(' ')).toEqual(
      expect.arrayContaining(['px-4', 'pt-2'])
    )
    expect(getConversationHeader().className.split(' ')).not.toContain('pl-8')
    const messageButton = getConversationHeader().querySelector<HTMLButtonElement>(
      '[aria-label^="Messages,"]'
    )
    expect(messageButton).not.toBeNull()
    expect(messageButton?.className.split(' ')).toContain('md:hidden')
    const surfaceFade = container.querySelector('[data-testid="composer-surface-fade"]')
    expect(surfaceFade?.classList.contains('-top-12')).toBe(true)
    expect(surfaceFade?.classList.contains('h-12')).toBe(true)
  })
})

describe('ConversationPanel composer errors', () => {
  it.each(['action', 'composer'] as const)(
    'shows a retryable capability read failure from %s without claiming the Specialist was removed',
    (surface) => {
      const failure =
        "Error invoking remote method 'acp:send-prompt': DelegateMessagePreAcceptanceError: The Specialist Skills or Connectors could not be loaded. Try sending again."
      renderPanel({
        view: { actionError: surface === 'action' ? failure : null },
        composer: {
          view: {
            error: surface === 'composer' ? failure : null,
            doc: docFromText('Keep this draft')
          }
        },
        conversation: { availability: { submit: true } },
        specialist: { view: { specialist: { unavailable: false } } }
      })
      expect(container.textContent).toContain(
        'The Specialist Skills or Connectors could not be loaded. Try sending again.'
      )
      expect(container.querySelector('h2')?.textContent).not.toContain(
        'Error invoking remote method'
      )
      expect(container.textContent).not.toContain('Choose another Specialist before sending')
      expect(container.querySelector('.text-status-warning-foreground')).not.toBeNull()
      expect(getComposerEditor().textContent).toBe('Keep this draft')
      expect(
        container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled
      ).toBe(false)
    }
  )

  it('renders composer failures in the shared error Alert', () => {
    renderPanel({ composer: { view: { error: 'Annotation payload is too large.' } } })

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('An unexpected application error occurred')
    const notice = container.querySelector('[data-testid="composer-notice-slot"]')
    expect(notice?.getAttribute('data-alert-level')).toBe('error')
    expect(notice?.querySelector('pre')?.textContent).toContain('Annotation payload is too large.')
    expect(notice?.querySelector('.text-status-failure-foreground')).not.toBeNull()
    expect(alert?.className).not.toContain('bg-red-50')
  })

  it.each([false, true])(
    'gates Artifact publication retry for imported history (%s)',
    (imported) => {
      const request = vi.fn()
      const pendingPath = '/data/artifacts/project-a/artifact-session-1/.pending/run-1/report.md'
      const activeSession: ChatSession = {
        id: 'session-artifact-retry',
        projectId: 'project-a',
        title: 'Artifact retry',
        cwd: '/workspace',
        status: 'error',
        error: 'Generated file finalization failed: disk temporarily unavailable',
        failure: { category: 'internal' as const, diagnostics: {} },
        messages: [
          {
            ...planOriginMessages()[0],
            turnOutcome: {
              kind: 'failed',
              settledAt: 2,
              error: 'Generated file finalization failed: disk temporarily unavailable',
              failure: { category: 'internal' as const, diagnostics: {} },
              recovery: 'retry-artifact-publication'
            }
          },
          {
            id: 'message-1',
            role: 'agent',
            responseToMessageId: 'plan-origin',
            content: 'Created the report.',
            status: 'complete',
            eventIds: ['artifact-event-1'],
            artifactIds: ['artifact-session-1:run-1:report.md'],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        artifacts: [
          {
            id: 'artifact-session-1:run-1:report.md',
            kind: 'managed-file',
            name: 'report.md',
            path: pendingPath,
            fileUrl: `file://${pendingPath}`,
            size: 10,
            mtimeMs: 1
          }
        ],
        createdAt: 1,
        updatedAt: 2
      }

      if (imported)
        activeSession.packageOrigin = {
          importId: 'import-1',
          sourceProjectId: 'source-project',
          sourceSessionId: 'source-session',
          importedAt: 1,
          manifestChecksum: 'a'.repeat(64)
        }
      renderPanel({
        view: { activeSession },
        workflows: { artifactFinalization: { request } }
      })

      const retry = container.querySelector<HTMLButtonElement>(
        '[aria-label="Retry Artifact publication"]'
      )
      const report = container.querySelector<HTMLButtonElement>('[aria-label="Report this error"]')
      expect(retry).not.toBeNull()
      expect(report).not.toBeNull()
      expect(
        container.querySelector('[data-slot="turn-outcome-notice"] pre')?.textContent
      ).toContain(activeSession.error)
      expect(retry?.parentElement?.classList.contains('flex-wrap')).toBe(true)
      expect(container.querySelector('[data-slot="turn-outcome-notice"]')).not.toBeNull()
      expect(retry?.disabled).toBe(imported)
      act(() => retry?.click())
      if (imported) expect(request).not.toHaveBeenCalled()
      else expect(request).toHaveBeenCalledExactlyOnceWith('session-artifact-retry', 'plan-origin')
    }
  )

  it('keeps the message viewport and its research action stable under the image editor', () => {
    const activeSession: ChatSession = {
      id: 'image-session',
      cwd: '/workspace',
      projectId: 'project-a',
      title: 'Image session',
      status: 'idle',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    function Editor(): React.JSX.Element {
      const [viewport, attach] = useState<HTMLDivElement | null>(null)
      useImageComposerTarget(imageEditorScope(activeSession)!, viewport)
      return <div ref={attach} />
    }
    const props = mergePanelProps(createPanelDefaults(), {
      view: { activeSession, canEditDraft: true }
    })
    const panel = <PanelHarness {...props} />
    const render = (editing: boolean): void => {
      act(() =>
        root.render(
          <ImageComposerBridgeProvider>
            {panel}
            {editing && <Editor />}
          </ImageComposerBridgeProvider>
        )
      )
    }
    render(false)
    const form = getComposerForm()
    const research = scrollerProps.onStartResearch
    expect(research).toEqual(expect.any(Function))
    render(true)
    const host = container.querySelector('[data-testid="conversation-image-composer"]')!
    expect(host.hasAttribute('hidden')).toBe(false)
    expect(host.classList.contains('absolute')).toBe(true)
    expect(form.hasAttribute('inert')).toBe(true)
    expect(form.classList.contains('invisible')).toBe(true)
    expect(form.classList.contains('hidden')).toBe(false)
    expect(scrollerProps.onStartResearch).toBe(research)
    render(false)
    expect(getComposerForm()).toBe(form)
    expect(form.hasAttribute('inert')).toBe(false)
  })

  it('keeps Turn Outcome actions stable across draft edits but never calls stale handlers', () => {
    const firstRequest = vi.fn()
    const nextRequest = vi.fn()
    const activeSession: ChatSession = {
      id: 'session-stable-actions',
      projectId: 'project-a',
      title: 'Stable actions',
      cwd: '/workspace',
      status: 'idle',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({
      view: { activeSession },
      workflows: { artifactFinalization: { request: firstRequest } }
    })
    const initial = scrollerProps.turnOutcomeActions as TurnOutcomeActions

    renderPanel({
      view: { activeSession },
      composer: { view: { doc: docFromText('typing a new draft') } },
      workflows: { artifactFinalization: { request: nextRequest } }
    })

    const afterDraftEdit = scrollerProps.turnOutcomeActions as TurnOutcomeActions
    expect(afterDraftEdit).toBe(initial)
    afterDraftEdit.onRetryArtifact('plan-origin')
    expect(firstRequest).not.toHaveBeenCalled()
    expect(nextRequest).toHaveBeenCalledExactlyOnceWith('session-stable-actions', 'plan-origin')
  })

  it('does not offer retry when Artifact provenance proof is invalid', () => {
    const activeSession: ChatSession = {
      id: 'session-artifact-invalid-proof',
      projectId: 'project-a',
      title: 'Artifact proof failure',
      cwd: '/workspace',
      status: 'error',
      error:
        'Generated file finalization cannot be retried: Artifact run claim is missing complete provenance context.',
      failure: { category: 'internal' as const, diagnostics: {} },
      messages: [],
      createdAt: 1,
      updatedAt: 2
    }

    renderPanel({ view: { activeSession } })

    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Retry Artifact publication"]')
    ).toBeNull()
  })
})

describe('ConversationPanel research starters', () => {
  it('applies the new conversation height only to the editor, including while disabled', () => {
    const doc: ComposerDoc = {
      nodes: [
        { type: 'artifact', id: 'file', source: 'upload', name: 'paper.pdf', path: '/paper.pdf' },
        { type: 'skill', id: 'skill', name: 'Analyze' },
        { type: 'session', sessionId: 'source', title: 'Previous research' },
        { type: 'pasted-text', id: 'paste', text: 'Long research notes' }
      ]
    }
    for (const canEditDraft of [true, false]) {
      renderPanel({ view: { canEditDraft }, composer: { view: { doc } } })
      const editor = getComposerEditor()
      expect(editor.classList.contains('min-h-20')).toBe(true)
      expect(editor.getAttribute('contenteditable')).toBe(String(canEditDraft))
      expect(Array.from(container.querySelectorAll('.min-h-20'))).toEqual([editor])
      expect(editor.querySelectorAll('[contenteditable="false"]')).toHaveLength(4)
    }
    renderPanel({
      view: {
        activeSession: {
          id: 'sent',
          projectId: 'project-a',
          title: 'First message',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      },
      composer: { view: { doc } }
    })
    expect(getComposerEditor().classList.contains('min-h-20')).toBe(false)
  })

  it('replaces existing draft and previous quick task prompts with templated variable slots', () => {
    const changeDoc = vi.fn()
    const submit = vi.fn()
    const literatureTemplate =
      'Search for the 5 most relevant representative biomedical papers from the past [[5 years]] on [[research topic]]. List the title, year, study subject, main findings, and DOI or source link, and briefly explain why each paper is worth reading; if fewer than 5 are found, state so honestly.'
    const readingTemplate =
      'Read [[paper title or pasted content]] in depth, outline its research question, study design, and main findings, and explain the evidence using key figures and tables. Point out the main limitations and implications for future research, and cite the corresponding locations in the original text.'
    const findButton = (label: string): HTMLButtonElement =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === label
      )!

    renderPanel({
      composer: { actions: { changeDoc } },
      conversation: { actions: { submit: { draft: submit } } }
    })
    const form = container.querySelector('[data-testid="ordinary-composer-form"]')
    act(() => findButton('Find literature').click())
    expect(changeDoc).toHaveBeenCalledWith(docFromTemplate(literatureTemplate))

    // Existing text or a previous quick task prompt is replaced cleanly rather than stacked.
    const existingDoc = {
      nodes: [
        { type: 'text' as const, text: 'Existing draft' },
        { type: 'skill' as const, id: 's1', name: 'Skill' }
      ]
    }
    renderPanel({ composer: { view: { doc: existingDoc }, actions: { changeDoc } } })
    expect(container.querySelector('[data-testid="ordinary-composer-form"]')).toBe(form)
    act(() => findButton('Deep paper reading').click())
    expect(changeDoc).toHaveBeenLastCalledWith(docFromTemplate(readingTemplate))
    expect(submit).not.toHaveBeenCalled()

    // Rendering the templated doc shows inline editable slot pills and supports Tab navigation.
    renderPanel({
      composer: { view: { doc: docFromTemplate(literatureTemplate) }, actions: { changeDoc } }
    })
    const editor = getComposerEditor()
    const slots = editor.querySelectorAll<HTMLElement>('[data-composer-node-type="slot"]')
    expect(slots).toHaveLength(2)
    expect(slots[0].getAttribute('data-slot-placeholder')).toBe('5 years')
    expect(slots[1].getAttribute('data-slot-placeholder')).toBe('research topic')

    act(() => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(window.getSelection()?.anchorNode).toBe(slots[0])
    act(() => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(window.getSelection()?.anchorNode).toBe(slots[1])
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })
      )
    })
    expect(window.getSelection()?.anchorNode).toBe(slots[0])

    renderPanel({ view: { canEditDraft: false } })
    expect(findButton('Find literature').disabled).toBe(true)
  })

  it('previews quick task prompts in muted text on hover, restores original draft on mouseout, and replaces on click', () => {
    const changeDoc = vi.fn()
    const literatureTemplate =
      'Search for the 5 most relevant representative biomedical papers from the past [[5 years]] on [[research topic]]. List the title, year, study subject, main findings, and DOI or source link, and briefly explain why each paper is worth reading; if fewer than 5 are found, state so honestly.'
    const readingTemplate =
      'Read [[paper title or pasted content]] in depth, outline its research question, study design, and main findings, and explain the evidence using key figures and tables. Point out the main limitations and implications for future research, and cite the corresponding locations in the original text.'

    renderPanel({
      composer: { view: { doc: docFromText('Existing draft') }, actions: { changeDoc } }
    })

    const rail = container.querySelector('[data-testid="research-scenario-rail"]')!
    const buttons = Array.from(rail.querySelectorAll('button'))
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Find literature',
      'Deep paper reading',
      'Statistical analysis',
      'Scientific plotting',
      'Academic translation',
      'Paper polishing',
      'Compare papers',
      'Method Q&A',
      'Public datasets',
      'Debug code',
      'Reviewer response',
      'Draft a report'
    ])

    const editor = getComposerEditor()
    const preview = (): HTMLElement | null =>
      container.querySelector('[data-testid="composer-prompt-preview"]')
    expect(preview()?.getAttribute('data-visible')).toBe('false')
    expect(preview()?.className).toContain('opacity-0')
    expect(preview()?.className).toContain('absolute')
    expect(preview()?.className).toContain('transition-opacity')
    expect(preview()?.querySelector('span')?.className).toContain('line-clamp-2')
    expect(editor.classList.contains('opacity-0')).toBe(false)
    expect(editor.textContent).toBe('Existing draft')

    // Hovering previews clean plain text (without [[...]] markers) while fading out the original draft.
    act(() => {
      buttons[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(preview()?.getAttribute('data-visible')).toBe('true')
    expect(preview()?.textContent).toBe(plainTextFromTemplate(literatureTemplate))
    expect(preview()?.textContent).not.toContain('[[')
    expect(preview()?.className).toContain('text-muted-foreground')
    expect(preview()?.className).toContain('opacity-100')
    expect(editor.classList.contains('opacity-0')).toBe(true)
    expect(changeDoc).not.toHaveBeenCalled()

    // Moving out fades out the preview and shows the original draft again.
    act(() => {
      buttons[0].dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
    })
    expect(preview()?.getAttribute('data-visible')).toBe('false')
    expect(preview()?.className).toContain('opacity-0')
    expect(editor.classList.contains('opacity-0')).toBe(false)
    expect(editor.textContent).toBe('Existing draft')

    // Hovering another option then clicking replaces the draft and clears the light preview.
    act(() => {
      buttons[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(preview()?.getAttribute('data-visible')).toBe('true')
    expect(preview()?.textContent).toBe(plainTextFromTemplate(readingTemplate))
    act(() => {
      buttons[1].click()
    })
    expect(preview()?.getAttribute('data-visible')).toBe('false')
    expect(preview()?.className).toContain('opacity-0')
    expect(editor.classList.contains('opacity-0')).toBe(false)
    expect(changeDoc).toHaveBeenCalledWith(docFromTemplate(readingTemplate))

    // Disabled state ignores hover previews.
    renderPanel({ view: { canEditDraft: false }, composer: { actions: { changeDoc } } })
    act(() => {
      buttons[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(preview()?.getAttribute('data-visible')).toBe('false')
  })

  it('keeps one editor form through first send and returns to the start only for a new conversation', () => {
    renderPanel({})
    const form = container.querySelector('[data-testid="ordinary-composer-form"]')
    const placement = (): string | null | undefined =>
      container
        .querySelector('[data-testid="conversation-composer-dock"]')
        ?.getAttribute('data-placement')
    expect(placement()).toBe('start')
    renderPanel({
      view: { actionError: 'Cannot send' },
      composer: { view: { doc: docFromText('Draft') } }
    })
    expect(placement()).toBe('start')
    const activeSession: ChatSession = {
      id: 'sent',
      projectId: 'project-a',
      title: 'First message',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({ view: { activeSession } })
    expect(placement()).toBe('bottom')
    expect(container.querySelector('[data-testid="ordinary-composer-form"]')).toBe(form)
    expect(container.querySelector('[data-testid="new-conversation-start"]')).toBeNull()
    renderPanel({
      view: { activeSession: { ...activeSession, status: 'error', error: 'Provider unavailable' } }
    })
    expect(placement()).toBe('bottom')
    renderPanel({})
    expect(placement()).toBe('start')
    expect(container.querySelector('[data-testid="ordinary-composer-form"]')).toBe(form)
  })
})

describe('ConversationPanel whole-window find', () => {
  it('owns the find handshake only while the new conversation start is mounted', () => {
    const listeners = new Set<() => void>()
    const stopReady = vi.fn()
    const announceWindowFindReady = vi.fn(() => stopReady)
    const announceWindowFindContentReady = vi.fn()
    const removeListener = vi.fn()
    const onShowWindowFind = vi.fn((listener: () => void) => {
      listeners.add(listener)
      return () => {
        removeListener()
        listeners.delete(listener)
      }
    })
    window.api.window = {
      announceWindowFindReady,
      announceWindowFindContentReady,
      onShowWindowFind
    } as unknown as Window['api']['window']

    renderPanel()
    expect(onShowWindowFind).toHaveBeenCalledTimes(1)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(1)
    expect(onShowWindowFind.mock.invocationCallOrder[0]).toBeLessThan(
      announceWindowFindReady.mock.invocationCallOrder[0]
    )
    expect(announceWindowFindContentReady).not.toHaveBeenCalled()
    for (let attempt = 0; attempt < 2; attempt++) {
      listeners.forEach((listener) => listener())
    }
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(2)
    renderPanel({ composer: { view: { doc: docFromText('Find my draft') } } })
    expect(onShowWindowFind).toHaveBeenCalledTimes(1)

    const activeSession: ChatSession = {
      id: 'find-session',
      projectId: 'project-a',
      title: 'Find conversation',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    // Loaded transcripts own their handshake; lazy content must not be acknowledged early.
    renderPanel({ view: { activeSession: { ...activeSession, contentLoaded: false } } })
    expect(listeners.size).toBe(0)
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(stopReady).toHaveBeenCalledTimes(1)
    expect(removeListener.mock.invocationCallOrder[0]).toBeLessThan(
      stopReady.mock.invocationCallOrder[0]
    )
    renderPanel({ view: { activeSession } })
    expect(announceWindowFindReady).toHaveBeenCalledTimes(1)
    expect(announceWindowFindContentReady).toHaveBeenCalledTimes(2)

    renderPanel()
    expect(listeners.size).toBe(1)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(2)
    renderPanel({
      conversation: {
        optimisticMessage: {
          id: 'pending-first-message',
          role: 'user',
          content: 'First prompt',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      }
    })
    expect(listeners.size).toBe(0)
    expect(stopReady).toHaveBeenCalledTimes(2)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(2)

    renderPanel()
    expect(listeners.size).toBe(1)
    expect(announceWindowFindReady).toHaveBeenCalledTimes(3)
    act(() => root.render(null))
    expect(listeners.size).toBe(0)
    expect(removeListener).toHaveBeenCalledTimes(3)
    expect(stopReady).toHaveBeenCalledTimes(3)
  })
})

describe('ConversationPanel session loading presentation', () => {
  it('shows a history page while retaining its incomplete-authority marker', () => {
    const partial: ChatSession = {
      id: 'paged-session',
      projectId: 'project-a',
      title: 'Paged',
      cwd: '/workspace',
      status: 'idle',
      contentLoaded: false,
      messages: [],
      createdAt: 1,
      updatedAt: 2,
      historyPage: { revision: 1, hasMore: true, beforeCursor: 'older', totalItems: 180 }
    }
    renderPanel({ view: { activeSession: partial } })
    expect(container.querySelector('[data-testid="session-switch-skeleton"]')).toBeNull()
    expect(container.querySelector('[data-testid="scroller-pending-elicitations"]')).not.toBeNull()
    expect(partial.contentLoaded).toBe(false)
  })

  it('replaces the transcript with a skeleton until lazy Session content is hydrated', () => {
    const loadingSession: ChatSession = {
      id: 'session-loading',
      projectId: 'project-a',
      title: 'Loading conversation',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      contentLoaded: false,
      activeMessageCount: 12,
      createdAt: 1,
      updatedAt: 2
    }

    renderPanel({ view: { activeSession: loadingSession } })

    expect(container.querySelector('[data-testid="session-switch-skeleton"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="scroller-pending-elicitations"]')).toBeNull()

    renderPanel({
      view: {
        activeSession: {
          ...loadingSession,
          contentLoaded: undefined,
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'Loaded content',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            }
          ]
        }
      }
    })

    expect(container.querySelector('[data-testid="session-switch-skeleton"]')).toBeNull()
    expect(container.querySelector('[data-testid="scroller-pending-elicitations"]')).not.toBeNull()
  })
})

const hasDropOverlay = (): boolean =>
  container.textContent?.includes('Drop files to attach') ?? false

beforeEach(() => {
  useWorkspaceOperationErrors.setState({ contextResets: {} })
  useWorkspaceElicitationFailures.setState({ failures: {} })
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  )
  resizeCallbacks = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback)
      }

      observe(): void {
        // Layout is driven explicitly by the test after geometry changes.
      }
      unobserve(): void {
        // Radix releases individual observed elements during cleanup.
      }
      disconnect(): void {
        // No resources are allocated by this test double.
      }
    }
  )
  window.api = {
    notebook: {
      state: vi.fn().mockResolvedValue({ runs: [] }),
      backgroundTasks: vi.fn().mockResolvedValue({ runs: [] }),
      onChanged: vi.fn(() => vi.fn()),
      cancelBackgroundRun: vi.fn()
    }
  } as unknown as Window['api']
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  onStageAttachmentFiles.mockClear()
  respondToSessionPlanMock.mockReset().mockResolvedValue(undefined)
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  useSettingsStore.setState(createInitialSettingsState())
  useComputeStore.setState({ pendingApprovals: [] })
  useSkillImportStore.setState(createInitialSkillImportState())
  usePackageOperationStore.setState({ operation: null, open: false, dismissedId: undefined })
  useSpecialistStore.setState({ items: [], isLoaded: true })
  mockHasRunningJobs = false
  mockAllJobs = []
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  container.remove()
})

describe('ConversationPanel context reset notice', () => {
  const session: ChatSession = {
    id: 'context-reset',
    projectId: 'project-a',
    title: 'Context reset',
    cwd: '/workspace',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  }
  const notice = 'Continuing in a new context using your saved conversation history.'

  it('expires after six seconds, stays dismissed on return, and allows a later reset', () => {
    vi.useFakeTimers()
    useWorkspaceOperationErrors.setState({ contextResets: { [session.id]: true } })
    renderPanel({ view: { activeSession: session } })
    act(() => vi.advanceTimersByTime(5999))
    expect(container.textContent).toContain(notice)
    renderPanel({ view: { activeSession: { ...session } } })
    act(() => vi.advanceTimersByTime(1))
    expect(container.textContent).not.toContain(notice)
    expect(useWorkspaceOperationErrors.getState().contextResets[session.id]).toBeUndefined()

    renderPanel()
    renderPanel({ view: { activeSession: session } })
    expect(container.textContent).not.toContain(notice)
    act(() => {
      useWorkspaceOperationErrors.setState({ contextResets: { [session.id]: true } })
    })
    expect(container.textContent).toContain(notice)
    act(() => vi.advanceTimersByTime(6000))
    expect(container.textContent).not.toContain(notice)
  })

  it('cancels the previous session timer and expires only the displayed session notice', () => {
    vi.useFakeTimers()
    const otherSession = { ...session, id: 'other-context-reset' }
    useWorkspaceOperationErrors.setState({
      contextResets: { [session.id]: true, [otherSession.id]: true }
    })
    renderPanel({ view: { activeSession: session } })
    act(() => vi.advanceTimersByTime(3000))
    renderPanel({ view: { activeSession: otherSession } })
    act(() => vi.advanceTimersByTime(3000))
    expect(container.textContent).toContain(notice)
    act(() => vi.advanceTimersByTime(3000))
    expect(container.textContent).not.toContain(notice)
    expect(useWorkspaceOperationErrors.getState().contextResets).toEqual({ [session.id]: true })
  })
})

describe('ConversationPanel Specialist reconfigure recovery', () => {
  const activeSession: ChatSession = {
    id: 'session-specialist-retry',
    projectId: 'project-a',
    title: 'Specialist retry',
    cwd: '/workspace',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  }

  const clickRetry = (): void => {
    const banner = container.querySelector('[data-notice-operation="reconfigure"]')
    const retryButton = Array.from(banner?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'Retry'
    )
    act(() => retryButton?.click())
  }

  const errorView = {
    sessionId: activeSession.id,
    specialistName: 'Specialist B',
    message: 'switch rejected',
    committed: false
  }

  it('retries an idle Specialist selection without submitting the draft', () => {
    const retrySpecialistSelection = vi.fn(() => true)
    const retryDraftReconfigure = vi.fn()
    renderPanel({
      view: { activeSession },
      specialist: {
        view: { specialist: { reconfigureError: errorView } },
        actions: { retrySpecialistSelection }
      },
      conversation: {
        actions: {
          submit: { draft: routeDraftSubmit({ reconfigure: retryDraftReconfigure }) }
        }
      }
    })

    const banner = container.querySelector('[data-notice-operation="reconfigure"]')
    expect(banner?.textContent).toContain('An unexpected application error occurred')
    expect(banner?.textContent).toContain('switch rejected')
    clickRetry()

    expect(retrySpecialistSelection).toHaveBeenCalledOnce()
    expect(retryDraftReconfigure).not.toHaveBeenCalled()
  })

  it('shows the failure reason when retrying an already saved selection rejects', () => {
    renderPanel({
      view: { activeSession },
      specialist: {
        view: {
          specialist: {
            reconfigureError: { ...errorView, committed: true, message: 'connection lost' }
          }
        }
      }
    })
    const banner = container.querySelector('[data-notice-operation="reconfigure"]')
    expect(banner?.textContent).toContain('An unexpected application error occurred')
    expect(banner?.textContent).toContain('connection lost')
  })

  it('keeps recovery available for a restored pending selection without an observed failure', () => {
    renderPanel({
      view: { activeSession },
      specialist: {
        view: { specialist: { reconfigureError: { ...errorView, committed: true, message: '' } } }
      }
    })
    const banner = container.querySelector('[data-notice-operation="reconfigure"]')
    expect(banner?.textContent).toContain('An unexpected application error occurred')
    expect(banner?.textContent).toContain('The agent session could not be reconfigured.')
    expect(banner?.textContent).toContain('Retry')
    expect(banner?.textContent).toContain('Choose another specialist')
    expect(banner?.textContent).toContain('Use None (Main Agent)')
  })

  it('shows progress instead of recovery actions while retrying a Specialist switch', () => {
    renderPanel({
      view: { activeSession: { ...activeSession, specialistId: 'previous' } },
      specialist: {
        view: {
          specialist: {
            barrierInFlight: true,
            historyId: undefined,
            reconfigureError: errorView
          }
        }
      }
    })

    const progress = container.querySelector('[data-testid="specialist-switch-loading"]')
    expect(progress?.getAttribute('role')).toBe('status')
    expect(progress?.classList.contains('sr-only')).toBe(true)
    const picker = container.querySelector('[data-testid="composer-specialist-picker-trigger"]')
    expect(picker?.getAttribute('aria-busy')).toBe('true')
    expect(picker?.querySelector('.animate-spin')).not.toBeNull()
    expect(progress?.textContent).toContain('Switching to Main Agent')
    expect(container.querySelector('[data-notice-operation="reconfigure"]')).toBeNull()
  })

  it('disables both send controls and Enter while a Specialist switch is in flight', () => {
    const submit = vi.fn()
    renderPanel({
      view: { activeSession },
      composer: { view: { doc: { nodes: [{ type: 'text', text: 'Keep this draft' }] } } },
      conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } },
      specialist: { view: { specialist: { barrierInFlight: true, historyId: 'target' } } }
    })
    const send = container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!
    const options = container.querySelector<HTMLButtonElement>('[aria-label="More send options"]')!
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')!
    act(() => {
      send.click()
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    expect(submit).not.toHaveBeenCalled()
    expect(send.disabled).toBe(true)
    expect(options.disabled).toBe(true)
    expect(
      container
        .querySelector('[aria-label="Send message options"]')
        ?.classList.contains('bg-bg-300')
    ).toBe(true)
    expect(editor.getAttribute('contenteditable')).toBe('true')
    expect(editor.textContent).toContain('Keep this draft')
  })

  it.each(['runtime-application-failed', 'pending-state-clear-failed'] as const)(
    'explains a completed %s failure before offering recovery',
    (reason) => {
      renderPanel({
        view: { activeSession },
        specialist: {
          view: { specialist: { reconfigureError: { ...errorView, committed: true, reason } } }
        }
      })
      const banner = container.querySelector('[data-notice-operation="reconfigure"]')
      expect(banner?.textContent).toContain('switch rejected')
      expect(banner?.textContent).toContain('An unexpected application error occurred')
      expect(container.querySelector('[data-testid="specialist-switch-loading"]')).toBeNull()
    }
  )

  it('keeps send-barrier Retry routed through draft submission', () => {
    const retrySpecialistSelection = vi.fn(() => false)
    const retryDraftReconfigure = vi.fn()
    renderPanel({
      view: { activeSession },
      specialist: {
        view: { specialist: { reconfigureError: errorView } },
        actions: { retrySpecialistSelection }
      },
      conversation: {
        actions: {
          submit: { draft: routeDraftSubmit({ reconfigure: retryDraftReconfigure }) }
        }
      }
    })

    clickRetry()

    expect(retrySpecialistSelection).toHaveBeenCalledOnce()
    expect(retryDraftReconfigure).toHaveBeenCalledOnce()
  })
})

describe('ConversationPanel composer intake', () => {
  it('previews automatic Reading before send and keeps the PDF attached when dismissed', () => {
    const dismissAutomaticReading = vi.fn()
    renderPanel({
      composer: {
        view: {
          attachments: [
            {
              id: 'upload-1',
              sessionId: '.pending',
              name: 'paper.pdf',
              originalName: 'paper.pdf',
              path: '/uploads/.pending/paper.pdf',
              mimeType: 'application/pdf',
              size: 42
            }
          ],
          readingContext: {
            automaticAttachmentCount: 1,
            automaticAttachments: [{ id: 'upload-1', name: 'paper.pdf' }]
          }
        },
        actions: { dismissAutomaticReading }
      }
    })

    const suggestion = container.querySelector('[data-testid="automatic-reading-suggestion"]')
    expect(suggestion?.closest('[data-testid="pdf-context-bar"]')?.textContent).toContain('Reading')
    expect(suggestion?.textContent).toContain('1 PDF will be linked when sent')
    expect(suggestion?.textContent).toContain('paper.pdf')
    expect(suggestion?.querySelector('[role="status"]')?.textContent).toBe('Link on send')
    expect(container.textContent).toContain('paper.pdf')

    act(() =>
      suggestion?.querySelector<HTMLButtonElement>('[aria-label="Keep as attachments"]')?.click()
    )
    expect(dismissAutomaticReading).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('paper.pdf')
  })

  it('keeps the automatic PDF name and a linking status after submitted attachments leave the draft', () => {
    renderPanel({
      composer: {
        view: {
          attachments: [],
          readingContext: {
            automaticAttachmentCount: 1,
            automaticAttachments: [{ id: 'upload', name: 'paper.pdf' }],
            isPending: true
          }
        }
      }
    })
    const suggestion = container.querySelector('[data-testid="automatic-reading-suggestion"]')!
    expect(suggestion.textContent).toContain('paper.pdf')
    expect(suggestion.querySelector('[role="status"]')?.textContent).toBe('Linking PDFs…')
    expect(suggestion.querySelector('[role="status"] .lucide-loader-circle')).not.toBeNull()
    expect(
      suggestion.querySelector<HTMLButtonElement>('[aria-label="Keep as attachments"]')?.disabled
    ).toBe(true)
    expect(suggestion.textContent).not.toContain('will be linked when sent')
  })

  it('groups linked PDFs and automatic follow-ups in a single Reading row', () => {
    const dismissAutomaticReading = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Reading session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      },
      composer: {
        view: {
          readingContext: {
            bindings: [
              {
                version: 1,
                bindingId: 'binding-1',
                sourceKind: 'artifact-version',
                sourceFileId: 'artifact-1',
                sourceVersionId: 'version-1',
                sourceSessionId: 'source-session',
                name: 'first.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 12,
                checksum: 'checksum-1',
                linkedAt: 1
              }
            ],
            automaticAttachments: [{ id: 'upload-2', name: 'second.pdf' }],
            automaticAttachmentCount: 1
          }
        },
        actions: { dismissAutomaticReading }
      }
    })

    const header = container.querySelector('[data-testid="composer-context-header"]')!
    expect(header.children).toHaveLength(1)
    const row = header.querySelector('[data-testid="pdf-context-bar"]')!
    expect(row.querySelector('[aria-label="Open PDF context first.pdf"]')).not.toBeNull()
    const suggestion = row.querySelector('[data-testid="automatic-reading-suggestion"]')
    expect(suggestion?.textContent).toContain('second.pdf')
    expect(suggestion?.textContent).toContain('1 PDF will be linked when sent')
    act(() =>
      suggestion?.querySelector<HTMLButtonElement>('[aria-label="Keep as attachments"]')?.click()
    )
    expect(dismissAutomaticReading).toHaveBeenCalledOnce()
  })

  it('places Discussion and Reading in one header outside the scrolling annotation list', () => {
    const discussion = createSessionDiscussionAnnotation({
      projectId: 'project',
      sourceSessionId: 'source',
      sourceTitle: 'Study',
      fingerprint: 'fp',
      branchId: 'main',
      stepId: 'step',
      stepOffsetMs: 0,
      excerpt: '',
      evidence: [{ kind: 'message', id: 'step', projectId: 'project', sessionId: 'source' }]
    })!
    renderPanel({
      composer: {
        view: {
          annotations: [
            discussion,
            {
              id: 'ordinary',
              kind: 'text',
              target: 'agent',
              quote: 'An ordinary annotation',
              source: { kind: 'agent-message', sessionId: 'source', messageId: 'step' }
            }
          ],
          readingContext: {
            bindings: [{ bindingId: 'paper', name: 'paper.pdf', draftSelection: true }]
          }
        }
      }
    })
    const header = container.querySelector('[data-testid="composer-context-header"]')!
    expect(header.querySelector('[data-testid="session-discussion-draft"]')).not.toBeNull()
    expect(header.querySelector('[data-testid="pdf-context-bar"]')).not.toBeNull()
    const list = container.querySelector('[data-testid="annotation-draft-list"]')!
    expect(list.textContent).toContain('An ordinary annotation')
    expect(header.contains(list)).toBe(false)
    expect(header.textContent).not.toContain('An ordinary annotation')
  })

  it('shows linked PDF context as a single-line chip that opens its preview', () => {
    const open = vi.fn()
    const unlink = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-1',
          projectId: 'project-1',
          title: 'Reading session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      },
      composer: {
        view: {
          readingContext: {
            bindings: [
              {
                version: 1,
                bindingId: 'binding-1',
                sourceKind: 'artifact-version',
                sourceFileId: 'artifact-1',
                sourceVersionId: 'version-1',
                sourceSessionId: 'source-session',
                name: 'paper.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 12,
                checksum: 'checksum-1',
                linkedAt: 1
              },
              {
                version: 1,
                bindingId: 'binding-2',
                sourceKind: 'upload-version',
                sourceFileId: 'upload-2',
                sourceVersionId: 'version-2',
                sourceSessionId: 'source-session',
                name: 'second.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 13,
                checksum: 'checksum-2',
                linkedAt: 2
              },
              {
                version: 1,
                bindingId: 'binding-3',
                sourceKind: 'upload-version',
                sourceFileId: 'upload-3',
                sourceVersionId: 'version-3',
                sourceSessionId: 'source-session',
                name: 'third.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 14,
                checksum: 'checksum-3',
                linkedAt: 3
              }
            ],
            pendingBindingId: undefined,
            isPending: false
          }
        },
        actions: { openReadingContext: open, unlinkReadingContext: unlink }
      }
    })

    const bar = container.querySelector('[data-testid="pdf-context-bar"]')
    expect(
      bar?.closest('[data-testid="composer-context-header"]')?.className.split(/\s+/)
    ).toContain('rounded-t-2xl')
    expect(bar?.textContent).toContain('Reading')
    expect(bar?.querySelector('svg.lucide-book-open[aria-hidden="true"]')).not.toBeNull()
    expect(bar?.textContent).toContain('paper.pdf')
    expect(bar?.textContent).toContain('second.pdf')
    expect(bar?.textContent).toContain('third.pdf')
    expect(bar?.querySelector('[aria-label="Choose PDFs for Reading"]')).not.toBeNull()
    expect(bar?.querySelectorAll('[aria-label^="Open PDF context "]')).toHaveLength(3)
    expect(
      bar?.querySelectorAll('[aria-label^="Open PDF context "] [aria-hidden="true"] svg')
    ).toHaveLength(3)
    // The page-position line is gone: the disclosure moved to the chip's tooltip.
    expect(bar?.textContent).not.toContain('Page')
    expect(bar?.textContent).not.toContain('Open the PDF')
    expect(bar?.textContent).toContain(
      'Linked to this conversation. The Agent reads only the pages needed for your question.'
    )
    const openButton = bar?.querySelector<HTMLButtonElement>(
      '[aria-label="Open PDF context paper.pdf"]'
    )
    act(() => openButton?.click())
    expect(open).toHaveBeenCalledWith('binding-1')

    const remove = bar?.querySelector<HTMLButtonElement>(
      '[aria-label="Remove PDF context paper.pdf"]'
    )
    expect(remove?.disabled).toBe(false)
    act(() => remove?.click())
    expect(unlink).toHaveBeenCalledWith('binding-1')
  })

  it('disables PDF context removal while the command is pending', () => {
    renderPanel({
      composer: {
        view: {
          readingContext: {
            bindings: [
              {
                version: 1,
                bindingId: 'binding-1',
                sourceKind: 'upload-version',
                sourceFileId: 'upload-1',
                sourceVersionId: 'version-1',
                sourceSessionId: 'source-session',
                name: 'paper.pdf',
                mimeType: 'application/pdf',
                sizeBytes: 12,
                checksum: 'checksum-1',
                linkedAt: 1
              }
            ],
            pendingBindingId: 'binding-1',
            isPending: true
          }
        },
        actions: { openReadingContext: vi.fn() }
      }
    })

    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Remove PDF context paper.pdf"]')
        ?.disabled
    ).toBe(true)
  })

  it('focuses the ordinary composer when the draft context changes', () => {
    renderPanel({
      view: {
        composerFocusKey: 'session-a'
      }
    })
    expect(document.activeElement).toBe(getComposerEditor())

    const navigationButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open navigation"]'
    )!
    navigationButton.focus()
    expect(document.activeElement).toBe(navigationButton)

    renderPanel({
      view: {
        composerFocusKey: 'session-b'
      }
    })
    expect(document.activeElement).toBe(getComposerEditor())
  })

  it('focuses the composer when a preview surface requests it', () => {
    renderPanel({
      view: {
        composerFocusKey: 'session-a'
      }
    })
    expect(document.activeElement).toBe(getComposerEditor())

    const navigationButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open navigation"]'
    )!
    navigationButton.focus()
    expect(document.activeElement).toBe(navigationButton)

    act(() => {
      window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT))
    })
    expect(document.activeElement).toBe(getComposerEditor())
  })

  it('returns keyboard focus from a control to the composer on Escape', () => {
    renderPanel()
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Open navigation"]')!
    button.focus()
    act(() => {
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(document.activeElement).toBe(getComposerEditor())
  })

  it('dismisses a focused tooltip and returns to the composer with one Escape', () => {
    renderPanel()
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Open navigation"]')!
    const tooltip = document.createElement('span')
    tooltip.id = 'escape-tooltip'
    tooltip.setAttribute('role', 'tooltip')
    document.body.append(tooltip)
    button.setAttribute('aria-describedby', tooltip.id)
    button.focus()
    const dismissTooltip = (event: KeyboardEvent): void => {
      event.preventDefault()
      tooltip.remove()
    }
    document.addEventListener('keydown', dismissTooltip, { capture: true, once: true })
    act(() =>
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    )
    expect(document.activeElement).toBe(getComposerEditor())
    expect(tooltip.isConnected).toBe(false)
  })

  it.each([
    'handled',
    'composing',
    'modified',
    'pointer',
    'blocked',
    'disabled',
    'dialog',
    'menu',
    'editable'
  ])('keeps Escape with its current owner (%s)', (owner) => {
    renderPanel({
      ...(owner === 'blocked'
        ? { permissions: { requests: [{ requestId: 'escape-blocked' } as never] } }
        : {}),
      ...(owner === 'disabled' ? { view: { canEditDraft: false } } : {})
    })
    const region = document.createElement('div')
    const target = document.createElement(owner === 'editable' ? 'input' : 'button')
    if (owner === 'dialog' || owner === 'menu') region.setAttribute('role', owner)
    region.append(target)
    document.body.append(region)
    target.focus()
    const matches =
      owner === 'pointer' ? vi.spyOn(target, 'matches').mockReturnValue(false) : undefined
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: owner === 'composing',
      ctrlKey: owner === 'modified'
    })
    if (owner === 'handled') event.preventDefault()
    try {
      act(() => target.dispatchEvent(event))
      expect(document.activeElement).toBe(target)
    } finally {
      matches?.mockRestore()
      region.remove()
    }
  })

  it('does not focus the hidden composer while a blocking interaction owns its lane', () => {
    renderPanel({
      view: {
        composerFocusKey: 'session-a'
      }
    })
    const navigationButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open navigation"]'
    )!
    navigationButton.focus()

    renderPanel({
      view: {
        composerFocusKey: 'session-blocked'
      },
      permissions: {
        requests: [{ requestId: 'permission-focus' } as never]
      }
    })

    expectComposerCoveredByBlockingOverlay()
    expect(document.activeElement).toBe(navigationButton)
  })

  it.each([false, true])(
    'does not replay composer focus after permission approval (preview focus: %s)',
    (previewFocus) => {
      renderPanel({ view: { composerFocusKey: 'session-a' } })
      if (previewFocus) {
        act(() => window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT)))
      }
      const navigationButton = container.querySelector<HTMLButtonElement>(
        '[aria-label="Open navigation"]'
      )!
      navigationButton.focus()
      renderPanel({
        view: { composerFocusKey: 'session-a' },
        permissions: { requests: [{ requestId: 'permission-focus' } as never] }
      })
      expectComposerCoveredByBlockingOverlay()
      renderPanel({ view: { composerFocusKey: 'session-a' } })
      expect(document.activeElement).toBe(navigationButton)
    }
  )

  it('does not focus the composer when opening a pending permission then approving it', () => {
    renderPanel({
      view: { composerFocusKey: 'session-blocked' },
      permissions: { requests: [{ requestId: 'permission-focus' } as never] }
    })
    expect(document.activeElement).not.toBe(getComposerEditor())
    renderPanel({ view: { composerFocusKey: 'session-blocked' } })
    expect(document.activeElement).not.toBe(getComposerEditor())
    act(() => window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT)))
    expect(document.activeElement).toBe(getComposerEditor())
  })

  it('does not refocus the composer when draft editing becomes available', () => {
    renderPanel({
      view: {
        composerFocusKey: 'session-preparing',
        canEditDraft: false
      }
    })
    const navigationButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open navigation"]'
    )!
    navigationButton.focus()

    renderPanel({
      view: {
        composerFocusKey: 'session-preparing',
        canEditDraft: true
      }
    })

    expect(document.activeElement).toBe(navigationButton)
  })

  it('keeps the Main composer available while a delegated question is pending', () => {
    renderPanel({
      view: {
        activeSession: delegatedQuestionSession()
      },
      conversation: {
        availability: {
          submit: true
        }
      }
    })

    expect(container.textContent).toContain('Asked by Researcher')
    expect(container.textContent).toContain('Which scope?')
    expect(getComposerEditor().getAttribute('contenteditable')).toBe('true')
    expect(getComposerForm().contains(getComposerEditor())).toBe(true)
  })

  it('keeps delegated Permission in the transcript without taking the main Composer lane', () => {
    const activeSession: ChatSession = {
      id: 'session-delegated-permission',
      projectId: 'project-a',
      title: 'Delegated permission',
      cwd: '/workspace',
      status: 'waiting-permission',
      interactionState: { permission: true, elicitation: false, plan: false },
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    renderPanel({
      view: { activeSession },
      conversation: { availability: { submit: true } },
      permissions: {
        requests: [
          {
            requestId: 'permission-delegated',
            sessionId: activeSession.id,
            toolCallId: 'tool-delegated',
            title: 'Run delegated command',
            options: [],
            delegated: {
              frameId: 'child-frame',
              attemptId: 'attempt-1',
              childTitle: 'Researcher',
              riskScope: 'This call only'
            }
          }
        ]
      }
    })

    expect(container.querySelector('[data-testid="permission-composer"]')).toBeNull()
    expect(container.querySelector('[data-testid="permission-approval-controls"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="scroller-visible-permission-pending"]')?.textContent
    ).toBe('true')
    expect(getComposerForm().hidden).toBe(false)
    expect(getComposerEditor().getAttribute('contenteditable')).toBe('true')
  })

  it('advances to the next Subagent request after Finish and removes an empty queue', async () => {
    const firstSession = delegatedQuestionSession()
    const graph = firstSession.conversationGraph!
    graph.frames.push({
      id: 'child-two',
      parentFrameId: 'root',
      originMessageId: 'root-prompt',
      originBindingState: 'validated',
      kind: 'delegate',
      delegateName: 'Reviewer',
      status: 'completed',
      activeBranchId: 'child-two-branch',
      createdAt: 3
    })
    graph.branches.push({
      id: 'child-two-branch',
      agentFrameId: 'child-two',
      headMessageId: 'child-two-message',
      createdAt: 3,
      updatedAt: 3
    })
    graph.messages.push({
      id: 'child-two-message',
      role: 'agent',
      content: 'I need the result format.',
      status: 'complete',
      eventIds: [],
      agentFrameId: 'child-two',
      introducedOnBranchId: 'child-two-branch',
      createdAt: 3,
      updatedAt: 3
    })
    const secondRequest: DelegatedQuestionRequest = {
      requestId: 'question-2',
      canonicalDigest: 'b'.repeat(64),
      sourceFrameId: 'child-two',
      sourceAttemptId: 'attempt-2',
      sourceRuntimeSegmentId: 'runtime-2',
      sourceMessageBranchId: 'child-two-branch',
      rootOriginMessageId: 'root-prompt',
      rootBranchId: 'root-branch',
      sourceName: 'Reviewer',
      questions: [
        { question: 'Which format?', options: [{ label: 'Narrative' }, { label: 'Table' }] }
      ],
      sequence: 2,
      askedAt: 3,
      status: 'pending',
      draftAnswers: [],
      draftQuestionIndex: 0
    }
    Object.assign(firstSession, {
      runtimeContext: {
        ...firstSession.runtimeContext!,
        delegatedWork: {
          ...firstSession.runtimeContext!.delegatedWork!,
          questionRequests: [
            ...firstSession.runtimeContext!.delegatedWork!.questionRequests!,
            secondRequest
          ]
        }
      }
    })
    const onRespondToElicitation = vi.fn().mockResolvedValue(undefined)
    const buttonNamed = (name: string): HTMLButtonElement | undefined =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === name
      )

    renderPanel({
      view: {
        activeSession: firstSession
      },
      elicitation: {
        respond: onRespondToElicitation
      }
    })
    expect(container.textContent).toContain('Asked by Researcher')
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Narrow"]')?.click()
    )
    await act(async () => buttonNamed('Finish')?.click())
    expect(onRespondToElicitation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: 'question-1',
        delegatedQuestion: expect.objectContaining({ action: 'confirm' })
      })
    )

    const secondSession = structuredClone(firstSession)
    Object.assign(secondSession, {
      runtimeContext: {
        ...secondSession.runtimeContext!,
        delegatedWork: {
          ...secondSession.runtimeContext!.delegatedWork!,
          questionRequests: secondSession.runtimeContext!.delegatedWork!.questionRequests!.slice(1)
        }
      }
    })
    renderPanel({
      view: {
        activeSession: secondSession
      },
      elicitation: {
        respond: onRespondToElicitation
      }
    })
    expect(container.textContent).toContain('Asked by Reviewer')
    expect(container.textContent).toContain('Which format?')
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Narrative"]')?.click()
    )
    await act(async () => buttonNamed('Finish')?.click())
    expect(onRespondToElicitation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: 'question-2',
        delegatedQuestion: expect.objectContaining({ action: 'confirm' })
      })
    )

    const emptySession = structuredClone(secondSession)
    Object.assign(emptySession, {
      runtimeContext: {
        ...emptySession.runtimeContext!,
        delegatedWork: {
          ...emptySession.runtimeContext!.delegatedWork!,
          questionRequests: []
        }
      }
    })
    renderPanel({
      view: {
        activeSession: emptySession
      },
      elicitation: {
        respond: onRespondToElicitation
      }
    })
    expect(container.querySelector('[data-testid="delegated-question-card"]')).toBeNull()
  })

  it.each([
    ['darwin', '⌘K'],
    ['win32', 'Ctrl+K'],
    ['linux', 'Ctrl+K']
  ])('shows the %s global-search shortcut in the placeholder', (platform, shortcut) => {
    const previousApi = window.api
    window.api = { platform } as Window['api']

    renderPanel()

    expect(getComposerEditor().getAttribute('data-placeholder')).toBe(
      `Ask anything — / skills · @ files · # sessions · ${shortcut} search · ↑↓ history`
    )
    window.api = previousApi
  })

  const datasetRequest = {
    requestId: 'dataset-request',
    sessionId: 'analysis',
    toolCallId: 'dataset-tool',
    message: 'Which dataset?',
    fields: [
      {
        id: 'dataset',
        label: 'Dataset',
        kind: 'single-select' as const,
        required: true,
        options: [
          { value: 'Alpha', label: 'Alpha' },
          { value: 'Beta', label: 'Beta' }
        ]
      }
    ]
  }
  const datasetTool = {
    id: datasetRequest.toolCallId,
    kind: 'tool' as const,
    title: 'Questions',
    status: 'in_progress' as const,
    eventIds: [],
    sortIndex: 1,
    promptMessageId: 'current',
    createdAt: 1,
    updatedAt: 1
  }
  const analysisSession: ChatSession = {
    id: datasetRequest.sessionId,
    projectId: 'project-a',
    title: 'Analysis',
    cwd: '/workspace',
    status: 'running',
    activeRun: { promptMessageId: 'current', startedAt: 1 },
    messages: [],
    liveInteractionState: { permission: false, elicitation: true },
    createdAt: 1,
    updatedAt: 1
  }

  it.each(['request', 'empty tool', 'pending record'])(
    'submits Beta once when the %s arrives first',
    async (first) => {
      const respond = vi.fn().mockResolvedValue(undefined)
      const pending = {
        ...datasetTool,
        elicitation: {
          message: datasetRequest.message,
          fields: datasetRequest.fields,
          state: 'pending' as const
        }
      }
      const activities = first === 'request' ? [] : [first === 'empty tool' ? datasetTool : pending]
      const view = { activeSession: { ...analysisSession, activities } }
      if (first !== 'request') {
        renderPanel({ view })
        expect(getComposerForm().classList.contains('invisible')).toBe(false)
        expect(getComposerForm().hasAttribute('inert')).toBe(true)
      }
      const elicitation = { requests: [datasetRequest], respond }
      renderPanel({ view, elicitation })
      const beta = (): HTMLInputElement | null =>
        container.querySelector('input[type="radio"][value="Beta"]')
      expect(beta()).not.toBeNull()
      await act(async () => beta()!.click())
      renderPanel({
        view: { activeSession: { ...analysisSession, activities: [pending] } },
        elicitation
      })
      expect(container.querySelectorAll('[data-testid="elicitation-composer"]')).toHaveLength(1)
      expect(beta()?.checked).toBe(true)
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="elicitation-composer"] button[type="submit"]'
          )!
          .click()
      })
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        requestId: 'dataset-request',
        action: 'accept',
        answers: [{ fieldId: 'dataset', value: 'Beta' }]
      })
      renderPanel({
        view: { activeSession: { ...analysisSession, liveInteractionState: undefined } }
      })
      expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
      expect(getComposerForm().hasAttribute('inert')).toBe(false)
    }
  )

  it('releases the composer when a late tool identifies a previous prompt', () => {
    const elicitation = { requests: [datasetRequest] }
    renderPanel({ view: { activeSession: analysisSession }, elicitation })
    expectComposerCoveredByBlockingOverlay()

    renderPanel({
      view: {
        activeSession: {
          ...analysisSession,
          activities: [{ ...datasetTool, promptMessageId: 'previous' }]
        }
      },
      elicitation
    })
    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(getComposerForm().hasAttribute('inert')).toBe(false)
  })

  it('saves early elicitation edits when the correlated activity arrives later', async () => {
    const choice = { ...datasetRequest.fields[0], required: false }
    const fields = [
      { ...choice, id: 'question_0' },
      { id: 'question_0_custom', label: 'Other', kind: 'text' as const },
      { ...choice, id: 'question_1', label: 'Comparison dataset' },
      { id: 'question_1_custom', label: 'Other', kind: 'text' as const }
    ]
    const request = {
      ...datasetRequest,
      fields,
      durable: { kind: 'agent-user-choice' as const, requestId: datasetRequest.requestId }
    }
    const session = analysisSession
    useSessionStore.setState({ ...createInitialSessionState(), sessions: [session] })
    const show = (): void =>
      renderPanel({
        view: { activeSession: useSessionStore.getState().sessions[0] },
        elicitation: { requests: [request] }
      })
    show()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="elicitation-option-Beta"]')!.click()
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Next question"]')!.click()
    })
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[aria-label="Type your own answer"]'
    )!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Written before activity'
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const switchAwayAndBack = (): void => {
      renderPanel({
        view: { activeSession: { ...session, id: 'writing', liveInteractionState: undefined } }
      })
      show()
      expect(
        container.querySelector<HTMLTextAreaElement>('[aria-label="Type your own answer"]')?.value
      ).toBe('Written before activity')
    }
    switchAwayAndBack()
    await act(async () =>
      useSessionStore.setState({
        sessions: [{ ...useSessionStore.getState().sessions[0], activities: [datasetTool] }]
      })
    )
    show()
    switchAwayAndBack()
    const currentTextarea = container.querySelector('[aria-label="Type your own answer"]')
    await act(async () =>
      useSessionStore.setState({
        sessions: [
          {
            ...useSessionStore.getState().sessions[0],
            activities: [
              {
                ...datasetTool,
                elicitation: {
                  message: request.message,
                  fields,
                  state: 'pending',
                  durable: request.durable
                }
              }
            ]
          }
        ]
      })
    )
    show()
    expect(container.querySelectorAll('[data-testid="elicitation-composer"]')).toHaveLength(1)
    expect(container.querySelector('textarea[aria-label="Type your own answer"]')).toBe(
      currentTextarea
    )
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.[request.toolCallId]?.values
        .question_1_custom
    ).toBe('Written before activity')
    await act(async () => root.unmount())
    root = createRoot(container)
    show()
    expect(
      container.querySelector<HTMLTextAreaElement>('[aria-label="Type your own answer"]')?.value
    ).toBe('Written before activity')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Previous question"]')!.click()
    })
    expect(
      container
        .querySelector('[data-testid="elicitation-option-Beta"]')
        ?.getAttribute('data-selected')
    ).toBe('true')
  })

  it('shows structured input in a content-bounded lane without notebook chrome', async () => {
    const fields = [
      {
        id: 'question_0',
        label: 'Skill type',
        kind: 'single-select' as const,
        options: [
          { value: 'integration', label: 'Multi-omics integration' },
          { value: 'clinical', label: 'Clinical statistics' }
        ]
      },
      {
        id: 'question_0_custom',
        label: 'Other',
        kind: 'text' as const
      }
    ]
    const activeSession: ChatSession = {
      id: 'session-elicitation',
      projectId: 'project-a',
      title: 'Structured input',
      cwd: '/workspace',
      status: 'running',
      messages: [],
      activities: [
        {
          id: 'tool-ask-1',
          kind: 'tool',
          title: 'AskUserQuestion',
          status: 'in_progress',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'What kind of skill are you trying to create?',
            fields,
            state: 'pending'
          }
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }

    useSessionStore.setState({ ...createInitialSessionState(), sessions: [activeSession] })
    mockAllJobs = [{ job_id: 'job-1', status: 'done', created_at: 1 }]
    renderPanel({
      view: {
        activeSession: activeSession
      },
      sessionTools: {
        notebookReference: {
          sessionId: activeSession.id,
          projectId: activeSession.projectId,
          workspaceCwd: '/workspace',
          notebookSessionRoot: '/notebook',
          dataRoot: '/data',
          runtimeRoot: '/runtime',
          runJsonPath: '/notebook/run.json'
        }
      },
      elicitation: {
        requests: [
          {
            requestId: 'elicitation-1',
            sessionId: activeSession.id,
            toolCallId: 'tool-ask-1',
            message: 'What kind of skill are you trying to create?',
            fields
          }
        ]
      }
    })

    const ownAnswer = container.querySelector<HTMLTextAreaElement>(
      '[aria-label="Type your own answer"]'
    )!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        ownAnswer,
        'Research draft'
      )
      ownAnswer.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(
      useSessionStore.getState().sessions[0].elicitationEditDrafts?.['tool-ask-1']
    ).toMatchObject({
      requestId: 'elicitation-1',
      activeQuestionIndex: 0,
      values: { question_0_custom: 'Research draft' }
    })
    const elicitationComposer = container.querySelector('[data-testid="elicitation-composer"]')
    expect(elicitationComposer).not.toBeNull()
    expect(
      elicitationComposer?.classList.contains(
        'max-h-[min(max(70dvh,min(18rem,calc(100dvh-2rem))),44rem)]'
      )
    ).toBe(true)
    expect(elicitationComposer?.classList.contains('overflow-visible')).toBe(true)
    expect(elicitationComposer?.classList.contains('px-px')).toBe(true)
    expect(elicitationComposer?.classList.contains('pb-px')).toBe(true)
    let resizeHandle = container.querySelector(
      '[aria-label="Resize question panel"]'
    ) as HTMLButtonElement
    expect(resizeHandle).not.toBeNull()
    expect(resizeHandle.classList.contains('touch-none')).toBe(true)
    expect(resizeHandle.classList.contains('[@media(pointer:coarse)]:h-11')).toBe(true)
    const scrollSurface = container.querySelector(
      '[data-testid="elicitation-composer-scroll"]'
    ) as HTMLDivElement
    expect(scrollSurface.classList.contains('overflow-hidden')).toBe(true)
    const optionsScroll = container.querySelector<HTMLElement>(
      '[data-testid="elicitation-options"]'
    )!
    expect(optionsScroll.classList.contains('overflow-y-auto')).toBe(true)
    expect(scrollSurface.classList.contains('overscroll-contain')).toBe(true)
    expect(scrollSurface.classList.contains('border-border-200')).toBe(true)
    expect(scrollSurface.classList.contains('shadow-sm')).toBe(true)
    expect(scrollSurface.classList.contains('shadow-card-opaque')).toBe(false)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Collapse question panel"]')!.click()
    })
    expect(
      container.querySelector<HTMLFormElement>('[data-testid="elicitation-choice-mode"]')?.hidden
    ).toBe(true)
    expect(container.querySelector('[aria-label="Resize question panel"]')).toBeNull()
    expectComposerCoveredByBlockingOverlay()
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="reveal-pending-elicitation"]')!
        .click()
    })
    expect(
      container.querySelector<HTMLFormElement>('[data-testid="elicitation-choice-mode"]')?.hidden
    ).toBe(false)
    expect(container.querySelector('[aria-label="Type your own answer"]')).toBe(ownAnswer)
    expect(document.activeElement).toBe(ownAnswer)
    expect(ownAnswer.value).toBe('Research draft')
    resizeHandle = container.querySelector(
      '[aria-label="Resize question panel"]'
    ) as HTMLButtonElement
    expectComposerChromeCovered('[aria-label="Open notebook"]')
    expectComposerChromeCovered('[data-testid="background-tasks-chip"]')

    const optionRows = container.querySelectorAll<HTMLElement>(
      '[data-elicitation-option-row="true"]'
    )
    expect(optionRows).toHaveLength(2)
    ;(elicitationComposer as HTMLElement).getBoundingClientRect = () => ({ height: 480 }) as DOMRect
    optionsScroll.getBoundingClientRect = () => ({ top: 80 }) as DOMRect
    Object.defineProperties(optionsScroll, {
      clientHeight: { configurable: true, value: 360 },
      scrollHeight: { configurable: true, value: 360 }
    })
    optionRows[1].getBoundingClientRect = () => ({ bottom: 180 }) as DOMRect

    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 })
      )
      resizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 200 }))
    })
    expect((elicitationComposer as HTMLElement).style.height).toBe('380px')

    act(() => {
      resizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 400 }))
      resizeHandle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 400 }))
    })
    expect((elicitationComposer as HTMLElement).style.height).toBe('288px')

    ;(elicitationComposer as HTMLElement).getBoundingClientRect = () => ({ height: 288 }) as DOMRect
    Object.defineProperties(optionsScroll, {
      clientHeight: { configurable: true, value: 168 },
      scrollHeight: { configurable: true, value: 168 }
    })
    act(() => {
      resizeHandle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }))
    })
    expect((elicitationComposer as HTMLElement).style.height).toBe('288px')

    Object.defineProperties(optionsScroll, {
      clientHeight: { configurable: true, value: 168 },
      scrollHeight: { configurable: true, value: 400 }
    })
    act(() => {
      resizeHandle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowUp' }))
    })
    expect((elicitationComposer as HTMLElement).style.height).toBe('320px')

    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 568 })
    ;(elicitationComposer as HTMLElement).getBoundingClientRect = () => ({ height: 300 }) as DOMRect
    Object.defineProperties(optionsScroll, {
      clientHeight: { configurable: true, value: 180 },
      scrollHeight: { configurable: true, value: 500 }
    })
    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 })
      )
      resizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 0 }))
      resizeHandle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 0 }))
    })
    expect((elicitationComposer as HTMLElement).style.height).toBe('398px')
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Collapse question panel"]')!.click()
    })

    renderPanel({
      view: {
        activeSession: {
          ...activeSession,
          activities: [
            {
              ...activeSession.activities![0],
              id: 'tool-ask-2',
              elicitation: {
                message: 'Choose the next skill type.',
                fields,
                state: 'pending'
              }
            }
          ]
        }
      },
      elicitation: {
        requests: [
          {
            requestId: 'elicitation-2',
            sessionId: activeSession.id,
            toolCallId: 'tool-ask-2',
            message: 'Choose the next skill type.',
            fields
          }
        ]
      }
    })

    const nextElicitationComposer = container.querySelector(
      '[data-testid="elicitation-composer"]'
    ) as HTMLDivElement
    expect(nextElicitationComposer).not.toBe(elicitationComposer)
    expect(nextElicitationComposer.style.height).toBe('')
    expect(
      container.querySelector<HTMLFormElement>('[data-testid="elicitation-choice-mode"]')?.hidden
    ).toBe(false)

    const surfaceFade = container.querySelector('[data-testid="composer-surface-fade"]')
    expect(surfaceFade?.classList.contains('-top-18')).toBe(true)
    expect(surfaceFade?.classList.contains('h-18')).toBe(true)
    expect(surfaceFade?.classList.contains('bg-gradient-to-t')).toBe(true)
    expect(surfaceFade?.classList.contains('from-bg-10')).toBe(true)
    expect(surfaceFade?.classList.contains('to-bg-10/0')).toBe(true)
    expect(
      container
        .querySelector('[data-testid="composer-card-backdrop"]')
        ?.classList.contains('hidden')
    ).toBe(true)
    expectComposerCoveredByBlockingOverlay()
    expect(
      container
        .querySelector('[aria-label="Cancel run"]')
        ?.closest('form')
        ?.classList.contains('invisible')
    ).toBe(true)

    renderPanel({
      view: {
        activeSession: {
          ...activeSession,
          status: 'idle',
          activities: activeSession.activities?.map((activity) => ({
            ...activity,
            status: 'completed',
            elicitation: activity.elicitation
              ? {
                  ...activity.elicitation,
                  state: 'answered',
                  answers: [{ fieldId: 'question_0', value: 'integration' }]
                }
              : undefined
          }))
        }
      },
      elicitation: {
        requests: []
      }
    })

    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(container.querySelector('[role="textbox"]')?.closest('form')?.hidden).toBe(false)
  })

  it('puts permission approval ahead of Ask-User in a content-bounded composer lane', () => {
    const activeSession: ChatSession = {
      id: 'session-existing',
      projectId: 'project-a',
      title: 'Permission request',
      cwd: '/workspace',
      status: 'waiting-permission',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    mockAllJobs = [{ job_id: 'job-1', status: 'done', created_at: 1 }]
    renderPanel({
      view: {
        activeSession: activeSession
      },
      sessionTools: {
        notebookReference: {
          sessionId: activeSession.id,
          projectId: activeSession.projectId,
          workspaceCwd: '/workspace',
          notebookSessionRoot: '/notebook',
          dataRoot: '/data',
          runtimeRoot: '/runtime',
          runJsonPath: '/notebook/run.json'
        }
      },
      permissions: {
        requests: [{ requestId: 'permission-1' } as never]
      },
      elicitation: {
        requests: [
          {
            requestId: 'elicitation-after-permission',
            sessionId: 'session-existing',
            toolCallId: 'tool-ask-after-permission',
            message: 'Which scope should the agent use?',
            fields: [
              {
                id: 'question_0',
                label: 'Scope',
                kind: 'single-select',
                options: [{ value: 'focused', label: 'Focused' }]
              }
            ]
          }
        ]
      }
    })

    const permissionComposer = container.querySelector(
      '[data-testid="permission-composer"]'
    ) as HTMLDivElement
    const scrollSurface = container.querySelector(
      '[data-testid="permission-composer-scroll"]'
    ) as HTMLDivElement
    const resizeHandle = container.querySelector(
      '[aria-label="Resize permission panel"]'
    ) as HTMLButtonElement

    expect(permissionComposer).not.toBeNull()
    expect(scrollSurface.classList.contains('overflow-y-auto')).toBe(true)
    expect(resizeHandle).not.toBeNull()
    expect(resizeHandle.classList.contains('active:bg-bg-200')).toBe(false)
    expect(container.querySelector('[data-testid="permission-approval-controls"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expectComposerChromeCovered('[aria-label="Open notebook"]')
    expect(container.querySelector('[data-testid="reveal-pending-elicitation"]')).toBeNull()
    expectComposerChromeCovered('[data-testid="background-tasks-chip"]')
    expectComposerCoveredByBlockingOverlay()
    expect(
      container
        .querySelector('[data-testid="composer-surface-fade"]')
        ?.classList.contains('-top-18')
    ).toBe(true)

    permissionComposer.getBoundingClientRect = () => ({ height: 320 }) as DOMRect
    Object.defineProperties(scrollSurface, {
      clientHeight: { configurable: true, value: 280 },
      scrollHeight: { configurable: true, value: 280 }
    })

    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 })
      )
      resizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 0 }))
      resizeHandle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 0 }))
    })
    expect(permissionComposer.style.height).toBe('320px')

    Object.defineProperty(scrollSurface, 'scrollHeight', { configurable: true, value: 620 })
    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1000 })
    act(() => {
      resizeHandle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 300 })
      )
      resizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: -300 }))
      resizeHandle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: -300 }))
    })
    expect(permissionComposer.style.height).toBe('660px')
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })

    renderPanel({
      permissions: {
        requests: [{ requestId: 'permission-2' } as never]
      }
    })
    const nextPermissionComposer = container.querySelector(
      '[data-testid="permission-composer"]'
    ) as HTMLDivElement
    expect(nextPermissionComposer).not.toBe(permissionComposer)
    expect(nextPermissionComposer.style.height).toBe('')
  })

  it('puts Session credential recovery in the content-bounded Composer lane', () => {
    const activeSession: ChatSession = {
      id: 'session-credential',
      projectId: 'project-a',
      title: 'OpenAlex credential',
      cwd: '/workspace',
      status: 'running',
      messages: [],
      createdAt: 1,
      updatedAt: 1
    }
    renderPanel({
      view: { activeSession },
      permissions: {
        ...createPanelDefaults().permissions,
        credentialRequests: [
          {
            id: 'credential-1',
            credentialId: 'openalex',
            connector: 'literature',
            method: 'openalex_search_works',
            sessionId: activeSession.id
          }
        ]
      },
      elicitation: {
        requests: [
          {
            requestId: 'elicitation-after-credential',
            sessionId: activeSession.id,
            toolCallId: 'tool-ask-after-credential',
            message: 'Which scope should the agent use?',
            fields: []
          }
        ]
      }
    })

    expect(container.querySelector('[data-testid="credential-composer"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="credential-composer-scroll"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Resize credential panel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="connector-credential-controls"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="scroller-credential-pending"]')?.textContent
    ).toBe('true')
    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expectComposerCoveredByBlockingOverlay()
  })

  it('restores the draft and queue after permission, credential, live question and plan', () => {
    const session: ChatSession = {
      ...analysisSession,
      messages: planOriginMessages(),
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      status: 'waiting-plan-approval',
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    const composer = { view: { doc: docFromText('Keep this draft') } }
    const conversation = {
      queue: {
        items: [{ id: 'later', text: 'Analyze next', attachmentCount: 0, phase: 'queued' as const }]
      }
    }
    const credential = {
      id: 'credential-1',
      credentialId: 'openalex',
      connector: 'literature',
      method: 'openalex_search_works',
      sessionId: session.id
    } as const
    const lanes = ['permission', 'credential', 'elicitation', 'plan']
    for (const lane of lanes) {
      renderPanel({
        composer,
        conversation,
        view: {
          activeSession: lane === 'plan' ? { ...session, liveInteractionState: undefined } : session
        },
        permissions: {
          requests: lane === 'permission' ? [{ requestId: 'permission-1' } as never] : [],
          credentialRequests: lane === 'permission' || lane === 'credential' ? [credential] : []
        },
        elicitation: { requests: lane === 'plan' ? [] : [datasetRequest] }
      })
      expect(
        lanes.filter((name) => container.querySelector('[data-testid="' + name + '-composer"]'))
      ).toEqual([lane])
      expectComposerCoveredByBlockingOverlay()
    }
    renderPanel({
      composer,
      conversation,
      view: {
        activeSession: {
          ...session,
          status: 'idle',
          activeRun: undefined,
          activePlanProjection: undefined,
          liveInteractionState: undefined
        }
      }
    })
    expect(getComposerForm().hasAttribute('inert')).toBe(false)
    expect(getComposerEditor().textContent).toBe('Keep this draft')
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-queue-trigger"]')!.click()
    )
    expect(container.querySelector('[data-testid="composer-queue-item"]')?.textContent).toContain(
      'Analyze next'
    )
  })

  it('serializes a pending question ahead of Plan approval in the shared blocking lane', () => {
    const fields = [
      {
        id: 'question_0',
        label: 'Scope',
        kind: 'single-select' as const,
        options: [
          { value: 'focused', label: 'Focused' },
          { value: 'broad', label: 'Broad' }
        ]
      },
      { id: 'question_0_custom', label: 'Other', kind: 'text' as const }
    ]
    const pendingActivity: NonNullable<ChatSession['activities']>[number] = {
      id: 'tool-choice-before-plan',
      kind: 'tool',
      title: 'Choose a scope',
      status: 'in_progress',
      eventIds: [],
      sortIndex: 1,
      promptMessageId: 'interaction-1',
      createdAt: 1,
      updatedAt: 1,
      elicitation: {
        message: 'Which scope should the Plan use?',
        fields,
        state: 'pending',
        durable: { kind: 'agent-user-choice', requestId: 'choice-before-plan' }
      }
    }
    const session: ChatSession = {
      id: 'session-choice-before-plan',
      projectId: 'project-a',
      title: 'Choice before Plan',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      liveInteractionState: { permission: false, elicitation: true },
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      activities: [pendingActivity],
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      },
      createdAt: 1,
      updatedAt: 2
    }

    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      }
    })

    expect(container.querySelector('[data-testid="elicitation-composer"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="elicitation-composer"] h3')?.textContent).toBe(
      'Scope'
    )
    expect(container.textContent).not.toContain('Plan ready for review')
    expectComposerCoveredByBlockingOverlay()

    renderPanel({
      view: {
        activeSession: {
          ...session,
          activities: [
            {
              ...pendingActivity,
              status: 'completed',
              elicitation: {
                ...pendingActivity.elicitation!,
                state: 'answered',
                answers: [{ fieldId: 'question_0', value: 'focused' }]
              }
            }
          ]
        },
        canEditDraft: false
      }
    })

    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(container.textContent).toContain('Plan ready for review')
    expectComposerCoveredByBlockingOverlay()
  })

  it('restores a durable pending choice from the persisted activity', async () => {
    const onRespondToElicitation = vi.fn().mockResolvedValue(undefined)
    const fields = [
      {
        id: 'question_0',
        label: 'Approach',
        kind: 'single-select' as const,
        options: [
          { value: 'minimal', label: 'Minimal' },
          { value: 'expanded', label: 'Expanded' }
        ]
      },
      { id: 'question_0_custom', label: 'Other', kind: 'text' as const }
    ]
    const activeSession: ChatSession = {
      id: 'session-restored-choice',
      projectId: 'project-a',
      title: 'Restored choice',
      cwd: '/workspace',
      status: 'waiting-for-user',
      messages: [],
      activities: [
        {
          id: 'tool-choice-1',
          kind: 'tool',
          title: 'Choose an approach',
          status: 'failed',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Choose an approach',
            fields,
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'choice-1' }
          }
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }

    renderPanel({
      view: {
        activeSession: activeSession
      },
      elicitation: {
        requests: [],
        respond: onRespondToElicitation
      }
    })

    const option = container.querySelector<HTMLButtonElement>(
      '[data-testid="elicitation-option-minimal"]'
    )
    expect(option).not.toBeNull()
    await act(async () => option?.click())
    expect(option?.getAttribute('data-selected')).toBe('true')
    expect(onRespondToElicitation).not.toHaveBeenCalled()
    const finish = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Finish'
    )
    await act(async () => finish?.click())

    expect(onRespondToElicitation).toHaveBeenCalledWith({
      requestId: 'choice-1',
      action: 'accept',
      answers: [{ fieldId: 'question_0', value: 'minimal' }],
      request: {
        requestId: 'choice-1',
        sessionId: 'session-restored-choice',
        toolCallId: 'tool-choice-1',
        message: 'Choose an approach',
        fields,
        durable: { kind: 'agent-user-choice', requestId: 'choice-1' }
      }
    })
  })

  it('keeps a prepared cold Ask-User answer blocked without showing recovery', async () => {
    let stored: PersistedChatSession = materializeSessionConversationGraph({
      id: 'session-cold-choice-flash',
      projectId: 'project-a',
      title: 'Cold choice',
      cwd: '/workspace',
      status: 'waiting-for-user',
      runtimeTranscriptOwner: 'main',
      messages: [
        {
          id: 'prompt-cold-choice',
          role: 'user',
          content: 'Prepare the report.',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      activities: [
        {
          id: 'tool-cold-choice',
          kind: 'tool',
          title: 'Choose an approach',
          status: 'in_progress',
          promptMessageId: 'prompt-cold-choice',
          eventIds: [],
          sortIndex: 1,
          createdAt: 2,
          updatedAt: 2,
          elicitation: {
            message: 'Choose an approach',
            fields: [
              {
                id: 'question_0',
                label: 'Approach',
                kind: 'single-select',
                options: [{ value: 'minimal', label: 'Minimal' }]
              },
              { id: 'question_0_custom', label: 'Other', kind: 'text' }
            ],
            state: 'pending',
            durable: {
              kind: 'agent-user-choice',
              requestId: 'choice-cold',
              promptMessageId: 'prompt-cold-choice'
            }
          }
        }
      ],
      createdAt: 1,
      updatedAt: 2
    })
    useSessionStore.setState({
      ...createInitialSessionState(),
      sessions: [hydrateSession(stored)]
    })
    useWorkspaceOperationErrors.setState({ errors: {}, diagnostics: {} })
    const owner = new AcpDurableContinuationContextOwner({
      loadSessionForContinuation: async () => structuredClone(stored),
      mutateRuntimeSession: async (_scope, mutate) => {
        stored = mutate(structuredClone(stored))
        useSessionStore.getState().applyDurableSessionProjection({
          source: useSessionStore.getState().sessions[0],
          session: stored,
          mode: 'runtime-transcript-authority'
        })
        return structuredClone(stored)
      }
    })
    const input = {
      projectId: stored.projectId,
      sessionId: stored.id,
      requestId: 'choice-cold',
      toolCallId: 'tool-cold-choice',
      action: 'accept' as const,
      answers: [{ fieldId: 'question_0', value: 'minimal' }]
    }
    const renderCurrent = (): void =>
      renderPanel({ view: { activeSession: useSessionStore.getState().sessions[0] } })
    renderCurrent()
    expect(container.querySelector('[data-testid="elicitation-composer"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Could not continue the task')

    // Match Main's prepared decision while runtime attachment is still pending.
    await owner.prepareElicitation(input)
    renderCurrent()
    expect(useWorkspaceOperationErrors.getState().errors).toEqual({})
    expect(container.querySelector('[data-testid="elicitation-recovery"]')).toBeNull()
    expect(container.textContent).not.toContain('Could not continue the task')
    expect(container.textContent).not.toContain('End this wait')
    expect(
      container.querySelector('[data-testid="ordinary-composer-form"]')?.hasAttribute('inert')
    ).toBe(true)
    expect(stored.activities?.[0].elicitation?.answers).toEqual(input.answers)

    // The normal second response retains the exact saved answer for provider delivery.
    await owner.prepareElicitation({ ...input, continuePrepared: true })
    renderCurrent()
    expect(container.querySelector('[data-testid="elicitation-recovery"]')).toBeNull()
    expect(container.textContent).not.toContain('Could not continue the task')
    expect(stored.activities?.[0].elicitation?.answers).toEqual(input.answers)
    expect(stored.activities?.[0].elicitation?.continuationPending).toBe(true)
  })

  it('scopes live Ask-User requests to the active session', () => {
    const fields = [
      {
        id: 'question_0',
        label: 'Course priority',
        kind: 'multi-select' as const,
        options: [
          { value: 'statistics', label: 'Statistics' },
          { value: 'visualization', label: 'Visualization' }
        ]
      },
      { id: 'question_0_custom', label: 'Other', kind: 'text' as const }
    ]
    const activeSession: ChatSession = {
      id: 'session-active-choice',
      projectId: 'project-a',
      title: 'Active choice',
      cwd: '/workspace',
      status: 'waiting-for-user',
      messages: [],
      activities: [
        {
          id: 'tool-active-choice',
          kind: 'tool',
          title: 'Choose course priorities',
          status: 'in_progress',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Which courses should be prioritized?',
            fields,
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'active-choice' }
          }
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }

    renderPanel({
      view: { activeSession },
      elicitation: {
        requests: [
          {
            requestId: 'foreign-choice',
            sessionId: 'session-foreign-choice',
            toolCallId: 'tool-foreign-choice',
            message: 'Choose a foreign option',
            fields: [
              {
                id: 'foreign',
                label: 'Foreign option',
                kind: 'single-select',
                required: true,
                options: [{ value: 'foreign', label: 'Foreign' }]
              }
            ]
          }
        ]
      }
    })

    expect(container.querySelector('[data-testid="elicitation-option-statistics"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Choose a foreign option')
  })

  it.each([true, false])('ignores a question owned by another branch (live: %s)', (live) => {
    const original = materializeSessionConversationGraph({
      id: 'question-branch',
      cwd: '/workspace',
      projectId: 'project',
      title: 'Branch question',
      status: 'waiting-for-user',
      messages: [planOriginMessages()[0]],
      createdAt: 1,
      updatedAt: 2,
      activities: [
        {
          id: 'ask',
          kind: 'tool',
          title: 'Other branch',
          status: 'in_progress',
          promptMessageId: planOriginMessages()[0].id,
          sortIndex: 1,
          eventIds: [],
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Other branch question',
            fields: [],
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'ask' }
          }
        }
      ]
    })
    const graph = original.conversationGraph!
    const sibling = { ...graph.branches[0], id: 'other-branch' }
    const activeSession = hydrateSession({
      ...original,
      conversationGraph: {
        ...graph,
        branches: [...graph.branches, sibling],
        frames: graph.frames.map((frame) => ({ ...frame, activeBranchId: sibling.id }))
      }
    })
    const request = {
      requestId: 'ask',
      toolCallId: 'ask',
      sessionId: original.id,
      message: 'Other branch question',
      fields: [],
      durable: { kind: 'agent-user-choice' as const, requestId: 'ask' }
    }
    renderPanel({ view: { activeSession }, elicitation: { requests: live ? [request] : [] } })
    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="ordinary-composer-form"]')?.hasAttribute('inert')
    ).toBe(false)
    expect(pendingWorkspaceElicitations(activeSession)).toEqual([])
  })

  it('does not block the composer for an orphaned non-durable Ask-User activity', () => {
    const activeSession: ChatSession = {
      id: 'session-orphaned-choice',
      projectId: 'project-a',
      title: 'Orphaned choice',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      activities: [
        {
          id: 'tool-orphaned-choice',
          kind: 'tool',
          title: 'Choose course priorities',
          status: 'completed',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Which courses should be prioritized?',
            fields: [
              {
                id: 'courses',
                label: 'Courses',
                kind: 'multi-select',
                options: [
                  { value: 'statistics', label: 'Statistics' },
                  { value: 'visualization', label: 'Visualization' }
                ]
              }
            ],
            state: 'pending'
          }
        }
      ],
      createdAt: 1,
      updatedAt: 1
    }

    renderPanel({
      view: { activeSession },
      elicitation: { requests: [] }
    })

    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(getComposerForm().hidden).toBe(false)
    expect(container.textContent).not.toContain('Waiting for a response')
  })

  it.each([
    NO_ACTIVE_PROVIDER_MESSAGE,
    EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE,
    'The selected model "old-model" is not available for this account.'
  ])(
    'shows the current question recovery even when older questions still appear to be waiting (%s)',
    async (providerError) => {
      const prompts = ['old-wait', 'old-error', 'current']
      let stored: PersistedChatSession = materializeSessionConversationGraph({
        id: 'saved-ask-user-recovery',
        projectId: 'project-a',
        title: 'Saved Ask User recovery',
        cwd: '/workspace',
        status: 'waiting-for-user',
        runtimeTranscriptOwner: 'main',
        messages: [
          ...prompts.map((key, index) => ({
            id: key,
            role: 'user' as const,
            content: 'Choose an option.',
            status: 'complete' as const,
            eventIds: [],
            createdAt: index * 3 + 1,
            updatedAt: index * 3 + 1
          })),
          {
            id: 'steering',
            role: 'user',
            responseToMessageId: 'current',
            content: 'Focus on the latest results.',
            status: 'complete',
            eventIds: [],
            createdAt: 10,
            updatedAt: 10
          }
        ],
        activities: prompts.map((key, index) => ({
          id: key + '-question',
          kind: 'tool' as const,
          title: 'Choose an option',
          status: 'completed' as const,
          eventIds: [],
          promptMessageId: key,
          sortIndex: index * 3 + 2,
          createdAt: index * 3 + 2,
          updatedAt: index * 3 + 3,
          elicitation: {
            message: 'Choose an option.',
            fields: [],
            state: 'declined' as const,
            respondedAt: index * 3 + 3,
            continuationPending: true as const,
            continuationRecovery:
              key === 'old-wait'
                ? undefined
                : {
                    error:
                      key === 'old-error'
                        ? 'Previous question failed'
                        : `Error invoking remote method 'acp:resume-session': ApplicationCommandError: ${providerError}`
                  },
            durable: {
              kind: 'agent-user-choice' as const,
              requestId: key + '-request',
              promptMessageId: key
            }
          }
        })),
        createdAt: 1,
        updatedAt: 10
      })
      const owner = new AcpDurableContinuationContextOwner({
        loadSessionForContinuation: async () => structuredClone(stored),
        mutateRuntimeSession: async (_scope, mutate) => {
          stored = mutate(structuredClone(stored))
          return structuredClone(stored)
        }
      })
      const respond = vi.fn(async ({ action, request, requestId }: ElicitationResponse) => {
        if (!request) throw new Error('Missing question request')
        await owner.prepareElicitation({
          projectId: stored.projectId,
          sessionId: stored.id,
          toolCallId: request.toolCallId,
          requestId,
          action
        })
      })
      const activeSession = hydrateSession(stored)
      expect(pendingWorkspaceElicitations(activeSession).map(({ requestId }) => requestId)).toEqual(
        ['current-request']
      )

      renderPanel({
        view: { activeSession },
        elicitation: { requests: pendingWorkspaceElicitations(activeSession), respond },
        agentControls: {
          modelUnavailable: true,
          modelConfiguration: {
            providerId: 'removed',
            model: 'old-model',
            reasoningEffort: 'default'
          }
        }
      })

      expect(
        container.querySelector('[data-testid="elicitation-continuation-progress"]')
      ).toBeNull()
      const recovery = container.querySelector('[data-testid="elicitation-recovery"]')
      expect(recovery?.textContent).toContain('Session model unavailable')
      expect(recovery?.textContent).toContain('Your response was saved.')
      expect(recovery?.textContent).toContain(
        'Select “End this wait”, then choose an available model in the message composer.'
      )
      expect(recovery?.textContent).toContain(providerError)
      expect(recovery?.textContent).not.toContain('Previous question failed')
      expect(recovery?.querySelector('[data-testid="mock-model-picker"]')).toBeNull()
      expect(recovery?.textContent).not.toContain('Retry continuation')

      await act(async () =>
        [...(recovery?.querySelectorAll('button') ?? [])]
          .find((button) => button.textContent === 'End this wait')!
          .click()
      )

      expect(respond).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'current-request', action: 'cancel' })
      )
      expect(stored.status).toBe('idle')
      expect(stored.activities?.[0].elicitation?.continuationPending).toBe(true)
      expect(stored.activities?.[1].elicitation?.continuationRecovery?.error).toBe(
        'Previous question failed'
      )

      // Even when a legacy status says "waiting", recorded older questions do not block the composer.
      const settled = hydrateSession({ ...stored, status: 'waiting-for-user' })
      renderPanel({ view: { activeSession: settled }, elicitation: { requests: [], respond } })
      expect(pendingWorkspaceElicitations(settled)).toEqual([])
      expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
      const composer = container.querySelector('[data-testid="ordinary-composer-form"]')
      expect(composer?.hasAttribute('inert')).toBe(false)
      expect(composer?.querySelector('[data-testid="mock-model-picker"]')).not.toBeNull()
    }
  )

  it('retains the saved-question recovery exit after navigating away during a failed recovery write', async () => {
    const session: ChatSession = {
      id: 'saved-question-session',
      projectId: 'project-a',
      title: 'Choose',
      cwd: '/workspace',
      status: 'waiting-for-user',
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      activities: [
        {
          id: 'saved-question',
          kind: 'tool',
          title: 'Choose',
          status: 'completed',
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          eventIds: [],
          elicitation: {
            message: 'Choose',
            fields: [],
            state: 'answered',
            continuationPending: true,
            durable: { kind: 'agent-user-choice', requestId: 'saved-choice' }
          }
        }
      ]
    }
    const respond = vi.fn().mockResolvedValue(undefined)
    renderPanel({ view: { activeSession: session }, elicitation: { respond } })
    expect(
      container.querySelector('[data-testid="elicitation-continuation-progress"]')
    ).not.toBeNull()
    renderPanel({ view: { activeSession: { ...session, id: 'other-session', activities: [] } } })
    await act(async () =>
      useWorkspaceElicitationFailures.setState({
        failures: {
          [session.id]: { requestId: 'saved-choice', error: 'Recovery persistence failed' }
        }
      })
    )
    expect(container.textContent).not.toContain('Recovery persistence failed')
    renderPanel({ view: { activeSession: session }, elicitation: { respond } })
    expect(container.querySelector('[data-testid="elicitation-recovery"]')).not.toBeNull()
    expect(container.textContent).toContain('Recovery persistence failed')
    expect(container.textContent).not.toContain('Retry continuation')
    expectComposerCoveredByBlockingOverlay()
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'End this wait')!
        .click()
    )
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'saved-choice', action: 'cancel' })
    )
    const nextQuestion = structuredClone(session)
    nextQuestion.activities![0].elicitation!.durable!.requestId = 'next-choice'
    renderPanel({ view: { activeSession: nextQuestion }, elicitation: { respond } })
    expect(
      container.querySelector('[data-testid="elicitation-continuation-progress"]')
    ).not.toBeNull()
    expect(container.textContent).not.toContain('Recovery persistence failed')
  })

  it.each(['answered', 'declined'] as const)(
    'offers End this wait when an asynchronous %s continuation cannot persist recovery',
    async (decision) => {
      const persisted = materializeSessionConversationGraph({
        id: 'async-continuation-failure',
        projectId: 'project-a',
        title: 'Choose',
        cwd: '/workspace',
        status: 'waiting-for-user',
        runtimeTranscriptOwner: 'main',
        messages: [
          {
            id: 'choice-prompt',
            role: 'user',
            content: 'Prepare the report.',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        activities: [
          {
            id: 'choice-question',
            kind: 'tool',
            title: 'Choose',
            status: 'completed',
            promptMessageId: 'choice-prompt',
            sortIndex: 2,
            createdAt: 2,
            updatedAt: 3,
            eventIds: [],
            elicitation: {
              message: 'Choose',
              fields: [],
              state: decision,
              respondedAt: 3,
              continuationPending: true,
              durable: {
                kind: 'agent-user-choice',
                requestId: 'saved-choice',
                promptMessageId: 'choice-prompt'
              }
            }
          }
        ],
        createdAt: 1,
        updatedAt: 3
      })
      const activeSession = hydrateSession(persisted)
      const respond = vi.fn().mockResolvedValue(undefined)
      useSessionStore.setState({ ...createInitialSessionState(), sessions: [activeSession] })
      renderPanel({ view: { activeSession }, elicitation: { requests: [], respond } })
      expect(
        container.querySelector('[data-testid="elicitation-continuation-progress"]')
      ).not.toBeNull()

      await act(async () =>
        applyWorkspaceRuntimeEvent({
          id: 'async-continuation-failed',
          timestamp: 4,
          kind: 'error',
          level: 'error',
          sessionId: activeSession.id,
          promptMessageId: 'choice-prompt',
          title: 'Could not continue the Agent task',
          text: 'Runtime terminal recovery timed out.'
        })
      )
      renderPanel({
        view: {
          activeSession,
          actionError: useWorkspaceOperationErrors.getState().errors[activeSession.id]
        },
        elicitation: { requests: [], respond }
      })

      expect(useSessionStore.getState().sessions[0]).toBe(activeSession)
      expect(
        container.querySelector('[data-testid="elicitation-continuation-progress"]')
      ).toBeNull()
      expect(container.querySelector('[data-testid="elicitation-recovery"]')).not.toBeNull()
      expect(container.textContent).toContain('Runtime terminal recovery timed out.')
      expect(container.textContent).not.toContain('Retry continuation')
      expectComposerCoveredByBlockingOverlay()
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((button) => button.textContent === 'End this wait')!
          .click()
      )
      expect(respond).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'saved-choice', action: 'cancel' })
      )
    }
  )

  it.each(
    (['before-rearm', 'after-rearm'] as const).flatMap((order) => [
      ...[false, true].flatMap((previousFailure) =>
        [false, true].map((authenticationRequired) => ({
          order,
          previousFailure,
          authenticationRequired,
          decision: 'answered' as const,
          failure: authenticationRequired
            ? 'Authentication required'
            : 'Runtime Session turn is already owned by another execution.'
        }))
      ),
      // The supplied recording shows both Finish and Skip returning the same question
      // after this error. Verify the public error/recovery boundary for both decisions;
      // this does not claim why the Specialist was unavailable in that installation.
      ...(['answered', 'declined'] as const).map((decision) => ({
        order,
        previousFailure: false,
        authenticationRequired: false,
        decision,
        failure: 'The bound specialist is unavailable.'
      }))
    ])
  )(
    'shows the question continuation failure when the error arrives $order (previous failure: $previousFailure, authentication: $authenticationRequired, decision: $decision, error: $failure)',
    async ({ order, previousFailure, authenticationRequired, decision, failure }) => {
      // This tests failure disclosure, not the still-unknown cause of the reported
      // admission rejection. Feed the public event contract emitted by AcpRuntime.
      const answers =
        decision === 'answered' ? [{ fieldId: 'question_0', value: 'confirm' }] : undefined
      const answered = materializeSessionConversationGraph({
        id: `question-continuation-${order}-${previousFailure}`,
        projectId: 'project-a',
        title: 'Confirm the report',
        cwd: '/workspace',
        status: 'waiting-for-user',
        runtimeTranscriptOwner: 'main',
        messages: [
          {
            id: 'report-prompt',
            role: 'user',
            content: 'Prepare the report.',
            ...(previousFailure
              ? {
                  turnOutcome: {
                    kind: 'failed' as const,
                    settledAt: 2,
                    error: 'Previous attempt failed'
                  }
                }
              : {}),
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        activities: [
          {
            id: 'report-question',
            kind: 'tool',
            title: 'Confirm the report',
            status: 'completed',
            promptMessageId: 'report-prompt',
            eventIds: ['question-answered'],
            sortIndex: 2,
            createdAt: 2,
            updatedAt: 3,
            elicitation: {
              message: 'Confirm the report?',
              fields: [
                {
                  id: 'question_0',
                  label: 'Confirmation',
                  kind: 'single-select',
                  options: [{ value: 'confirm', label: 'Confirm' }]
                },
                { id: 'question_0_custom', label: 'Other', kind: 'text' }
              ],
              state: decision,
              answers,
              respondedAt: 3,
              continuationPending: true,
              durable: {
                kind: 'agent-user-choice',
                requestId: 'report-choice',
                promptMessageId: 'report-prompt'
              }
            }
          }
        ],
        createdAt: 1,
        updatedAt: 3
      })
      const projected = hydrateSession(answered)
      useSessionStore.setState({ ...createInitialSessionState(), sessions: [projected] })
      useWorkspaceOperationErrors.setState({ errors: {}, diagnostics: {} })
      renderPanel({ view: { activeSession: projected }, elicitation: { requests: [] } })
      expect(
        container.querySelector('[data-testid="elicitation-continuation-progress"]')
      ).not.toBeNull()
      expect(container.querySelector('[data-testid="elicitation-recovery"]')).toBeNull()
      expectComposerCoveredByBlockingOverlay()
      const receiveError = async (): Promise<void> => {
        await applyWorkspaceRuntimeEvent({
          id: 'continuation-failed',
          timestamp: 4,
          kind: 'error',
          level: 'error',
          sessionId: answered.id,
          promptMessageId: 'report-prompt',
          title: 'Could not continue the Agent task',
          text: failure
        })
      }
      if (order === 'before-rearm') await receiveError()
      const rearmed = rearmUnacceptedElicitationContinuations(answered, 'report-prompt', {
        requestId: 'report-choice',
        toolCallId: 'report-question'
      })
      useSessionStore.getState().applyDurableSessionProjection({
        source: useSessionStore.getState().sessions[0],
        session: rearmed,
        mode: 'runtime-transcript-authority'
      })
      if (order === 'after-rearm') await receiveError()
      const current = useSessionStore.getState().sessions[0]
      expect(current.status).toBe('waiting-for-user')
      expect(pendingWorkspaceElicitations(current)[0]?.requestId).toBe('report-choice')
      const view = { activeSession: current }
      // Control: the existing error surface can display this failure beside a
      // pending question; the event consumer must deliver it to that surface.
      renderPanel({ view: { ...view, actionError: failure }, elicitation: { requests: [] } })
      expect(container.textContent).toContain(
        authenticationRequired ? 'Model provider credentials need attention' : failure
      )
      renderPanel({
        view: {
          ...view,
          actionError: useWorkspaceOperationErrors.getState().errors[current.id] ?? null
        },
        elicitation: { requests: [] }
      })
      expect(
        current.activities?.find(({ id }) => id === 'report-question')?.elicitation?.answers
      ).toEqual(answers)
      if (authenticationRequired) {
        expect(container.querySelector('[data-testid="elicitation-recovery"]')).not.toBeNull()
        expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
        expect(
          container
            .querySelector('[data-testid="ordinary-composer-form"]')
            ?.hasAttribute('inert') ?? true
        ).toBe(true)
        expect(container.textContent).toContain('Model provider credentials need attention')
        expect(
          [...container.querySelectorAll('button')].some(
            (button) => button.textContent === 'Model settings'
          )
        ).toBe(true)
        // Account recovery only restores the pending question; it neither answers nor replays it.
        renderPanel({
          view: {
            ...view,
            actionError: failure,
            authenticationRecovery: { required: false, openSettings: vi.fn() }
          },
          elicitation: { requests: [] }
        })
        expect(container.textContent).not.toContain('Model configuration needs attention')
        expect(pendingWorkspaceElicitations(current)[0]?.requestId).toBe('report-choice')
        expect(
          current.activities?.find(({ id }) => id === 'report-question')?.elicitation?.answers
        ).toEqual(answers)
      } else {
        expect(
          container.textContent,
          'The retryable question must explain why confirmation did not continue the task'
        ).toContain(failure)
      }
      expect(
        container.querySelector('[data-testid="elicitation-composer"]'),
        'A failed continuation must not send the user back to the same blocking question'
      ).toBeNull()
      expect(container.querySelector('[data-testid="elicitation-recovery"]')).not.toBeNull()
      expect(container.textContent).toContain('End this wait')
      expect(container.textContent).not.toContain('Retry continuation')
    }
  )

  it.each(['running', 'idle'] as const)(
    'does not restore an orphaned durable question that Main rejects while the task is %s',
    async (status) => {
      // Reproduce the reported boundary state: the task continues (or has finished),
      // no live request remains, but its recorded question still says pending.
      // Use Main's real response authority so the screenshot error is not mocked.
      const activeSession: ChatSession = {
        id: 'session-orphaned-durable-choice',
        projectId: 'project-a',
        title: 'Export the analysis to PDF',
        cwd: '/workspace',
        status,
        messages: [
          {
            id: 'export-prompt',
            role: 'user',
            content: 'Export the completed Markdown analysis to PDF.',
            status: 'complete',
            eventIds: [],
            createdAt: 1,
            updatedAt: 1
          }
        ],
        ...(status === 'running'
          ? { activeRun: { promptMessageId: 'export-prompt', startedAt: 1 } }
          : {}),
        activities: [
          {
            id: 'export-choice',
            kind: 'tool',
            title: 'AskUserQuestion',
            status: 'completed',
            promptMessageId: 'export-prompt',
            eventIds: [],
            sortIndex: 2,
            createdAt: 2,
            updatedAt: 3,
            elicitation: {
              message: 'How should the PDF be exported?',
              fields: [
                {
                  id: 'question_0',
                  label: 'Export method',
                  kind: 'single-select',
                  options: [{ value: 'agent', label: 'Let the agent decide' }]
                },
                { id: 'question_0_custom', label: 'Other', kind: 'text' }
              ],
              state: 'pending',
              durable: {
                kind: 'agent-user-choice',
                requestId: 'export-choice-request',
                promptMessageId: 'export-prompt'
              }
            }
          }
        ],
        createdAt: 1,
        updatedAt: 3
      }
      activeSession.conversationGraph =
        materializeSessionConversationGraph(activeSession).conversationGraph
      const authority = new AcpDurableContinuationContextOwner({
        loadSessionForContinuation: async () => structuredClone(activeSession)
      })
      let waitingSession: PersistedChatSession = {
        ...structuredClone(activeSession),
        status: 'waiting-for-user',
        activeRun: undefined
      }
      const waitingAuthority = new AcpDurableContinuationContextOwner({
        loadSessionForContinuation: async () => structuredClone(waitingSession),
        mutateRuntimeSession: async (_scope, mutate) => {
          waitingSession = {
            ...mutate(structuredClone(waitingSession)),
            runtimeTranscriptOwner: 'main'
          }
          return structuredClone(waitingSession)
        }
      })
      await expect(
        waitingAuthority.prepareElicitation({
          projectId: activeSession.projectId,
          sessionId: activeSession.id,
          requestId: 'export-choice-request',
          toolCallId: 'export-choice',
          action: 'decline'
        })
      ).resolves.toMatchObject({ request: { requestId: 'export-choice-request' } })
      expect(waitingSession.activities![0].elicitation).toMatchObject({
        state: 'declined',
        continuationPending: true
      })
      expect(waitingSession.conversationGraph!.activities[0].elicitation).toEqual(
        waitingSession.activities![0].elicitation
      )
      expect(activeSession.activities![0].elicitation?.state).toBe('pending')
      await expect(
        authority.prepareElicitation({
          projectId: activeSession.projectId,
          sessionId: activeSession.id,
          requestId: 'export-choice-request',
          toolCallId: 'export-choice',
          action: 'decline'
        })
      ).rejects.toThrow('Durable elicitation no longer matches the pending Session activity.')
      const responseErrors: string[] = []
      useSessionStore.setState({ ...createInitialSessionState(), sessions: [activeSession] })
      renderPanel({
        view: { activeSession },
        elicitation: {
          requests: pendingWorkspaceElicitations(activeSession),
          respond: async (response) => {
            try {
              await authority.prepareElicitation({
                projectId: activeSession.projectId,
                sessionId: activeSession.id,
                requestId: response.requestId,
                toolCallId: response.request!.toolCallId!,
                action: response.action,
                answers: response.answers
              })
            } catch (error) {
              responseErrors.push((error as Error).message)
              throw error
            }
          }
        }
      })
      for (let attempt = 0; attempt < 2; attempt++) {
        const skip = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Skip'
        )
        if (!skip) break
        await act(async () => skip.click())
      }
      for (const error of responseErrors) {
        expect(error).toBe('Durable elicitation no longer matches the pending Session activity.')
      }
      expect(useSessionStore.getState().sessions[0].status).toBe(status)
      expect(
        getComposerForm().hasAttribute('inert'),
        `a question rejected as stale must not permanently prevent the next prompt: ${responseErrors.join('; ')}`
      ).toBe(false)
      expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
      expect(
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Skip'
        )
      ).toBeUndefined()
      expect(responseErrors).toEqual([])
    }
  )

  it('keeps attachment limits discoverable in the tooltip and touch fallback', () => {
    renderPanel()

    const guidance = 'Any file type · 10 GB per file. Large files are linked, not embedded.'
    expect(container.querySelector('[data-testid="menu-attach-files"]')?.textContent).toBe(
      'Attach files'
    )
    expect(
      [...container.querySelectorAll('[data-testid="tooltip-content"]')].some(
        (node) => node.textContent === guidance
      )
    ).toBe(true)

    const fallback = container.querySelector('[data-testid="attachment-limits-touch"]')
    expect(fallback?.textContent).toBe(guidance)
    expect(fallback?.className).toContain('hidden')
    expect(fallback?.className).toContain('[@media(pointer:coarse)]:block')

    renderPanel({
      view: {
        canEditDraft: false
      }
    })
    expect(fallback?.className).toContain('block')
    expect(fallback?.className).not.toContain('hidden')
  })

  it('keeps a pending Plan read-only after the Agent interaction ends without a decision', () => {
    const session: ChatSession = {
      id: 'session-settled-without-decision',
      projectId: 'project-a',
      title: 'Settled pending Plan',
      cwd: '/workspace',
      status: 'idle',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }

    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: true
      }
    })

    expect(container.textContent).not.toContain('Plan ready for review')
    expect(container.querySelector('[role="textbox"]')?.closest('form')?.classList).not.toContain(
      'hidden'
    )
    expect(container.querySelector('[data-testid="menu-view-plan"]')).not.toBeNull()
  })

  it('offers retry only for a failed attachment whose source is still available', () => {
    const retryTransfer = vi.fn()
    const failed = {
      transferId: 'failed',
      name: 'failed.csv',
      receivedBytes: 0,
      totalBytes: 12,
      status: 'error' as const,
      canRetry: true,
      error: 'Upload failed',
      errorDetail: 'disk full'
    }
    renderPanel({
      view: { actionError: failed.error },
      composer: {
        view: {
          error: failed.error,
          errorDetail: failed.errorDetail,
          attachmentNotice: { title: failed.error },
          transfers: [
            failed,
            { ...failed, transferId: 'restored', name: 'restored.csv', canRetry: false }
          ]
        },
        actions: { retryTransfer }
      }
    })
    const retry = container.querySelector<HTMLButtonElement>(
      '[aria-label="Retry attachment failed.csv"]'
    )
    expect(
      container.querySelector('[data-notice-operation="attachment"] h2')?.textContent
    ).toContain(failed.error)
    expect(container.querySelector('[data-notice-operation="action"]')).toBeNull()
    expect(retry).not.toBeNull()
    expect(container.querySelector('[aria-label="Retry attachment restored.csv"]')).toBeNull()
    expect(container.querySelector('[title$="disk full"]')?.getAttribute('title')).toBe(
      'Upload failed\ndisk full'
    )
    act(() => retry?.click())
    expect(retryTransfer).toHaveBeenCalledExactlyOnceWith(failed)
  })

  it('shows per-file progress and cancels only the selected transfer', () => {
    const onCancelAttachmentTransfer = vi.fn()
    const transfer = {
      transferId: 'transfer-1',
      name: 'large.csv',
      mimeType: 'text/csv',
      receivedBytes: 25,
      totalBytes: 100,
      status: 'uploading' as const
    }
    renderPanel({
      composer: {
        view: {
          transfers: [transfer],
          isUploading: true
        },
        actions: {
          cancelTransfer: onCancelAttachmentTransfer
        }
      }
    })

    const progress = container.querySelector('[role="progressbar"]')
    const cancel = container.querySelector(
      'button[aria-label="Cancel attachment large.csv"]'
    ) as HTMLButtonElement | null

    expect(progress?.getAttribute('aria-valuenow')).toBe('25')
    expect(container.textContent).toContain('25% of 100 B')
    expect(cancel).not.toBeNull()
    expect(cancel?.parentElement?.className).toContain('h-9')
    expect(cancel?.parentElement?.className).not.toContain('h-11')
    act(() => cancel?.click())
    expect(onCancelAttachmentTransfer).toHaveBeenCalledWith(transfer)
  })

  it('renders a reversible pasted-text attachment and routes restore and close separately', () => {
    const pastedTextName = 'Pastedtext-div-class-contents-l.txt'
    const attachment = {
      id: 'upload-paste',
      sessionId: '.pending',
      name: pastedTextName,
      originalName: pastedTextName,
      path: `/uploads/${pastedTextName}`,
      mimeType: 'text/plain',
      size: 12_000
    }
    const restorePastedText = vi.fn()
    const removeAttachment = vi.fn()
    renderPanel({
      composer: {
        view: {
          doc: {
            nodes: [
              { type: 'text', text: 'before ' },
              {
                type: 'pasted-text',
                id: 'paste-1',
                text: '<div class="contents">long payload',
                attachmentId: attachment.id
              },
              { type: 'text', text: ' after' }
            ]
          },
          attachments: [attachment]
        },
        actions: { restorePastedText, removeAttachment }
      }
    })

    const card = container.querySelector<HTMLElement>('[data-pasted-text-attachment="true"]')
    if (!card) throw new Error('pasted-text attachment not found')
    const restore = Array.from(card?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes('Show in text field')
    )
    const remove = card?.querySelector<HTMLButtonElement>(
      `button[aria-label="Remove attachment ${pastedTextName}"]`
    )

    expect(card?.getAttribute('data-state')).toBe('success')
    expect(card?.id).toBe('composer-pasted-text-attachment-paste-1')
    expect(card?.className).toContain('h-9')
    expect(card?.className).not.toContain('h-12')
    expect(card?.textContent).toContain('<div class="conte...')
    expect(card?.textContent).not.toContain(pastedTextName)
    expect(restore?.querySelector('span')?.className).toContain('whitespace-nowrap')
    const scrollIntoView = vi.fn()
    const animate = vi.fn()
    Object.defineProperty(card, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    Object.defineProperty(card, 'animate', { configurable: true, value: animate })
    const marker = getComposerEditor().querySelector<HTMLElement>('[data-pasted-text-id="paste-1"]')
    act(() => marker?.click())
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest'
    })
    expect(animate).toHaveBeenCalledOnce()
    act(() => restore?.click())
    expect(restorePastedText).toHaveBeenCalledWith('paste-1')
    act(() => remove?.click())
    expect(removeAttachment).toHaveBeenCalledWith(attachment)
  })

  it('uses a flat border without a card shadow', () => {
    renderPanel()

    const composerForm = getComposerForm()

    expect(composerForm.classList.contains('border')).toBe(true)
    expect(composerForm.classList.contains('border-border-200')).toBe(true)
    expect(composerForm.classList.contains('shadow-card-opaque')).toBe(false)
  })

  it('stages a pasted non-image file', () => {
    renderPanel()
    const pdf = new File(['%PDF'], 'report.pdf', { type: 'application/pdf' })

    const prevented = dispatchPaste([pdf])

    expect(onStageAttachmentFiles).toHaveBeenCalledWith([pdf])
    expect(prevented).toBe(true)
  })

  it('leaves plain-text paste untouched when no files are present', () => {
    renderPanel()

    const prevented = dispatchPaste([])

    expect(onStageAttachmentFiles).not.toHaveBeenCalled()
    expect(prevented).toBe(false)
  })

  it('shows the overlay during a file drag and stages the dropped files', () => {
    renderPanel()
    const file = new File(['data'], 'data.csv', { type: 'text/csv' })

    dispatchDrag('dragenter', ['Files'])
    expect(hasDropOverlay()).toBe(true)

    dispatchDrag('drop', ['Files'], [file])
    expect(onStageAttachmentFiles).toHaveBeenCalledWith([file])
    expect(hasDropOverlay()).toBe(false)
  })

  it.each(['workspace-file-drop-zone', 'conversation-header'])(
    'stages files dropped on %s outside the composer',
    (testId) => {
      renderPanel()
      const target = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement
      const file = new File(['data'], 'paper.pdf', { type: 'application/pdf' })
      dispatchDrag('dragenter', ['Files'], [], target)
      expect(hasDropOverlay()).toBe(true)
      dispatchDrag('drop', ['Files'], [file], target)
      expect(onStageAttachmentFiles).toHaveBeenCalledExactlyOnceWith([file])
      expect(hasDropOverlay()).toBe(false)
    }
  )

  it('ignores plain-text drags with no overlay and no upload', () => {
    renderPanel()

    dispatchDrag('dragenter', ['text/plain'])
    expect(hasDropOverlay()).toBe(false)

    dispatchDrag('drop', ['text/plain'])
    expect(onStageAttachmentFiles).not.toHaveBeenCalled()
  })

  it('never activates the drop overlay when editing is disabled', () => {
    renderPanel({
      view: {
        canEditDraft: false
      }
    })

    dispatchDrag('dragenter', ['Files'])
    expect(hasDropOverlay()).toBe(false)
    dispatchDrag('drop', ['Files'], [new File(['data'], 'data.csv')])
    expect(onStageAttachmentFiles).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Files cannot be attached right now.')
  })

  it('does not stage workspace files while an attachment upload is in progress', () => {
    renderPanel({ composer: { view: { isUploading: true } } })
    const target = container.querySelector(
      '[data-testid="workspace-file-drop-zone"]'
    ) as HTMLElement
    dispatchDrag('dragenter', ['Files'], [], target)
    expect(hasDropOverlay()).toBe(false)
    dispatchDrag('drop', ['Files'], [new File(['data'], 'data.csv')], target)
    expect(onStageAttachmentFiles).not.toHaveBeenCalled()
  })

  it('does not stage workspace files into a composer covered by permission approval', () => {
    renderPanel({ permissions: { requests: [{} as never] } })
    const target = container.querySelector(
      '[data-testid="workspace-file-drop-zone"]'
    ) as HTMLElement
    dispatchDrag('drop', ['Files'], [new File(['data'], 'data.csv')], target)
    expect(onStageAttachmentFiles).not.toHaveBeenCalled()
  })

  it('submits on Enter through the editor with the picked skill ids', () => {
    const onSendMessage = vi.fn()
    renderPanel({
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ send: onSendMessage })
          }
        }
      }
    })

    const editor = getComposerEditor()
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      editor.dispatchEvent(event)
    })

    // A plain-text draft carries no chips, so the send handler receives an empty id list.
    expect(onSendMessage).toHaveBeenCalledWith([])
  })

  it('handles exact /setup-wsl as a product command instead of sending ordinary text', async () => {
    const start = vi.fn().mockResolvedValue(true)
    const submit = vi.fn()
    window.api.settings = {
      getWsl2BashPreviewStatus: vi.fn().mockResolvedValue({
        available: true,
        reason: 'available'
      })
    } as unknown as typeof window.api.settings
    renderPanel({
      composer: { view: { doc: { nodes: [{ type: 'text', text: '/setup-wsl' }] } } },
      conversation: {
        availability: { submit: true },
        actions: { submit: { draft: submit } }
      },
      workflows: { wslSetup: { start } }
    })

    await act(async () => {
      getComposerEditor().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })

    expect(start).toHaveBeenCalledOnce()
    expect(submit).not.toHaveBeenCalled()
  })

  it('shows the setup draft boundary and an explicit Settings activation action', () => {
    renderPanel({
      composer: { view: { isWslSetupDraft: true } }
    })

    expect(
      container.querySelector('[data-testid="wsl-setup-conversation-actions"]')?.textContent
    ).toContain('Review the diagnostics')
    expect(container.textContent).toContain('Check and activate in Settings')
  })

  it('lets the user discard an unsent WSL2 setup draft from its inline card', () => {
    const discardWslSetupDraft = vi.fn(() => true)
    renderPanel({
      composer: {
        view: { isWslSetupDraft: true },
        actions: { discardWslSetupDraft }
      }
    })

    const discard = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="wsl-setup-conversation-actions"] button'
      )
    ).find((button) => button.textContent === 'Discard setup draft')
    expect(discard).toBeDefined()

    act(() => discard?.click())
    expect(discardWslSetupDraft).toHaveBeenCalledOnce()
  })

  it('keeps the Settings activation action visible for a Main-confirmed setup session', () => {
    renderPanel({
      view: {
        activeSession: {
          id: 'wsl-setup-session',
          projectId: 'project-a',
          title: 'WSL setup',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1,
          wslSetup: true
        }
      },
      composer: { view: { isWslSetupDraft: false } }
    })

    expect(container.querySelector('[data-testid="wsl-setup-conversation-actions"]')).not.toBeNull()
    expect(container.textContent).toContain('This is a guided WSL2 setup conversation.')
    expect(container.textContent).not.toContain('This draft will open')
    expect(container.textContent).toContain('Check and activate in Settings')
    expect(container.textContent).not.toContain('Discard setup draft')
  })

  it('offers Plan first for a text draft in a new conversation while Branch stays disabled', () => {
    const onPlanFirst = vi.fn()
    renderPanel({
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ planFirst: onPlanFirst })
          }
        }
      },
      composer: {
        view: {
          doc: {
            nodes: [
              { type: 'skill', id: 'skill-analysis', name: 'analysis' },
              { type: 'text', text: ' analyze this dataset' }
            ]
          }
        }
      }
    })

    const trigger = container.querySelector(
      '[data-testid="branch-send-menu-trigger"]'
    ) as HTMLButtonElement
    const planItem = container.querySelector('[data-testid="menu-plan-first"]') as HTMLButtonElement
    const branchItem = container.querySelector(
      '[data-testid="menu-branch-in-new-session"]'
    ) as HTMLButtonElement

    expect(trigger).not.toBeNull()
    expect(planItem.textContent).toContain('Plan first')
    expect(planItem.disabled).toBe(false)
    expect(branchItem.disabled).toBe(true)

    act(() => planItem.click())
    expect(onPlanFirst).toHaveBeenCalledWith(['skill-analysis'])
  })

  it('enables both Plan first and Branch in new session for an existing Session text draft', () => {
    const session: ChatSession = {
      id: 'session-existing',
      projectId: 'project-a',
      title: 'Existing session',
      cwd: '/workspace',
      status: 'idle',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({
      view: {
        activeSession: session
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ planFirst: vi.fn(), branch: vi.fn() })
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'analyze this dataset' }] }
        }
      }
    })

    expect(
      (container.querySelector('[data-testid="menu-plan-first"]') as HTMLButtonElement).disabled
    ).toBe(false)
    expect(
      (container.querySelector('[data-testid="menu-branch-in-new-session"]') as HTMLButtonElement)
        .disabled
    ).toBe(false)
  })

  it('keeps send, Plan first, and Branch available for a pending replay', () => {
    const session: ChatSession = {
      id: 'session-replay',
      projectId: 'project-a',
      title: 'Replay pending',
      cwd: '/workspace',
      status: 'idle',
      pendingHistoryReplay: { kind: 'all' },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({
      view: {
        activeSession: session
      },
      conversation: {
        availability: {
          submit: true,
          branch: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ planFirst: vi.fn(), branch: vi.fn() })
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'continue from this branch' }] }
        }
      }
    })

    expect(
      (container.querySelector('[data-testid="menu-plan-first"]') as HTMLButtonElement).disabled
    ).toBe(false)
    expect(
      (container.querySelector('[data-testid="menu-branch-in-new-session"]') as HTMLButtonElement)
        .disabled
    ).toBe(false)
  })

  it('keeps an unavailable model in the picker without a duplicate configuration notice', () => {
    renderPanel({ agentControls: { modelUnavailable: true } })

    expect(container.querySelector('[data-testid="mock-model-picker"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Model configuration needs attention')
    expect(container.querySelector('[data-notice-action="open-provider-settings"]')).toBeNull()
  })

  it('threads replay-independent agent controls separately from provider controls', () => {
    renderPanel({
      agentControls: {
        canChange: false,
        canChangeAutoReview: true,
        canChangeMemory: true,
        canChangeSpecialist: true,
        canChangeDelegation: true,
        delegationHasLiveAttempts: true
      }
    })

    const controls = container.querySelector('[data-testid="mock-agent-controls"]')
    expect(controls?.getAttribute('data-read-only')).toBe('true')
    expect(controls?.getAttribute('data-memory-read-only')).toBe('false')
    expect(controls?.getAttribute('data-auto-review-read-only')).toBe('false')
    expect(controls?.getAttribute('data-delegation-read-only')).toBe('false')
    expect(controls?.getAttribute('data-delegation-live')).toBe('true')
    expect(controls?.getAttribute('data-specialist-read-only')).toBe('false')
  })

  it('keeps Compute Host controls read-only before a failed Session binds', () => {
    renderPanel({
      view: {
        activeSession: {
          id: 'pending-session-1',
          projectId: 'project-a',
          title: 'Failed connection',
          cwd: '/workspace',
          status: 'error',
          isPending: true,
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      },
      agentControls: { canChange: true }
    })

    expect(
      container.querySelector('[data-testid="mock-agent-controls"]')?.getAttribute('data-read-only')
    ).toBe('true')
    expect(container.querySelector('[data-testid="mock-model-picker"]')).not.toBeNull()
  })

  it.each([undefined, { kind: 'all' }, { kind: 'before-message', messageId: 'user-1' }] as const)(
    'opens an empty side chat directly with pending replay %j',
    (pendingHistoryReplay) => {
      const createDraft = vi.fn(() => 'empty-side-chat')
      const start = vi.fn()
      renderPanel({
        view: {
          activeSession: {
            id: 'existing',
            projectId: 'project-a',
            title: 'Existing',
            cwd: '/workspace',
            status: 'idle',
            pendingHistoryReplay,
            messages: planOriginMessages(),
            createdAt: 1,
            updatedAt: 2
          }
        },
        sideChat: { createDraft },
        conversation: { availability: { submit: false }, actions: { sideChat: { start } } },
        composer: { view: { doc: { nodes: [] } } }
      })
      const button = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement
      expect(button.disabled).toBe(false)
      const menu = container.querySelector(
        '[data-testid="branch-send-menu-trigger"]'
      ) as HTMLButtonElement
      const send = container.querySelector('[aria-label="Send message"]') as HTMLButtonElement
      expect(menu.disabled).toBe(false)
      expect(
        menu.closest('[aria-label="Send message options"]')?.classList.contains('opacity-50')
      ).toBe(false)
      expect(send.disabled).toBe(true)
      expect(send.classList.contains('disabled:opacity-50')).toBe(true)
      act(() => button.click())
      expect(createDraft).toHaveBeenCalledOnce()
      expect(start).not.toHaveBeenCalled()
    }
  )

  it.each([
    undefined,
    {
      id: 'empty',
      projectId: 'project-a',
      title: 'New session',
      cwd: '/workspace',
      status: 'idle' as const,
      messages: [],
      createdAt: 1,
      updatedAt: 2
    }
  ])(
    'disables side chat and its empty menu before the main conversation begins: %j',
    (activeSession) => {
      const createDraft = vi.fn()
      renderPanel({
        view: { activeSession },
        sideChat: { createDraft },
        conversation: { availability: { submit: false } },
        composer: { view: { doc: { nodes: [] } } }
      })
      const menu = container.querySelector(
        '[data-testid="branch-send-menu-trigger"]'
      ) as HTMLButtonElement
      const side = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement
      expect(menu.disabled).toBe(true)
      expect(side.getAttribute('aria-disabled')).toBe('true')
      expect(
        menu.closest('[aria-label="Send message options"]')?.classList.contains('opacity-50')
      ).toBe(true)
      act(() => side.click())
      expect(createDraft).not.toHaveBeenCalled()
    }
  )

  it('offers Side chat between Plan first and Branch for a text-only existing Session draft', () => {
    const onStartSideChat = vi.fn()
    const session: ChatSession = {
      id: 'session-existing',
      projectId: 'project-a',
      title: 'Existing session',
      cwd: '/workspace',
      status: 'idle',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    renderPanel({
      view: {
        activeSession: session
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          sideChat: {
            start: onStartSideChat
          },
          submit: {
            draft: routeDraftSubmit({ planFirst: vi.fn(), branch: vi.fn() })
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'Ask on the side' }] }
        }
      }
    })

    const items = [...container.querySelectorAll('[role="menuitem"], [data-testid^="menu-"]')]
      .filter((element) =>
        ['menu-plan-first', 'menu-side-chat', 'menu-branch-in-new-session'].includes(
          element.getAttribute('data-testid') ?? ''
        )
      )
      .map((element) => element.getAttribute('data-testid'))
    const side = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement

    expect(items).toEqual(['menu-plan-first', 'menu-side-chat', 'menu-branch-in-new-session'])
    expect(container.querySelectorAll('[data-testid="menu-side-chat"]')).toHaveLength(1)
    expect(container.querySelector('[data-testid="menu-send-side-chat"]')).toBeNull()
    expect(side.textContent).toBe('New side chat')
    expect(container.textContent).toContain('Send draft to Side chat')
    expect(side.getAttribute('aria-disabled')).toBe('false')
    act(() => side.click())
    expect(onStartSideChat).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'sends annotation-only Side chat drafts and preserves rejected annotations (admitted=%s)',
    async (admitted) => {
      const annotation: Annotation = {
        id: 'side-quote',
        kind: 'text',
        target: 'agent',
        quote: 'Quoted evidence',
        note: 'Discuss this',
        source: { kind: 'agent-message', sessionId: 'session-existing', messageId: 'message-1' }
      }
      const send = vi.fn<(text: string) => Promise<boolean>>().mockResolvedValue(admitted)
      const setAnnotations = vi.fn()
      renderSidePanel({
        sideChat: {
          view: {
            generation: 1,
            parentSessionId: 'session-existing',
            projectId: 'project-a',
            sideSessionId: 'side-existing',
            draft: '',
            annotations: [annotation],
            running: false,
            entries: []
          },
          send,
          setAnnotations
        }
      })
      expect(container.textContent).toContain('Discuss this')
      const button = container.querySelector<HTMLButtonElement>(
        '[aria-label="Send Side chat follow up"]'
      )!
      expect(button.disabled).toBe(false)
      await act(async () => button.click())
      expect(parseSideChatAnnotationText(send.mock.calls[0][0])).toMatchObject({
        text: '',
        items: [{ content: 'Quoted evidence', instruction: 'Discuss this' }]
      })
      expect(setAnnotations).toHaveBeenNthCalledWith(1, [])
      if (!admitted) expect(setAnnotations.mock.calls[1][0]([])).toEqual([annotation])
      else expect(setAnnotations).toHaveBeenCalledOnce()
    }
  )

  it('offers Side chat for an annotation-only existing Session draft', () => {
    const onStartSideChat = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-existing',
          projectId: 'project-a',
          title: 'Existing session',
          cwd: '/workspace',
          status: 'idle',
          messages: planOriginMessages(),
          createdAt: 1,
          updatedAt: 2
        }
      },
      conversation: {
        availability: { submit: true },
        actions: { sideChat: { start: onStartSideChat } }
      },
      composer: {
        view: {
          doc: { nodes: [] },
          annotations: [
            {
              id: 'annotation-side-chat',
              kind: 'text',
              target: 'agent',
              quote: 'Quoted Agent evidence',
              source: {
                kind: 'agent-message',
                sessionId: 'session-existing',
                messageId: 'message-1'
              }
            }
          ]
        }
      }
    })

    const side = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement
    expect(side.getAttribute('aria-disabled')).toBe('false')
    act(() => side.click())
    expect(onStartSideChat).toHaveBeenCalledOnce()
  })

  it('keeps Side chat available while running without reopening its tooltip', () => {
    const onStartSideChat = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-running',
          projectId: 'project-a',
          title: 'Running session',
          cwd: '/workspace',
          status: 'running',
          messages: planOriginMessages(),
          createdAt: 1,
          updatedAt: 2
        },
        canEditDraft: true
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          sideChat: {
            start: onStartSideChat
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'Ask while main runs' }] }
        }
      }
    })

    const trigger = container.querySelector(
      '[data-testid="running-side-chat-menu-trigger"]'
    ) as HTMLButtonElement
    const item = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement
    expect(trigger.disabled).toBe(false)
    expect(item.getAttribute('aria-disabled')).toBe('false')
    const focusReturn = new FocusEvent('focusin', { bubbles: true, cancelable: true })
    act(() => trigger.dispatchEvent(focusReturn))
    expect(focusReturn.defaultPrevented).toBe(true)
    act(() => item.click())
    expect(onStartSideChat).toHaveBeenCalledOnce()
  })

  it.each(['waiting-for-user', 'waiting-permission'] as const)(
    'does not expose a new Side chat entry while the main Session is %s',
    (status) => {
      const onStartSideChat = vi.fn()
      renderPanel({
        view: {
          activeSession: {
            id: 'session-waiting',
            projectId: 'project-a',
            title: 'Waiting session',
            cwd: '/workspace',
            status,
            messages: planOriginMessages(),
            createdAt: 1,
            updatedAt: 2
          },
          canEditDraft: true
        },
        conversation: {
          availability: {
            submit: false
          },
          actions: {
            sideChat: {
              start: onStartSideChat
            }
          }
        },
        composer: {
          view: {
            doc: { nodes: [{ type: 'text', text: 'Ask on the side' }] }
          }
        }
      })

      expect(container.querySelector('[data-testid="blocked-composer-side-chat"]')).toBeNull()
      expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
      expect(getComposerForm().classList.contains('invisible')).toBe(false)
      expect(getComposerForm().hasAttribute('inert')).toBe(true)
      expect(onStartSideChat).not.toHaveBeenCalled()
    }
  )

  it('does not expose a new Side chat entry while the main Session is waiting-plan-approval', () => {
    const onStartSideChat = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-plan-waiting',
          projectId: 'project-a',
          title: 'Waiting Plan',
          cwd: '/workspace',
          status: 'waiting-plan-approval',
          messages: planOriginMessages(),
          createdAt: 1,
          updatedAt: 2
        },
        canEditDraft: true
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          sideChat: {
            start: onStartSideChat
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'Ask on the side' }] }
        }
      }
    })

    expect(container.querySelector('[data-testid="blocked-composer-side-chat"]')).toBeNull()
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    expect(getComposerForm().classList.contains('invisible')).toBe(false)
    expect(getComposerForm().hasAttribute('inert')).toBe(true)
    expect(onStartSideChat).not.toHaveBeenCalled()
  })

  it('does not render an attachment entry in the Side chat composer', () => {
    renderSidePanel()

    expect(container.querySelector('[data-testid="side-chat-plus-button"]')).toBeNull()
    expect(container.textContent).not.toContain('Attachments are unavailable in Side chat')
  })

  it.each(['unavailable', 'attachment'])(
    'opens an empty Side chat and preserves the main draft for %s',
    (block) => {
      const reason = block === 'unavailable' ? 'Strict tool isolation is unavailable.' : undefined
      const createDraft = vi.fn(() => 'empty-side')
      const start = vi.fn()
      const changeDoc = vi.fn()
      const removeAttachment = vi.fn()
      renderPanel({
        sideChat: { createDraft },
        view: {
          activeSession: {
            id: 'session-existing',
            projectId: 'project-a',
            title: 'Existing session',
            cwd: '/workspace',
            status: 'idle',
            messages: planOriginMessages(),
            createdAt: 1,
            updatedAt: 2
          },
          sideChatDisabledReason: reason
        },
        conversation: {
          availability: {
            submit: true
          },
          actions: {
            sideChat: {
              start
            }
          }
        },
        composer: {
          view: {
            doc: { nodes: [{ type: 'text', text: 'Ask on the side' }] },
            attachments:
              block === 'attachment'
                ? [
                    {
                      id: 'upload-side',
                      sessionId: 'session-existing',
                      name: 'evidence.txt',
                      originalName: 'evidence.txt',
                      path: '/uploads/evidence.txt',
                      mimeType: 'text/plain',
                      size: 10
                    }
                  ]
                : []
          },
          actions: { changeDoc, removeAttachment }
        }
      })

      const item = container.querySelector('[data-testid="menu-side-chat"]') as HTMLButtonElement
      expect(item.getAttribute('aria-disabled')).toBe('false')
      expect(item.textContent).toBe('New side chat')
      expect(container.textContent).toContain('Opens an empty Side chat; keeps your draft.')
      act(() => item.click())
      expect(createDraft).toHaveBeenCalledOnce()
      expect(start).not.toHaveBeenCalled()
      expect(changeDoc).not.toHaveBeenCalled()
      expect(removeAttachment).not.toHaveBeenCalled()
    }
  )

  it('offers an explicit retry when Side chat hydration fails', () => {
    const retryHydration = vi.fn()
    const onStartSideChat = vi.fn()
    const reason = 'Could not restore Side chats: IPC still unavailable'
    renderPanel({
      view: {
        activeSession: {
          id: 'session-existing',
          projectId: 'project-a',
          title: 'Existing session',
          cwd: '/workspace',
          status: 'idle',
          messages: planOriginMessages(),
          createdAt: 1,
          updatedAt: 2
        },
        sideChatDisabledReason: reason
      },
      conversation: {
        actions: {
          sideChat: {
            start: onStartSideChat
          }
        }
      },
      sideChat: {
        retryHydration
      }
    })

    const item = container.querySelector(
      '[data-testid="menu-retry-side-chat"]'
    ) as HTMLButtonElement
    expect(item.disabled).toBe(false)
    expect(item.textContent).toContain('Retry Side chat restore')
    expect(container.textContent).toContain('Opens an empty Side chat; keeps your draft.')

    act(() => item.click())

    expect(retryHydration).toHaveBeenCalledOnce()
    expect(onStartSideChat).not.toHaveBeenCalled()
  })

  it('keeps Side chat disabled until the Session has a normal main conversation', () => {
    renderPanel({
      view: {
        activeSession: {
          id: 'session-empty',
          projectId: 'project-a',
          title: 'Empty session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 2
        }
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          sideChat: {
            start: vi.fn()
          }
        }
      },
      composer: {
        view: {
          doc: { nodes: [{ type: 'text', text: 'Ask on the side' }] }
        }
      }
    })

    expect(
      container.querySelector('[data-testid="menu-side-chat"]')?.getAttribute('aria-disabled')
    ).toBe('true')
  })

  it('keeps the ordinary composer available while Side chat runs in its own panel', () => {
    const onCloseSideChat = vi.fn()
    renderPanel({
      sessionTools: {
        notebookReference: {
          sessionId: 'session-existing',
          projectId: 'project-a',
          workspaceCwd: '/workspace',
          notebookSessionRoot: '/notebook',
          dataRoot: '/data',
          runtimeRoot: '/runtime',
          runJsonPath: '/notebook/run.json'
        }
      },
      sideChat: {
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: '',
          running: false,
          entries: [{ id: 'user-1', kind: 'message', role: 'user', text: 'Side prompt' }]
        },
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: onCloseSideChat
      }
    })

    expect(container.querySelector('[data-testid="side-chat-panel"]')).toBeNull()
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    expect(getComposerForm().getAttribute('aria-hidden')).not.toBe('true')
    expect(getComposerEditor()).not.toBeNull()
  })

  it('keeps the Side chat input fixed and pins streamed output to the bottom', () => {
    const sideChatProps = {
      sideChat: {
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    }
    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: 'Keep this draft',
          running: true,
          entries: [{ id: 'user-1', kind: 'message', role: 'user', text: 'Side prompt' }]
        }
      }
    })

    const messageScroll = container.querySelector(
      '[data-testid="side-chat-message-scroll"]'
    ) as HTMLDivElement
    const messageScrollViewport = messageScroll.querySelector(
      '[data-slot="scroll-area-viewport"]'
    ) as HTMLDivElement
    const header = container.querySelector('[data-testid="side-chat-header"]') as HTMLDivElement
    const viewport = container.querySelector(
      '[data-testid="side-chat-message-viewport"]'
    ) as HTMLDivElement
    const composer = container.querySelector('[data-testid="side-chat-composer"]') as HTMLDivElement
    const topFade = container.querySelector('[data-testid="side-chat-message-fade-top"]')
    const bottomFade = container.querySelector('[data-testid="side-chat-message-fade-bottom"]')

    expect(viewport.previousElementSibling).toBe(header)
    expect(viewport.nextElementSibling).toBe(composer)
    expect(messageScroll.parentElement).toBe(viewport)
    expect(header.classList.contains('shrink-0')).toBe(true)
    expect(composer.classList.contains('shrink-0')).toBe(true)
    expect(viewport.classList.contains('overflow-hidden')).toBe(true)
    expect(messageScroll.getAttribute('data-slot')).toBe('scroll-area')
    expect(messageScrollViewport).not.toBeNull()
    expect(topFade?.classList.contains('bg-gradient-to-b')).toBe(true)
    expect(bottomFade?.classList.contains('bg-gradient-to-t')).toBe(true)
    Object.defineProperty(messageScrollViewport, 'scrollHeight', {
      configurable: true,
      value: 640
    })
    messageScrollViewport.scrollTop = 0

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: 'Keep this draft',
          running: true,
          entries: [
            { id: 'user-1', kind: 'message', role: 'user', text: 'Side prompt' },
            { id: 'assistant-1', kind: 'message', role: 'assistant', text: 'Streaming output' }
          ]
        }
      }
    })
    notifyResize()

    const followUp = container.querySelector(
      'textarea[placeholder="Follow up…"]'
    ) as HTMLTextAreaElement
    expect(messageScrollViewport.scrollTop).toBe(640)
    expect(followUp.value).toBe('Keep this draft')
    expect(followUp.disabled).toBe(false)
    expect(container.querySelector('[aria-label="Send Side chat follow up"]')).toBeNull()
    expect(container.querySelector('[aria-label="Cancel Side chat response"]')).not.toBeNull()
  })

  it('keeps earlier Side chat content visible when the user scrolls up during output', () => {
    const sideChat = {
      send: vi.fn(async () => true),
      setDraft: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      view: {
        generation: 1,
        parentSessionId: 'session-existing',
        projectId: 'project-a',
        sideSessionId: 'side-scroll',
        draft: '',
        running: true,
        entries: [
          {
            id: 'user-1',
            kind: 'message' as const,
            role: 'user' as const,
            text: 'Explain this result'
          }
        ]
      }
    }
    renderSidePanel({ sideChat })
    const viewport = container.querySelector(
      '[data-testid="side-chat-message-scroll"] [data-slot="scroll-area-viewport"]'
    ) as HTMLDivElement
    Object.defineProperties(viewport, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 300 }
    })
    viewport.scrollTop = 900
    act(() => viewport.dispatchEvent(new Event('scroll', { bubbles: true })))
    viewport.scrollTop = 200
    act(() => viewport.dispatchEvent(new Event('scroll', { bubbles: true })))
    renderSidePanel({
      sideChat: {
        ...sideChat,
        view: {
          ...sideChat.view,
          entries: [
            ...sideChat.view.entries,
            {
              id: 'assistant-1',
              kind: 'message',
              role: 'assistant',
              text: 'More output while reading earlier content'
            }
          ]
        }
      }
    })
    expect(viewport.scrollTop).toBe(200)
  })

  it('translates Side chat tool completion while preserving the technical tool name', async () => {
    const { i18next } = await import('../../i18n')
    await act(async () => {
      await i18next.changeLanguage('zh-Hans')
    })
    try {
      renderSidePanel({
        sideChat: {
          send: vi.fn(async () => true),
          setDraft: vi.fn(),
          cancel: vi.fn(),
          close: vi.fn(),
          view: {
            generation: 1,
            parentSessionId: 'session-existing',
            projectId: 'project-a',
            sideSessionId: 'side-translated',
            draft: '',
            running: false,
            entries: [{ id: 'tool-1', kind: 'tool', title: 'send_message', status: 'completed' }]
          }
        }
      })
      const panel = container.querySelector('[data-testid="side-chat-panel"]')!
      expect(panel.textContent).toContain('send_message')
      expect(panel.textContent).not.toContain('completed')
    } finally {
      await act(async () => {
        await i18next.changeLanguage('en')
      })
    }
  })

  it('presents complete user annotation text consistently and leaves invalid or assistant text raw', () => {
    const annotationText =
      'Compare these observations.\n\n[Annotations]\n' +
      '{"items":[{"type":"quote","content":"Quoted evidence","instruction":"Explain this caveat."},{"type":"image-point","source":{"kind":"artifact-version","artifactId":"artifact-1","versionId":"version-1","name":"figure.png"},"x":500,"y":200,"instruction":"Inspect the peak."}]}'
    const malformedText = '[Annotations]\n{"items":[{"type":"quote","content":"Broken"}] trailing'
    const sideChatProps = {
      sideChat: {
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    }
    const sideChatView = (
      entries: NonNullable<NonNullable<PanelProps['sideChat']>['view']>['entries']
    ): NonNullable<NonNullable<PanelProps['sideChat']>['view']> => ({
      generation: 1,
      parentSessionId: 'session-existing',
      projectId: 'project-a',
      sideSessionId: 'side-1',
      draft: '',
      running: false,
      entries
    })

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: sideChatView([
          { id: 'optimistic-user', kind: 'message', role: 'user', text: annotationText }
        ])
      }
    })

    expect(container.textContent).toContain('Compare these observations.')
    expect(container.textContent).toContain('Quoted evidence')
    expect(container.textContent).toContain('Explain this caveat.')
    expect(container.textContent).toContain('figure.png')
    expect(container.textContent).toContain('artifact-1')
    expect(container.textContent).toContain('version-1')
    expect(container.textContent).toContain('Point 1 at 500, 200')
    expect(container.textContent).not.toContain('"items"')
    expect(container.querySelectorAll('[data-side-chat-annotation-card]')).toHaveLength(2)

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: sideChatView([
          { id: 'hydrated-user', kind: 'message', role: 'user', text: annotationText },
          { id: 'invalid-user', kind: 'message', role: 'user', text: malformedText },
          { id: 'assistant-raw', kind: 'message', role: 'assistant', text: annotationText }
        ])
      }
    })

    expect(container.querySelectorAll('[data-side-chat-annotation-card]')).toHaveLength(2)
    expect(container.textContent).toContain(malformedText)
    expect(
      container
        .querySelector('[data-side-chat-raw-message]')
        ?.classList.contains('whitespace-pre-wrap')
    ).toBe(true)
    expect(container.textContent?.match(/"items"/g)).toHaveLength(2)
  })

  it('keeps a restored Side chat error without source metadata in Details', () => {
    const error = 'Upstream returned a private diagnostic'
    renderSidePanel({
      sideChat: {
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          entries: [],
          draft: '',
          running: false,
          error
        }
      }
    })
    const notice = container.querySelector('[data-testid="composer-notice-slot"]')
    expect(notice?.querySelector('h2')?.textContent).toBe('Request failed')
    expect(notice?.querySelector('details pre')?.textContent).toContain(error)
  })

  it.each([
    ['Invalid credentials', 'configuration/auth-failed', 'Model provider error', 401, undefined],
    [
      "Unsupported parameter: 'temperature'",
      'configuration/request-invalid',
      'Request parameters need attention',
      400,
      undefined
    ],
    [
      'Maximum call stack size exceeded',
      'service/provider-error',
      'Model request failed',
      400,
      'responses'
    ]
  ] as const)(
    'shows the provider detail %s above the composer',
    (message, reason, title, status, protocol) => {
      renderSidePanel({
        sideChat: {
          view: {
            generation: 1,
            parentSessionId: 'session-existing',
            projectId: 'project-a',
            sideSessionId: 'side-1',
            entries: [],
            draft: 'my follow-up',
            running: false,
            error: message,
            errorDetails: {
              message,
              failure: {
                category: protocol ? 'service' : 'configuration',
                reason,
                ...(protocol ? {} : { responseMessage: message }),
                diagnostics: {
                  ...(protocol ? { protocol, providerExcerpt: message } : {}),
                  status,
                  provider: 'Test provider',
                  model: 'test-model'
                }
              }
            }
          }
        }
      })
      const notice = container.querySelector('[data-testid="composer-notice-slot"]')
      expect(notice?.textContent).toContain(title)
      expect(notice?.textContent).toContain(message)
      expect(notice?.textContent).toContain(`status: ${status}`)
      expect(notice?.textContent).toContain('provider: Test provider')
      expect(notice?.textContent).toContain('model: test-model')
      expect(notice?.parentElement?.nextElementSibling?.getAttribute('data-testid')).toBe(
        'side-chat-composer'
      )
      expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('my follow-up')
    }
  )

  it('paces only the live Side chat turn and keeps its tool behind visible text', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'requestAnimationFrame',
      (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 16) as unknown as number
    )
    vi.stubGlobal('cancelAnimationFrame', (frameId: number) => clearTimeout(frameId))
    const sideChatProps = {
      sideChat: {
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    }
    const entries = [
      { id: 'user-history', kind: 'message' as const, role: 'user' as const, text: 'Old prompt' },
      {
        id: 'assistant-history',
        kind: 'message' as const,
        role: 'assistant' as const,
        text: 'Historical answer'
      },
      { id: 'user-live', kind: 'message' as const, role: 'user' as const, text: 'New prompt' },
      {
        id: 'assistant-live',
        kind: 'message' as const,
        role: 'assistant' as const,
        text: 'Flow'
      }
    ]

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: '',
          running: true,
          entries: entries.slice(0, -1)
        }
      }
    })
    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: '',
          running: true,
          persistenceError: 'Disk full',
          entries
        }
      }
    })

    expect(container.textContent).toContain('Historical answer')
    expect(container.textContent).not.toContain('Flow')
    const notice = container.querySelector('[data-testid="composer-notice-slot"]')
    expect(notice?.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not save Side chat: Disk full'
    )
    expect(notice?.parentElement?.nextElementSibling?.getAttribute('data-testid')).toBe(
      'side-chat-composer'
    )
    expect(container.querySelectorAll('.agent-markdown-streaming')).toHaveLength(1)

    await act(async () => vi.advanceTimersByTimeAsync(496))
    expect(container.textContent).not.toContain('Flow')
    await act(async () => vi.advanceTimersByTimeAsync(16))
    expect(container.textContent).toContain('F')

    const nextAssistant = {
      id: 'assistant-after-tool',
      kind: 'message' as const,
      role: 'assistant' as const,
      text: 'Next'
    }

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: '',
          running: true,
          entries: [
            ...entries,
            {
              id: 'tool-live',
              kind: 'tool',
              title: 'Tool after current answer',
              status: 'in_progress'
            },
            nextAssistant
          ]
        }
      }
    })
    expect(container.textContent).not.toContain('Tool after current answer')
    expect(container.textContent).not.toContain(nextAssistant.text)

    await act(async () => vi.advanceTimersByTimeAsync(96))
    expect(container.textContent).toContain('Flow')
    expect(container.textContent).toContain('Tool after current answer')
    expect(container.textContent).not.toContain(nextAssistant.text)
    await act(async () => vi.advanceTimersByTimeAsync(512))
    expect(container.textContent).toContain('N')
    expect(container.textContent).not.toContain(nextAssistant.text)
  })

  it('does not replay a buffered Side chat answer after the panel reopens', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'requestAnimationFrame',
      (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 16) as unknown as number
    )
    vi.stubGlobal('cancelAnimationFrame', (frameId: number) => clearTimeout(frameId))
    const sideChatProps = {
      sideChat: {
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    }
    const userEntry = {
      id: 'user-reopen',
      kind: 'message' as const,
      role: 'user' as const,
      text: 'Keep going'
    }
    const assistantEntry = {
      id: 'assistant-reopen',
      kind: 'message' as const,
      role: 'assistant' as const,
      text: 'Resume without replay'
    }
    const sideChat = {
      generation: 2,
      parentSessionId: 'session-existing',
      projectId: 'project-a',
      sideSessionId: 'side-2',
      draft: '',
      running: true,
      entries: [userEntry, assistantEntry]
    }

    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: { ...sideChat, entries: [userEntry] }
      }
    })
    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: sideChat
      }
    })
    await act(async () => vi.advanceTimersByTimeAsync(512))
    expect(container.textContent).toContain('R')
    expect(container.textContent).not.toContain(assistantEntry.text)

    renderSidePanel()
    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: sideChat
      }
    })

    expect(container.textContent).toContain(assistantEntry.text)

    const continuedAnswer = `${assistantEntry.text}, then continue`
    renderSidePanel({
      ...sideChatProps,
      sideChat: {
        ...sideChatProps.sideChat,
        view: {
          ...sideChat,
          entries: [userEntry, { ...assistantEntry, text: continuedAnswer }]
        }
      }
    })
    expect(container.textContent).not.toContain(continuedAnswer)
    await act(async () => vi.advanceTimersByTimeAsync(512))
    expect(container.textContent).toContain(`${assistantEntry.text},`)
  })

  it('keeps main approval and ask-user surfaces available while Side chat is open', () => {
    const activeSession: ChatSession = {
      id: 'session-existing',
      projectId: 'project-a',
      title: 'Existing session',
      cwd: '/workspace',
      status: 'waiting-permission',
      interrupted: true,
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2
    }
    const pendingPermissions = [{} as never]
    const pendingElicitations = [{ sessionId: activeSession.id } as never]

    renderPanel({
      view: {
        activeSession: activeSession
      },
      permissions: {
        requests: pendingPermissions
      },
      elicitation: {
        requests: pendingElicitations
      },
      sideChat: {
        view: {
          generation: 1,
          parentSessionId: 'session-existing',
          projectId: 'project-a',
          sideSessionId: 'side-1',
          draft: '',
          running: false,
          entries: []
        },
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    })

    expect(container.querySelector('[data-testid="permission-approval-controls"]')).not.toBeNull()

    expect(
      container.querySelector('[data-testid="scroller-pending-elicitations"]')?.textContent
    ).toBe('1')
    expectComposerCoveredByBlockingOverlay()

    renderPanel({
      view: {
        activeSession: activeSession
      },
      permissions: {
        requests: pendingPermissions
      },
      elicitation: {
        requests: pendingElicitations
      }
    })

    expect(container.querySelector('[data-testid="permission-approval-controls"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="elicitation-composer"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="scroller-pending-elicitations"]')?.textContent
    ).toBe('1')
  })

  it('keeps a waiting Plan available while Side chat is open', () => {
    const activeSession: ChatSession = {
      id: 'session-plan-under-side-chat',
      projectId: 'project-a',
      title: 'Plan under Side chat',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      messages: planOriginMessages(),
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      },
      createdAt: 1,
      updatedAt: 2
    }

    renderPanel({
      view: {
        activeSession: activeSession
      },
      sideChat: {
        view: {
          generation: 1,
          parentSessionId: activeSession.id,
          projectId: activeSession.projectId,
          sideSessionId: 'side-plan',
          draft: '',
          running: false,
          entries: []
        },
        send: vi.fn(async () => true),
        setDraft: vi.fn(),
        cancel: vi.fn(),
        close: vi.fn()
      }
    })

    expect(container.querySelector('[data-testid="plan-composer"]')).not.toBeNull()

    renderPanel({
      view: {
        activeSession: activeSession
      }
    })

    expect(container.querySelector('[data-testid="plan-composer"]')).not.toBeNull()
  })

  it('disables Plan first for an attachment-only draft', () => {
    renderPanel({
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ planFirst: vi.fn() })
          }
        }
      },
      composer: {
        view: {
          attachments: [
            {
              id: 'upload-1',
              sessionId: '.pending',
              name: 'data.csv',
              originalName: 'data.csv',
              path: '/uploads/data.csv',
              size: 12,
              mimeType: 'text/csv'
            }
          ]
        }
      }
    })

    expect(
      (container.querySelector('[data-testid="menu-plan-first"]') as HTMLButtonElement).disabled
    ).toBe(true)
  })

  it('adds a branch option beside Send only when a branch handler is available', () => {
    const onBranchInNewSession = vi.fn()
    const activeSession = delegatedQuestionSession()
    renderPanel({
      view: {
        activeSession
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ branch: onBranchInNewSession })
          }
        }
      }
    })

    const trigger = container.querySelector(
      '[data-testid="branch-send-menu-trigger"]'
    ) as HTMLButtonElement
    const send = container.querySelector('button[aria-label="Send message"]') as HTMLButtonElement
    const branchItem = container.querySelector(
      '[data-testid="menu-branch-in-new-session"]'
    ) as HTMLButtonElement

    expect(send.getAttribute('data-slot')).toBe('button')
    expect(trigger.getAttribute('data-slot')).toBe('button')
    expect(send.className.split(' ')).toEqual(
      expect.arrayContaining([
        'h-8',
        'w-8',
        '[@media(pointer:coarse)]:before:-inset-y-1.5',
        '[@media(pointer:coarse)]:before:-left-3',
        '[@media(pointer:coarse)]:before:right-0'
      ])
    )
    expect(trigger.className.split(' ')).toEqual(
      expect.arrayContaining([
        'h-8',
        'w-8',
        '[@media(pointer:coarse)]:before:-inset-y-1.5',
        '[@media(pointer:coarse)]:before:left-0',
        '[@media(pointer:coarse)]:before:-right-3'
      ])
    )
    expect(send.parentElement?.className.split(' ')).toEqual(
      expect.arrayContaining([
        'rounded-md',
        'bg-primary',
        'text-primary-foreground',
        '[@media(pointer:coarse)]:mx-3'
      ])
    )
    expect(send.className.split(' ')).toEqual(
      expect.arrayContaining(['border-0', 'bg-transparent', 'hover:bg-primary-foreground/10'])
    )
    expect(trigger.className.split(' ')).toEqual(
      expect.arrayContaining([
        'border-0',
        'bg-transparent',
        'active:translate-y-px',
        'motion-reduce:active:translate-y-0'
      ])
    )
    expect(trigger.getAttribute('aria-label')).toBe('More send options')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(branchItem.textContent).toContain('Branch in new session')

    act(() => branchItem.click())

    expect(onBranchInNewSession).toHaveBeenCalledWith([])
  })

  it('disables the branch option whenever Send is disabled', () => {
    const onBranchInNewSession = vi.fn()
    const activeSession = delegatedQuestionSession()
    renderPanel({
      view: {
        activeSession
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ branch: onBranchInNewSession })
          }
        }
      }
    })

    const trigger = container.querySelector(
      '[data-testid="branch-send-menu-trigger"]'
    ) as HTMLButtonElement
    const branchItem = container.querySelector(
      '[data-testid="menu-branch-in-new-session"]'
    ) as HTMLButtonElement

    expect(trigger.disabled).toBe(true)
    expect(branchItem.disabled).toBe(true)

    act(() => {
      branchItem.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onBranchInNewSession).not.toHaveBeenCalled()
  })

  it('persists typed text as a doc via onDraftDocChange', () => {
    const onDraftDocChange = vi.fn()
    renderPanel({
      composer: {
        actions: {
          changeDoc: onDraftDocChange
        }
      }
    })

    const editor = getComposerEditor()
    editor.textContent = 'hello'
    act(() => {
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(onDraftDocChange).toHaveBeenCalledWith({ nodes: [{ type: 'text', text: 'hello' }] })
  })
})

describe('ConversationPanel interrupted Session recovery', () => {
  it.each(['absent', 'cancelled', 'failed'] as const)(
    'keeps session Resume reachable when the selected turn result is %s and owned by another message',
    async (kind) => {
      const resume = vi.fn().mockResolvedValue(undefined)
      const prompt = planOriginMessages()[0]
      const activeSession: ChatSession = {
        id: 'feedback-session',
        projectId: 'project-a',
        title: 'Plan feedback',
        cwd: '/workspace',
        status: 'idle',
        resumeRecovery: {
          kind: 'resume-required',
          promptMessageId: 'feedback',
          cause: 'cancelled'
        },
        messages: [
          {
            ...prompt,
            turnOutcome:
              kind === 'absent'
                ? undefined
                : kind === 'cancelled'
                  ? { kind, settledAt: 2, recovery: 'resume' }
                  : {
                      kind,
                      settledAt: 2,
                      error: 'Original failed turn',
                      failure: { category: 'internal' as const, diagnostics: {} }
                    }
          },
          {
            ...prompt,
            id: 'feedback',
            responseToMessageId: prompt.id,
            content: 'Write it in English',
            createdAt: 3,
            turnOutcome: { kind: 'cancelled', settledAt: 4, recovery: 'resume' }
          }
        ],
        createdAt: 1,
        updatedAt: 4
      }
      renderPanel({ view: { activeSession }, conversation: { actions: { resume } } })
      expect(container.querySelectorAll('[data-slot="session-recovery-notice"]')).toHaveLength(1)
      expect(container.querySelectorAll('[data-testid="composer-notice-slot"] h2')).toHaveLength(1)
      const button = container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')
      expect(button?.disabled).toBe(false)
      await act(async () => button?.click())
      expect(resume).toHaveBeenCalledOnce()
      if (kind === 'failed') selectAdditionalNotice()
      expect(container.querySelector('[aria-label="Report this error"]') !== null).toBe(
        kind === 'failed'
      )

      if (kind === 'failed') selectAdditionalNotice()
      renderPanel({
        view: { activeSession },
        conversation: { availability: { resume: false }, actions: { resume } }
      })
      expect(
        container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
      ).toBe(true)
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.click()
      )
      expect(resume).toHaveBeenCalledOnce()
    }
  )

  it('keeps anchorless recovery through real Main prepare/append/start, rollback and admission', () => {
    const original = materializeSessionConversationGraph({
      id: 'anchorless-main-preparation',
      projectId: 'project-a',
      title: 'Recovery',
      cwd: '/workspace',
      status: 'error',
      error: 'Session was interrupted before the app closed.',
      resumeRecovery: { kind: 'resume-required', cause: 'app-restart' },
      messages: [],
      runtimeTranscriptOwner: 'main',
      createdAt: 1,
      updatedAt: 2
    })
    const owner = new SessionPromptPreparationOwner()
    const prepared = owner.apply(original, [
      { id: 'prepare', kind: 'prepare-prompt', mode: 'new', promptMessageId: 'new', timestamp: 3 },
      {
        id: 'append',
        kind: 'append-user',
        preparationId: 'prepare',
        branchId: original.conversationGraph!.frames[0].activeBranchId,
        message: { ...planOriginMessages()[0], id: 'new', createdAt: 4 },
        timestamp: 4
      },
      {
        id: 'start',
        kind: 'start-run',
        preparationId: 'prepare',
        run: { promptMessageId: 'new', startedAt: 5 },
        timestamp: 5
      }
    ])
    const projected = hydrateSession(prepared)
    expect(projected.interrupted).toBeUndefined()
    expect(projected.error).toBeUndefined()
    expect(projected.resumeRecovery).toBeUndefined()
    renderPanel({ view: { activeSession: projected } })
    expect(container.textContent).toContain('Session was interrupted before the app closed.')
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
    ).toBe(true)
    expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()

    const restored = owner.apply(prepared, [
      { id: 'rollback', kind: 'rollback-prompt', preparationId: 'prepare', timestamp: 6 }
    ])
    renderPanel({
      view: {
        activeSession: hydrateSession(restored),
        actionError: 'New prompt preparation failed.'
      }
    })
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
    ).toBe(false)
    selectAdditionalNotice()
    expect(container.textContent).toContain('New prompt preparation failed.')
    renderPanel({ view: { activeSession: { ...projected, promptPreparation: undefined } } })
    expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
    expect(container.textContent).not.toContain('Session was interrupted before the app closed.')
    expect(container.querySelector('[data-slot="historical-turn-outcome"]')).toBeNull()
  })
  it('exposes Resume on the admitted prompt after a restart interrupted a turn with an in-turn reply', () => {
    const crashed = materializeSessionConversationGraph({
      id: 'steered-restart',
      projectId: 'project-a',
      title: 'Steered restart',
      cwd: '/workspace',
      status: 'running',
      activeRun: { promptMessageId: 'prompt', startedAt: 2 },
      runtimeTranscriptOwner: 'main',
      createdAt: 1,
      updatedAt: 5,
      messages: [
        { ...planOriginMessages()[0], id: 'prompt' },
        {
          ...planOriginMessages()[0],
          id: 'steering',
          content: 'Use a log scale',
          responseToMessageId: 'prompt',
          createdAt: 3
        }
      ],
      runtimeContext: {
        version: 1,
        revision: 4,
        permission: {
          state: 'continuing',
          request: {
            requestId: 'permission-1',
            sessionId: 'steered-restart',
            toolCallId: 'tool-1',
            title: 'Run npm test',
            isMcp: true,
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
          },
          originatingPromptMessageId: 'prompt',
          fingerprint: 'a'.repeat(64),
          createdAt: 2
        }
      }
    })
    const restored = recordRestartTurnOutcome(normalizeSessionAfterRestore(crashed), crashed)
    expect(restored.resumeRecovery?.promptMessageId).toBe('prompt')

    renderPanel({ view: { activeSession: hydrateSession(restored) } })

    expect(container.querySelector('[data-slot="session-recovery-notice"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
    expect(container.querySelector('[aria-label="Resume session"]')).not.toBeNull()
  })

  it.each(['cancelled', 'interrupted', 'legacy-failed'] as const)(
    'preserves the original %s UI through real Main new/edit preparation',
    (kind) => {
      const early = { ...planOriginMessages()[0], id: 'early' }
      const latest = {
        ...planOriginMessages()[0],
        id: 'latest',
        createdAt: 2,
        turnOutcome:
          kind === 'legacy-failed'
            ? undefined
            : kind === 'cancelled'
              ? { kind, settledAt: 3, recovery: 'resume' as const }
              : {
                  kind,
                  settledAt: 3,
                  cause: 'connection-lost' as const,
                  recovery: 'resume' as const
                }
      }
      const original = materializeSessionConversationGraph({
        id: 'early-edit-recovery',
        projectId: 'project-a',
        title: 'Recovery',
        cwd: '/workspace',
        status: 'error',
        error: 'Original latest error',
        runtimeTranscriptOwner: 'main',
        messages: [early, latest],
        createdAt: 1,
        updatedAt: 3,
        resumeRecovery:
          kind === 'legacy-failed'
            ? undefined
            : {
                kind: 'resume-required',
                cause: kind === 'cancelled' ? 'cancelled' : 'connection-lost',
                promptMessageId: latest.id
              }
      })
      for (const editing of [false, true]) {
        const originalBranch = original.conversationGraph!.frames[0].activeBranchId
        const commands: SessionConversationCommand[] = [
          {
            id: 'prepare',
            kind: 'prepare-prompt',
            mode: 'new',
            promptMessageId: 'edited',
            timestamp: 4
          },
          ...(editing
            ? [
                {
                  id: 'fork',
                  kind: 'fork-message' as const,
                  preparationId: 'prepare',
                  branchId: 'edit',
                  parentBranchId: originalBranch,
                  messageId: early.id,
                  timestamp: 5
                }
              ]
            : []),
          {
            id: 'append',
            kind: 'append-user',
            preparationId: 'prepare',
            branchId: editing ? 'edit' : originalBranch,
            parentMessageId: editing ? undefined : latest.id,
            message: { ...early, id: 'edited', content: 'Edit the early prompt', createdAt: 6 },
            timestamp: 6
          },
          {
            id: 'start',
            kind: 'start-run',
            preparationId: 'prepare',
            run: { promptMessageId: 'edited', startedAt: 7 },
            timestamp: 7
          }
        ]
        const prepared = new SessionPromptPreparationOwner().apply(original, commands)
        if (editing) {
          expect(
            prepared.promptPreparation?.previousState.resumeRecovery?.promptMessageId
          ).toBeUndefined()
          expect(prepared.promptPreparation?.previousState.error).toBeUndefined()
        }
        const rendererSession = hydrateSession(prepared)
        renderPanel({ view: { activeSession: rendererSession } })
        if (kind === 'legacy-failed') {
          expect(
            container
              .querySelector('[data-slot="turn-outcome-notice"]')
              ?.getAttribute('data-prompt-message-id')
          ).toBe(latest.id)
          expect(container.textContent).toContain('Original latest error')
        } else {
          expect(
            container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
          ).toBe(true)
        }
        renderPanel({
          view: { activeSession: { ...rendererSession, promptPreparation: undefined } }
        })
        expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
        expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
      }
    }
  )
  it('does not infer session recovery from an interrupted flag alone', async () => {
    const resume = vi.fn().mockResolvedValue(undefined)
    renderPanel({
      view: {
        activeSession: {
          id: 'legacy-anchorless',
          projectId: 'project-a',
          title: 'Legacy recovery',
          cwd: '/workspace',
          status: 'error',
          interrupted: true,
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      },
      conversation: { actions: { resume } }
    })
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.click()
    )
    expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not let an unadmitted preparation displace anchorless legacy recovery', () => {
    renderPanel({
      view: {
        activeSession: {
          id: 'legacy-anchorless-preparation',
          projectId: 'project-a',
          title: 'Legacy recovery preparation',
          cwd: '/workspace',
          status: 'error',
          interrupted: true,
          error: 'Session was interrupted before the app closed.',
          resumeRecovery: { kind: 'resume-required', cause: 'app-restart' },
          messages: [
            {
              ...planOriginMessages()[0],
              id: 'prepared-prompt',
              turnOutcome: undefined
            }
          ],
          promptPreparation: {
            id: 'legacy-preparation',
            projectId: 'project-a',
            sessionId: 'legacy-anchorless-preparation',
            promptMessageId: 'prepared-prompt',
            mode: 'resume',
            preparedAt: 2,
            previousState: {
              status: 'error',
              error: 'Session was interrupted before the app closed.',
              resumeRecovery: { kind: 'resume-required', cause: 'app-restart' }
            },
            expectedState: { status: 'running' }
          },
          createdAt: 1,
          updatedAt: 2
        }
      }
    })

    expect(container.querySelector('[aria-label="Resume session"]')).not.toBeNull()
    expect(container.textContent).toContain('Session was interrupted before the app closed.')
  })

  it('keeps a failed Resume Operation Error beside the original interrupted turn', () => {
    renderPanel({
      view: {
        actionError: 'Resume preparation could not be saved.',
        activeSession: {
          id: 'resume-operation-failure',
          projectId: 'project-a',
          title: 'Recovery',
          cwd: '/workspace',
          status: 'error',
          interrupted: true,
          error: 'Connection lost — Resume to reconnect and continue.',
          resumeRecovery: {
            kind: 'resume-required',
            promptMessageId: 'plan-origin',
            cause: 'connection-lost'
          },
          messages: [
            {
              ...planOriginMessages()[0],
              turnOutcome: {
                kind: 'interrupted',
                settledAt: 2,
                cause: 'connection-lost',
                recovery: 'resume'
              }
            }
          ],
          createdAt: 1,
          updatedAt: 2
        }
      }
    })
    expect(container.querySelector('[data-slot="session-recovery-notice"]')?.textContent).toContain(
      'Connection lost'
    )
    selectAdditionalNotice()
    const composerError = container.querySelector('[data-notice-operation="action"] pre')
    expect(composerError?.textContent).toContain('Resume preparation could not be saved.')
    expect(composerError?.closest('[data-slot="turn-outcome-notice"]')).toBeNull()
    selectAdditionalNotice()
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
    ).toBe(false)
  })

  it.each(['cancelled', 'interrupted'] as const)(
    'keeps exact %s Resume visible through new-prompt preparation, rollback and admission',
    (kind) => {
      const previous = {
        ...planOriginMessages()[0],
        turnOutcome:
          kind === 'cancelled'
            ? { kind, settledAt: 2, recovery: 'resume' as const }
            : { kind, settledAt: 2, cause: 'connection-lost' as const, recovery: 'resume' as const }
      }
      const resumeRecovery = {
        kind: 'resume-required' as const,
        promptMessageId: previous.id,
        cause: 'connection-lost' as const
      }
      const base: ChatSession = {
        id: 'new-prompt-recovery',
        projectId: 'project-a',
        title: 'Recovery',
        cwd: '/workspace',
        status: 'error',
        messages: [previous],
        resumeRecovery,
        createdAt: 1,
        updatedAt: 2
      }
      const prepared = { ...planOriginMessages()[0], id: 'new-prompt', createdAt: 3 }
      const preparing: ChatSession = {
        ...base,
        status: 'running',
        resumeRecovery: undefined,
        messages: [previous, prepared],
        activeRun: { promptMessageId: prepared.id, startedAt: 4 },
        promptPreparation: {
          id: 'preparation',
          projectId: base.projectId,
          sessionId: base.id,
          promptMessageId: prepared.id,
          mode: 'new',
          preparedAt: 3,
          runStartedAt: 4,
          previousState: { status: 'error', resumeRecovery },
          expectedState: { status: 'running' }
        }
      }
      renderPanel({ view: { activeSession: preparing } })
      expect(container.querySelector('[data-slot="session-recovery-notice"]')).not.toBeNull()
      expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
      expect(
        container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
      ).toBe(true)

      renderPanel({ view: { activeSession: base, actionError: 'New prompt preparation failed.' } })
      expect(
        container.querySelector<HTMLButtonElement>('[aria-label="Resume session"]')?.disabled
      ).toBe(false)
      selectAdditionalNotice()
      expect(container.textContent).toContain('New prompt preparation failed.')

      renderPanel({ view: { activeSession: { ...preparing, promptPreparation: undefined } } })
      expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
      expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
      expect(container.querySelector('[data-slot="historical-turn-outcome"]')).toBeNull()
    }
  )

  it('keeps the previous composer notice until Main admits a prepared new turn', () => {
    const previous = {
      ...planOriginMessages()[0],
      turnOutcome: {
        kind: 'failed' as const,
        settledAt: 2,
        error: 'Previous admitted failure.',
        failure: { category: 'internal' as const, diagnostics: {} }
      }
    }
    const prepared = {
      ...planOriginMessages()[0],
      id: 'prepared-prompt',
      content: 'Prepared but not admitted',
      createdAt: 3,
      sortIndex: 2
    }
    renderPanel({
      view: {
        actionError: 'Preparation failed.',
        activeSession: {
          id: 'prepared-new-turn',
          projectId: 'project-a',
          title: 'Prepared new turn',
          cwd: '/workspace',
          status: 'running',
          error: undefined,
          messages: [previous, prepared],
          activeRun: { promptMessageId: 'prepared-prompt', startedAt: 4 },
          promptPreparation: {
            id: 'preparation-1',
            projectId: 'project-a',
            sessionId: 'prepared-new-turn',
            promptMessageId: 'prepared-prompt',
            mode: 'new',
            preparedAt: 3,
            runStartedAt: 4,
            previousState: { status: 'error', error: 'Previous admitted failure.' },
            expectedState: { status: 'running' }
          },
          createdAt: 1,
          updatedAt: 4
        }
      }
    })

    const notices = container.querySelectorAll('[data-slot="turn-outcome-notice"]')
    expect(notices).toHaveLength(1)
    expect(notices[0].getAttribute('data-prompt-message-id')).toBe('plan-origin')
    expect(notices[0].textContent).toContain('Previous admitted failure.')
    selectAdditionalNotice()
    expect(container.textContent).toContain('Preparation failed.')

    renderPanel({
      view: {
        actionError: null,
        activeSession: {
          id: 'prepared-new-turn',
          projectId: 'project-a',
          title: 'Prepared new turn',
          cwd: '/workspace',
          status: 'running',
          messages: [previous, prepared],
          activeRun: { promptMessageId: 'prepared-prompt', startedAt: 4 },
          runtimeTranscriptOwner: 'main',
          runtimeSessionAdmissions: [
            {
              executionId: 'execution-2',
              promptMessageId: 'prepared-prompt',
              promptRuntimeSegmentId: 'prompt-segment-2',
              rootFrameId: 'root',
              agentFrameId: 'agent',
              messageBranchId: 'branch',
              runtimeSegmentId: 'runtime-2'
            }
          ],
          createdAt: 1,
          updatedAt: 5
        }
      }
    })

    const historical = container.querySelector('[data-slot="historical-turn-outcome"]')
    expect(historical?.getAttribute('data-prompt-message-id')).toBe('plan-origin')
    expect(
      container
        .querySelector('[data-slot="turn-outcome-notice"]')
        ?.closest('[data-slot="historical-turn-outcome"]')
    ).toBe(historical)
  })

  it('keeps live terminal-write exhaustion off both the turn and composer recovery surfaces', () => {
    renderPanel({
      view: {
        activeSession: {
          id: 'live-storage-release',
          projectId: 'project-a',
          title: 'Live release',
          cwd: '/workspace',
          status: 'error',
          interrupted: true,
          error: 'ACP connection closed',
          resumeRecovery: {
            kind: 'resume-required',
            promptMessageId: 'plan-origin',
            cause: 'connection-lost'
          },
          messages: [
            {
              ...planOriginMessages()[0],
              turnOutcome: {
                kind: 'interrupted',
                settledAt: 2,
                cause: 'terminal-commit-failed',
                recovery: 'resume'
              }
            }
          ],
          createdAt: 1,
          updatedAt: 2
        }
      }
    })
    expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
    expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
    expect(container.textContent).not.toContain('ACP connection closed')
  })

  it('localizes the known Main connection-close diagnostic without changing its stored text', async () => {
    const { i18next } = await import('../../i18n')
    const activeSession: ChatSession = {
      id: 'connection-close',
      projectId: 'project-a',
      title: 'Connection loss',
      cwd: '/workspace',
      status: 'error',
      interrupted: true,
      resumeRecovery: {
        kind: 'resume-required',
        promptMessageId: 'plan-origin',
        cause: 'connection-lost'
      },
      messages: [
        {
          ...planOriginMessages()[0],
          turnOutcome: {
            kind: 'interrupted',
            settledAt: 2,
            cause: 'connection-lost',
            recovery: 'resume',
            error: 'ACP connection closed'
          }
        }
      ],
      createdAt: 1,
      updatedAt: 2
    }
    try {
      await act(async () => i18next.changeLanguage('zh-Hans'))
      renderPanel({ view: { activeSession } })
      expect(
        container.querySelector('[data-slot="session-recovery-notice"]')?.textContent
      ).toContain('连接已断开 — 恢复以重新连接并继续。')
      expect(activeSession.messages[0].turnOutcome).toMatchObject({
        error: 'ACP connection closed'
      })
    } finally {
      await act(async () => i18next.changeLanguage('en'))
    }
  })

  it.each([
    ['cancelled', 'This turn was interrupted. Resume to continue.'],
    ['connection-lost', 'Connection lost — Resume to reconnect and continue.'],
    ['app-restart', 'Session was interrupted before the app closed.']
  ] as const)(
    'retains the original Resume action after routed user messages and %s',
    async (cause, expectedMessage) => {
      const onResumeSession = vi.fn().mockResolvedValue(undefined)
      const prompt = planOriginMessages()[0]
      const activeSession: ChatSession = {
        id: 'session-steered-interrupted',
        projectId: 'project-a',
        title: 'Interrupted session with steering',
        cwd: '/workspace',
        status: cause === 'cancelled' ? 'idle' : 'error',
        error:
          cause === 'cancelled'
            ? 'Stale provider error'
            : 'This turn was interrupted. Resume to continue.',
        resumeRecovery: { kind: 'resume-required', promptMessageId: prompt.id, cause },
        messages: [
          {
            ...prompt,
            turnOutcome:
              cause === 'cancelled'
                ? { kind: 'cancelled', settledAt: 4, recovery: 'resume' }
                : { kind: 'interrupted', cause, settledAt: 4, recovery: 'resume' }
          },
          ...['steering-1', 'steering-2'].map((id, index) => ({
            ...prompt,
            id,
            content: 'Additional instruction',
            responseToMessageId: prompt.id,
            createdAt: 2 + index,
            updatedAt: 2 + index
          }))
        ],
        createdAt: 1,
        updatedAt: 4
      }
      renderPanel({
        view: { activeSession },
        conversation: { actions: { resume: onResumeSession } }
      })
      expect(container.querySelectorAll('[data-slot="session-recovery-notice"]')).toHaveLength(1)
      expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
      const resumeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Resume session"]'
      )
      expect(resumeButton).not.toBeNull()
      expect(resumeButton?.disabled).toBe(false)
      const banner = container.querySelector('[data-slot="session-recovery-notice"]')
      expect(banner?.querySelector('[role="status"]')?.textContent).toBe(expectedMessage)
      if (cause === 'cancelled') {
        expect(banner?.querySelectorAll('button')).toHaveLength(1)
        expect(resumeButton?.textContent).toBe('Resume')
        expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
      }
      await act(async () => resumeButton?.click())
      expect(onResumeSession).toHaveBeenCalledTimes(1)
    }
  )

  it('offers Resume again after identifying an unrecoverable cold Notebook turn', async () => {
    const prompt = planOriginMessages()[0]
    const onResumeSession = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          id: 'session-cold-notebook-resume',
          projectId: 'project-a',
          title: 'Cold Notebook Resume',
          cwd: '/workspace',
          status: 'error',
          resumeRecovery: {
            kind: 'resume-required',
            promptMessageId: prompt.id,
            cause: 'notebook-authority-lost'
          },
          messages: [
            {
              ...prompt,
              turnOutcome: {
                kind: 'interrupted',
                cause: 'notebook-authority-lost',
                settledAt: 4,
                recovery: 'resume'
              }
            }
          ],
          createdAt: 1,
          updatedAt: 4
        }
      },
      conversation: {
        actions: { resume: onResumeSession }
      }
    })

    const banner = container.querySelector('[data-slot="session-recovery-notice"]')
    expect(banner?.textContent).toContain(
      'Previous Notebook run ended after restart. Continue to start a new run.'
    )
    expect(
      container.querySelector('[data-notice-action="notebook-authority-lost-confirm"]')
    ).toBeNull()
    const resume = container.querySelector<HTMLButtonElement>('[data-notice-action="resume"]')
    expect(resume?.disabled).toBe(false)
    await act(async () => resume?.click())
    expect(onResumeSession).toHaveBeenCalledOnce()
  })

  it('shows message-area progress while the Session resume is in flight', async () => {
    let resolveResume: (() => void) | undefined
    const onResumeSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve
        })
    )
    const interruptedSession: ChatSession = {
      id: 'session-interrupted',
      projectId: 'project-a',
      title: 'Interrupted session',
      cwd: '/workspace',
      status: 'idle',
      interrupted: true,
      resumeRecovery: {
        kind: 'resume-required',
        promptMessageId: 'plan-origin',
        cause: 'app-restart'
      },
      messages: planOriginMessages(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    renderPanel({
      view: {
        activeSession: interruptedSession
      },
      conversation: {
        availability: { submit: true },
        actions: {
          resume: onResumeSession
        }
      }
    })

    const resumeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resume session"]'
    )
    await act(async () => resumeButton?.click())

    expect(onResumeSession).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="resume-progress-indicator"]')).not.toBeNull()
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled
    ).toBe(true)
    expect(resumeButton?.disabled).toBe(true)
    await act(async () => resumeButton?.click())
    expect(onResumeSession).toHaveBeenCalledTimes(1)

    await act(async () => resolveResume?.())

    expect(container.querySelector('[data-testid="resume-progress-indicator"]')).toBeNull()
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled
    ).toBe(false)
  })

  it('does not show one Session resume progress on another active Session', async () => {
    let resolveResume: (() => void) | undefined
    const onResumeSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveResume = resolve
        })
    )
    const interruptedSession: ChatSession = {
      id: 'session-interrupted',
      projectId: 'project-a',
      title: 'Interrupted session',
      cwd: '/workspace',
      status: 'idle',
      interrupted: true,
      resumeRecovery: {
        kind: 'resume-required',
        promptMessageId: 'plan-origin',
        cause: 'app-restart'
      },
      messages: planOriginMessages(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    renderPanel({
      view: {
        activeSession: interruptedSession
      },
      conversation: {
        actions: {
          resume: onResumeSession
        }
      }
    })
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Resume session"]')?.click()
    )
    expect(container.querySelector('[data-testid="resume-progress-indicator"]')).not.toBeNull()

    renderPanel({
      view: {
        activeSession: { ...interruptedSession, id: 'session-other', interrupted: undefined }
      },
      conversation: {
        actions: {
          resume: onResumeSession
        }
      }
    })
    expect(container.querySelector('[data-testid="resume-progress-indicator"]')).toBeNull()

    await act(async () => resolveResume?.())
  })

  it('retains each Session recovery guard when two resumes overlap across navigation', async () => {
    const interrupted = (id: string): ChatSession => ({
      id,
      projectId: 'project-a',
      title: id,
      cwd: '/workspace',
      status: 'error',
      interrupted: true,
      resumeRecovery: {
        kind: 'resume-required',
        promptMessageId: 'plan-origin',
        cause: 'app-restart'
      },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 1
    })
    let finishA!: () => void
    let finishB!: () => void
    const resumeA = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishA = resolve
        })
    )
    const resumeB = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishB = resolve
        })
    )
    const show = (id: string, resume: () => Promise<void>): void =>
      renderPanel({
        view: { activeSession: interrupted(id) },
        conversation: { availability: { submit: true }, actions: { resume } }
      })
    const resumeButton = (): HTMLButtonElement | null =>
      container.querySelector('[aria-label="Resume session"]')
    const sendButton = (): HTMLButtonElement | null =>
      container.querySelector('[aria-label="Send message"]')

    show('session-a', resumeA)
    await act(async () => resumeButton()?.click())
    show('session-b', resumeB)
    expect(sendButton()?.disabled).toBe(false)
    await act(async () => resumeButton()?.click())
    show('session-a', resumeA)
    expect(resumeButton()?.disabled).toBe(true)
    expect(sendButton()?.disabled).toBe(true)
    await act(async () => finishB())
    expect(resumeButton()?.disabled).toBe(true)
    expect(sendButton()?.disabled).toBe(true)
    await act(async () => resumeButton()?.click())
    expect(resumeA).toHaveBeenCalledOnce()
    await act(async () => finishA())
    expect(resumeButton()?.disabled).toBe(false)
    expect(sendButton()?.disabled).toBe(false)
  })

  it('does not show Session resume progress for a new conversation with no active Session', () => {
    // Regression: `activeSession?.id === resumingSessionId` is true when both are undefined, which
    // marked every brand-new conversation as "resuming" and suppressed the empty-state banner.
    renderPanel()

    expect(container.querySelector('[data-testid="resume-progress-indicator"]')).toBeNull()
  })

  it('keeps Resume disabled while Session persistence is unavailable', () => {
    const onResumeSession = vi.fn().mockResolvedValue(undefined)
    const interruptedSession: ChatSession = {
      id: 'session-interrupted',
      projectId: 'project-a',
      title: 'Interrupted session',
      cwd: '/workspace',
      status: 'idle',
      interrupted: true,
      resumeRecovery: {
        kind: 'resume-required',
        promptMessageId: 'plan-origin',
        cause: 'app-restart'
      },
      messages: planOriginMessages(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    }

    renderPanel({
      view: {
        activeSession: interruptedSession
      },
      conversation: {
        availability: {
          resume: false
        },
        actions: {
          resume: onResumeSession
        }
      }
    })

    const resumeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resume session"]'
    )
    expect(resumeButton?.disabled).toBe(true)
    expect(resumeButton?.dataset.slot).toBe('button')
    expect(resumeButton?.className).toContain('focus-visible:keyboard-focus')
    expect(resumeButton?.className).toContain('disabled:pointer-events-none')

    act(() => resumeButton?.click())
    expect(onResumeSession).not.toHaveBeenCalled()
  })
})

describe('ConversationPanel + menu', () => {
  it('renders Context window as the separated final menu item', () => {
    renderPanel()

    const attachItem = container.querySelector('[data-testid="menu-attach-files"]')
    const contextWindowItem = container.querySelector('[data-testid="menu-context-window"]')
    const reviewItem = container.querySelector('[data-testid="menu-request-review"]')
    const saveAsSkillItem = container.querySelector('[data-testid="menu-save-as-skill"]')

    expect(attachItem).not.toBeNull()
    expect(contextWindowItem).not.toBeNull()
    expect(reviewItem).not.toBeNull()
    expect(saveAsSkillItem).not.toBeNull()
    expect(reviewItem?.compareDocumentPosition(saveAsSkillItem as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(saveAsSkillItem?.compareDocumentPosition(contextWindowItem as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(reviewItem?.compareDocumentPosition(contextWindowItem as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    expect(contextWindowItem?.previousElementSibling?.tagName).toBe('HR')
  })

  it('describes the composer add icon with a tooltip', () => {
    renderPanel()

    expect(
      [...container.querySelectorAll('[data-testid="tooltip-content"]')].some(
        (node) =>
          node.textContent ===
          'Add attachment, save as skill, view context window, or request review'
      )
    ).toBe(true)
  })

  it('covers the composer with a pending Plan card and restores it immediately after approval', async () => {
    renderPanel()
    expect(container.querySelector('[data-testid="menu-view-plan"]')).toBeNull()

    const session: ChatSession = {
      id: 'session-plan',
      projectId: 'project-a',
      title: 'Planned session',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    mockAllJobs = [{ job_id: 'job-1', status: 'done', created_at: 1 }]
    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      },
      sessionTools: {
        notebookReference: {
          sessionId: session.id,
          projectId: session.projectId,
          workspaceCwd: '/workspace',
          notebookSessionRoot: '/notebook',
          dataRoot: '/data',
          runtimeRoot: '/runtime',
          runJsonPath: '/notebook/run.json'
        }
      }
    })

    const pendingEditor = container.querySelector('[role="textbox"]')
    expect(pendingEditor?.closest('form')?.classList.contains('invisible')).toBe(true)
    expectComposerCoveredByBlockingOverlay()
    expect(container.textContent).toContain('Plan ready for review')
    const planComposer = container.querySelector('[data-testid="plan-composer"]') as HTMLDivElement
    const planScrollSurface = container.querySelector(
      '[data-testid="plan-composer-scroll"]'
    ) as HTMLDivElement
    const planResizeHandle = container.querySelector(
      '[aria-label="Collapse Plan"]'
    ) as HTMLButtonElement
    expect(planComposer).not.toBeNull()
    expect(planScrollSurface.classList.contains('overflow-y-auto')).toBe(true)
    expect(planResizeHandle).not.toBeNull()
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('button')].some(
        (button) => button.textContent === 'Dismiss'
      )
    ).toBe(false)
    expectComposerChromeCovered('[aria-label="Open notebook"]')
    expectComposerChromeCovered('[data-testid="background-tasks-chip"]')
    const pendingPlanCard = [...container.querySelectorAll('article')].find((article) =>
      article.textContent?.includes('Plan ready for review')
    )
    expect(pendingPlanCard?.classList.contains('border-0')).toBe(true)
    expect(pendingPlanCard?.classList.contains('shadow-none')).toBe(true)
    expect(
      container
        .querySelector('[data-testid="composer-plus-trigger"]')
        ?.closest('form')
        ?.classList.contains('invisible')
    ).toBe(true)

    planComposer.getBoundingClientRect = () => ({ height: 260 }) as DOMRect
    Object.defineProperties(planScrollSurface, {
      clientHeight: { configurable: true, value: 228 },
      scrollHeight: { configurable: true, value: 228 }
    })
    act(() => {
      planResizeHandle.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 })
      )
      planResizeHandle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 0 }))
      planResizeHandle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientY: 0 }))
    })
    expect(planComposer.style.height).toBe('260px')
    act(() => {
      planResizeHandle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
    expect(container.querySelector('[aria-label="Collapse Plan"]')).not.toBeNull()

    const feedbackInput = pendingPlanCard!.querySelector('textarea')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(feedbackInput, 'Keep this revision draft.')
      feedbackInput.dispatchEvent(new Event('input', { bubbles: true }))
      container.querySelector<HTMLButtonElement>('[aria-label="Collapse Plan"]')!.click()
    })
    expect(planComposer.style.height).toBe('')
    expect(container.querySelector('[aria-label="Resize Plan panel"]')).toBeNull()
    expect(feedbackInput.closest('[hidden]')).not.toBeNull()
    expect(
      container
        .querySelector('[data-testid="composer-card-backdrop"]')
        ?.classList.contains('hidden')
    ).toBe(true)
    expectComposerCoveredByBlockingOverlay()
    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Expand Plan"]')!.click()
    })
    expect(feedbackInput.closest('[hidden]')).toBeNull()
    expect(feedbackInput.value).toBe('Keep this revision draft.')
    expect(planComposer.style.height).toBe('260px')

    act(() => {
      ;[...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Open')
        ?.click()
    })
    expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
    // The pending card's Open must reuse the version-scoped Plan tab id, so the bottom
    // progress chip and the "view plan" menu entry land on this same tab instead of a duplicate.
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      `tool:${session.id}:plan:${completedPlanProjection.artifactVersionId}`
    )

    await act(async () => {
      ;[...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Approve')
        ?.click()
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('Plan ready for review')
    expect(
      container.querySelector('[role="textbox"]')?.closest('form')?.classList.contains('hidden')
    ).toBe(false)
    expect(container.querySelector('[aria-label="Open notebook"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).not.toBeNull()

    renderPanel({
      view: {
        activeSession: {
          ...session,
          status: 'idle',
          activePlanProjection: completedPlanProjection
        }
      }
    })
    expect(container.textContent).not.toContain('Plan approved')
    expect(
      container.querySelector('[role="textbox"]')?.closest('form')?.classList.contains('hidden')
    ).toBe(false)
    expect(container.querySelector('[data-testid="menu-view-plan"]')).not.toBeNull()
  })

  it('routes Plan revision notes through the blocked Plan interaction', async () => {
    const session: ChatSession = {
      id: 'session-plan-feedback',
      projectId: 'project-a',
      title: 'Plan feedback',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      }
    })

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, 'Split the analysis by cohort.')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea
        .closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    expect(respondToSessionPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'project-a', sessionId: 'session-plan-feedback' }),
      { feedback: 'Split the analysis by cohort.' },
      { onSessionSizeLimit: expect.any(Function) }
    )
  })

  it('preserves the Plan draft and collapsed state when its active run finishes', () => {
    const session: ChatSession = {
      id: 'session-plan-draft',
      projectId: 'project-a',
      title: 'Plan draft',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        reviewRequestId: 'review-1',
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    renderPanel({ view: { activeSession: session } })
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Keep this unsent revision draft.'
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      container.querySelector<HTMLButtonElement>('[aria-label="Collapse Plan"]')!.click()
    })
    renderPanel({
      view: {
        activeSession: {
          ...session,
          activeRun: undefined,
          runtimeTranscriptLastRun: session.activeRun
        }
      }
    })
    expect(container.querySelector('textarea')?.value).toBe('Keep this unsent revision draft.')
    expect(container.querySelector('[aria-label="Expand Plan"]')).not.toBeNull()
    expect(container.querySelector('textarea')?.closest('[hidden]')).not.toBeNull()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Plan"]')!.click())
    expect(container.querySelector('textarea')?.value).toBe('Keep this unsent revision draft.')
  })

  it('keeps Plan feedback locked across run completion and closes the current review on success', async () => {
    let finishResponse!: () => void
    respondToSessionPlanMock.mockReturnValue(
      new Promise<void>((resolve) => {
        finishResponse = resolve
      })
    )
    const session: ChatSession = {
      id: 'session-plan-submitting',
      projectId: 'project-a',
      title: 'Plan submitting',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        reviewRequestId: 'review-1',
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    renderPanel({ view: { activeSession: session } })
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Split the analysis by cohort.'
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    const finished = {
      ...session,
      activeRun: undefined,
      runtimeTranscriptLastRun: session.activeRun
    }
    renderPanel({ view: { activeSession: finished } })
    expect(container.querySelector('textarea')?.value).toBe('Split the analysis by cohort.')
    expect(container.querySelector('textarea')?.closest('article')?.getAttribute('aria-busy')).toBe(
      'true'
    )
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send Plan feedback"]')?.disabled
    ).toBe(true)
    act(() => {
      container
        .querySelector('textarea')!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(respondToSessionPlanMock).toHaveBeenCalledTimes(1)
    await act(async () => finishResponse())
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    expect(getComposerForm().hasAttribute('inert')).toBe(false)
    renderPanel({ view: { activeSession: finished } })
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    // A subsequent completed attempt still allows another review of the unchanged Plan.
    renderPanel({
      view: {
        activeSession: {
          ...finished,
          runtimeTranscriptLastRun: { promptMessageId: 'interaction-2', startedAt: 2 }
        }
      }
    })
    expectComposerCoveredByBlockingOverlay()
  })

  it.each([{ artifactVersionId: 'version-2' }, { reviewRequestId: 'review-2' }])(
    'does not close a replacement Plan review %j when the previous submission finishes',
    async (replacement) => {
      let finishResponse!: () => void
      respondToSessionPlanMock.mockReturnValue(
        new Promise<void>((resolve) => {
          finishResponse = resolve
        })
      )
      const session: ChatSession = {
        id: 'session-plan-replacement',
        projectId: 'project-a',
        title: 'Plan replacement',
        cwd: '/workspace',
        status: 'waiting-plan-approval',
        activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
        messages: planOriginMessages(),
        createdAt: 1,
        updatedAt: 2,
        activePlanProjection: {
          ...completedPlanProjection,
          reviewRequestId: 'review-1',
          approval: 'pending',
          lifecycle: 'awaiting_approval'
        }
      }
      renderPanel({ view: { activeSession: session } })
      await act(async () => {
        ;[...container.querySelectorAll<HTMLButtonElement>('button')]
          .find((button) => button.textContent === 'Approve')!
          .click()
      })
      expect(respondToSessionPlanMock).toHaveBeenCalledTimes(1)
      renderPanel({
        view: {
          activeSession: {
            ...session,
            activePlanProjection: { ...session.activePlanProjection!, ...replacement }
          }
        }
      })
      await act(async () => finishResponse())
      expectComposerCoveredByBlockingOverlay()
      expect(container.textContent).toContain('Plan ready for review')
    }
  )

  it('keeps the submitted Plan card closed across feedback receipt revisions', async () => {
    let finishResponse!: () => void
    respondToSessionPlanMock.mockReturnValue(
      new Promise<void>((resolve) => {
        finishResponse = resolve
      })
    )
    const session: ChatSession = {
      id: 'session-feedback-revisions',
      projectId: 'project-a',
      title: 'Plan feedback',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        reviewRequestId: 'review-1',
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    renderPanel({ view: { activeSession: session } })
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        textarea,
        'Split the analysis by cohort.'
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea
        .closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    const refreshed = {
      ...session,
      activePlanProjection: { ...session.activePlanProjection!, revision: 20 }
    }
    renderPanel({ view: { activeSession: refreshed } })
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Send Plan feedback"]')
        ?.disabled
    ).toBe(true)
    await act(async () => finishResponse())
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    expect(getComposerForm().hasAttribute('inert')).toBe(false)
    renderPanel({
      view: {
        activeSession: {
          ...refreshed,
          activePlanProjection: { ...refreshed.activePlanProjection, revision: 21 }
        }
      }
    })
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    // The Agent may request another review without changing the document/version.
    renderPanel({
      view: {
        activeSession: {
          ...refreshed,
          activePlanProjection: { ...refreshed.activePlanProjection, reviewRequestId: 'review-2' }
        }
      }
    })
    expectComposerCoveredByBlockingOverlay()
    // Finishing without a replacement or decision reopens review of the same Plan.
    renderPanel({
      view: {
        activeSession: {
          ...refreshed,
          activeRun: undefined,
          runtimeTranscriptLastRun: session.activeRun
        }
      }
    })
    expectComposerCoveredByBlockingOverlay()
    expect(container.textContent).toContain('Plan ready for review')
    // A replacement Plan always owns a fresh review, including during the same turn.
    renderPanel({
      view: {
        activeSession: {
          ...refreshed,
          activePlanProjection: {
            ...refreshed.activePlanProjection,
            artifactVersionId: 'version-2'
          }
        }
      }
    })
    expectComposerCoveredByBlockingOverlay()
  })

  it('routes approval-like card text as a user Message instead of a UI decision', async () => {
    const session: ChatSession = {
      id: 'session-plan-text-approval',
      projectId: 'project-a',
      title: 'Plan text approval',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      activeRun: { promptMessageId: 'interaction-1', startedAt: 1 },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      }
    })

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, 'Approved for execution')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea
        .closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    expect(respondToSessionPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-plan-text-approval' }),
      { feedback: 'Approved for execution' },
      { onSessionSizeLimit: expect.any(Function) }
    )
  })

  it('reopens an actionable Plan card for explicit feedback retry after an uncertain delivery', async () => {
    const onRespondToRestoredPlan = vi.fn().mockResolvedValue(undefined)
    const session: ChatSession = {
      id: 'session-orphaned-plan',
      projectId: 'project-a',
      title: 'Orphaned pending Plan',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      runtimeContext: {
        version: 1,
        revision: 3,
        plan: {
          artifactId: completedPlanProjection.artifactId,
          artifactVersionId: completedPlanProjection.artifactVersionId,
          artifactChecksum: completedPlanProjection.artifactChecksum,
          originatingPromptMessageId: 'interaction-1',
          approval: 'pending',
          stepStatuses: {},
          reviewFeedbackMessageId: 'previous-feedback',
          delivery: {
            commandId: 'previous-delivery',
            kind: 'review-feedback',
            state: 'delivering',
            originatingPromptMessageId: 'previous-feedback',
            createdAt: 1
          }
        }
      },
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }

    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      },
      conversation: {
        actions: {
          submit: {
            restoredPlan: onRespondToRestoredPlan
          }
        }
      }
    })

    expect(container.textContent).toContain('Plan ready for review')
    expectComposerCoveredByBlockingOverlay()

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, 'Split the analysis by cohort.')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea
        .closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })

    expect(onRespondToRestoredPlan).toHaveBeenCalledWith({
      feedback: 'Split the analysis by cohort.'
    })
    expect(respondToSessionPlanMock).not.toHaveBeenCalled()
  })

  it('shows only the authoritative Plan on its Message Branch while retaining an open Preview', () => {
    const planA: ActivePlanProjection = {
      ...completedPlanProjection,
      artifactId: 'artifact-a',
      artifactVersionId: 'version-a',
      originatingPromptMessageId: 'prompt-a',
      lifecycle: 'approved'
    }
    const planB: ActivePlanProjection = {
      ...completedPlanProjection,
      artifactId: 'artifact-b',
      artifactVersionId: 'version-b',
      originatingPromptMessageId: 'prompt-b',
      lifecycle: 'approved'
    }
    const baseSession: ChatSession = {
      id: 'session-plan-branches',
      projectId: 'project-a',
      title: 'Branched plans',
      cwd: '/workspace',
      status: 'idle',
      messages: [],
      activePlanProjection: planB,
      planHistoryProjections: [planA],
      createdAt: 1,
      updatedAt: 2
    }

    renderPanel({
      view: {
        activeSession: {
          ...baseSession,
          messages: [
            {
              id: 'prompt-b',
              role: 'user',
              content: 'Plan branch B',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            }
          ]
        }
      }
    })

    act(() => {
      ;(
        container.querySelector('button[aria-label^="Open plan, step"]') as HTMLButtonElement
      ).click()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      'tool:session-plan-branches:plan:version-b'
    )

    usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
    act(() => {
      ;(container.querySelector('[data-testid="menu-view-plan"]') as HTMLButtonElement).click()
    })
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      'tool:session-plan-branches:plan:version-b'
    )

    renderPanel({
      view: {
        activeSession: {
          ...baseSession,
          messages: [
            {
              id: 'prompt-a',
              role: 'user',
              content: 'Historical Plan branch A',
              status: 'complete',
              eventIds: [],
              createdAt: 1,
              updatedAt: 1
            }
          ]
        }
      }
    })

    expect(container.querySelector('[data-testid="menu-view-plan"]')).toBeNull()
    expect(container.querySelector('button[aria-label^="Open plan, step"]')).toBeNull()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      'tool:session-plan-branches:plan:version-b'
    )
  })

  it('routes restored Plan approval through the durable decision API', async () => {
    const session: ChatSession = {
      id: 'session-restored-approved',
      projectId: 'project-a',
      title: 'Restored pending Plan',
      cwd: '/workspace',
      status: 'waiting-plan-approval',
      messages: planOriginMessages(),
      createdAt: 1,
      updatedAt: 2,
      activePlanProjection: {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    const onRespondToRestoredPlan = vi.fn().mockResolvedValue(undefined)
    renderPanel({
      view: {
        activeSession: session,
        canEditDraft: false
      },
      conversation: {
        actions: {
          submit: {
            restoredPlan: onRespondToRestoredPlan
          }
        }
      }
    })

    await act(async () => {
      ;[...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Approve')
        ?.click()
      await Promise.resolve()
    })

    expect(onRespondToRestoredPlan).toHaveBeenCalledWith({ decision: 'approved' })
    expect(respondToSessionPlanMock).not.toHaveBeenCalled()
  })

  it('Attach files item triggers the hidden file input (onStageAttachmentFiles path)', () => {
    // We can only confirm the item exists and is not disabled; the picker click is browser-native.
    renderPanel()

    const attachItem = container.querySelector('[data-testid="menu-attach-files"]')
    expect(attachItem).not.toBeNull()
    expect((attachItem as HTMLButtonElement).disabled).toBe(false)
  })

  it('Request review calls onRequestReview when enabled', () => {
    const onRequestReview = vi.fn()
    renderPanel({
      workflows: {
        review: {
          request: onRequestReview,
          disabled: false
        }
      }
    })

    const reviewItem = container.querySelector('[data-testid="menu-request-review"]')
    expect(reviewItem).not.toBeNull()
    act(() => {
      ;(reviewItem as HTMLButtonElement).click()
    })

    expect(onRequestReview).toHaveBeenCalledTimes(1)
  })

  it('Save as skill calls its action only when enabled', () => {
    const request = vi.fn()
    renderPanel({ workflows: { saveAsSkill: { request, disabled: false } } })

    const item = container.querySelector<HTMLButtonElement>('[data-testid="menu-save-as-skill"]')
    act(() => item?.click())
    expect(request).toHaveBeenCalledOnce()

    renderPanel({
      workflows: {
        saveAsSkill: {
          request,
          disabled: true,
          disabledReason: 'Wait for the current agent activity to finish.'
        }
      }
    })
    const disabledItem = container.querySelector<HTMLButtonElement>(
      '[data-testid="menu-save-as-skill"]'
    )
    expect(disabledItem?.disabled).toBe(false)
    expect(disabledItem?.getAttribute('aria-disabled')).toBe('true')
    act(() => disabledItem?.click())
    expect(request).toHaveBeenCalledOnce()
  })

  it('shows a running Save as skill without losing its disabled interaction contract', () => {
    renderPanel({
      workflows: {
        saveAsSkill: {
          disabled: true,
          disabledReason: 'Save as skill is running.',
          running: true
        }
      }
    })

    const item = container.querySelector<HTMLButtonElement>('[data-testid="menu-save-as-skill"]')
    expect(item?.disabled).toBe(false)
    expect(item?.getAttribute('aria-disabled')).toBe('true')
    expect(item?.getAttribute('aria-busy')).toBe('true')
    expect(item?.querySelector('svg')?.classList.contains('animate-spin')).toBe(true)
    expect(item?.textContent).toBe('Saving as skill…')
  })

  it('Request review is disabled when isRequestReviewDisabled is true', () => {
    const onRequestReview = vi.fn()
    renderPanel({
      workflows: {
        review: {
          request: onRequestReview,
          disabled: true
        }
      }
    })

    const reviewItem = container.querySelector(
      '[data-testid="menu-request-review"]'
    ) as HTMLButtonElement
    expect(reviewItem.disabled).toBe(true)
    expect(reviewItem.getAttribute('aria-busy')).toBeNull()
    expect(reviewItem.textContent).toBe('Request review')
    expect(reviewItem.querySelector('svg')?.classList.contains('animate-spin')).toBe(false)

    act(() => {
      reviewItem.click()
    })

    // disabled button click should not call the handler
    expect(onRequestReview).not.toHaveBeenCalled()
  })

  it('shows a disabled loading state while the active session is being reviewed', () => {
    const onRequestReview = vi.fn()
    renderPanel({
      workflows: {
        review: {
          disabled: true,
          running: true,
          request: onRequestReview
        }
      }
    })

    const reviewItem = container.querySelector(
      '[data-testid="menu-request-review"]'
    ) as HTMLButtonElement
    const loadingIcon = reviewItem.querySelector('svg')

    expect(reviewItem.disabled).toBe(true)
    expect(reviewItem.getAttribute('aria-busy')).toBe('true')
    expect(reviewItem.textContent).toBe('Reviewing\u2026')
    expect(loadingIcon?.classList.contains('animate-spin')).toBe(true)
    expect(loadingIcon?.classList.contains('motion-reduce:animate-none')).toBe(true)

    act(() => {
      reviewItem.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(onRequestReview).not.toHaveBeenCalled()
  })

  it('Request review is not called when disabled is true (onSelect guard)', () => {
    const onRequestReview = vi.fn()
    renderPanel({
      workflows: {
        review: {
          request: onRequestReview,
          disabled: true
        }
      }
    })

    const reviewItem = container.querySelector(
      '[data-testid="menu-request-review"]'
    ) as HTMLButtonElement
    // Simulate the click directly on the element — disabled buttons suppress click events.
    act(() => {
      reviewItem.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(onRequestReview).not.toHaveBeenCalled()
  })
})

describe('ConversationPanel Your files menu', () => {
  const grantedRoot = {
    id: 'root-1',
    path: '/Users/roxi/data',
    name: 'data',
    access: 'ro' as const
  }

  beforeEach(() => {
    useGrantedFoldersStore.setState({
      ...createInitialGrantedFoldersState(),
      roots: [grantedRoot],
      loaded: true
    })
    ;(window as unknown as { api: unknown }).api = {
      platform: 'darwin',
      localFs: {
        listDir: vi.fn().mockResolvedValue({
          entries: [{ name: 'study.csv', isDirectory: false, size: 1, mtimeMs: 0 }],
          truncated: false,
          resolvedPath: grantedRoot.path
        }),
        listDrives: vi.fn(async () => [])
      }
    }
  })

  afterEach(() => {
    useGrantedFoldersStore.setState(createInitialGrantedFoldersState())
    delete (window as unknown as { api?: unknown }).api
  })

  it('renders the Your files submenu trigger in the + menu', () => {
    renderPanel()

    expect(container.querySelector('[data-testid="composer-your-files-trigger"]')).not.toBeNull()
  })

  it('appends a linked-folder mention to the owned draft doc when a file is sent', async () => {
    const onDraftDocChange = vi.fn()
    renderPanel({
      composer: {
        actions: {
          changeDoc: onDraftDocChange
        }
      }
    })

    await act(async () => {
      ;(
        container.querySelector('[data-testid="your-files-root-toggle-root-1"]') as HTMLElement
      ).click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const send = container.querySelector('[data-testid="your-files-send-root-1-study.csv"]')
    expect(send).not.toBeNull()
    await act(async () => {
      ;(send as HTMLElement).click()
      await Promise.resolve()
    })

    expect(onDraftDocChange).toHaveBeenCalledWith({
      nodes: [
        expect.objectContaining({
          type: 'artifact',
          name: 'study.csv',
          source: 'linked-folder',
          rootId: 'root-1',
          relativePath: 'study.csv'
        })
      ]
    })
  })

  it('renders a linked-folder draft chip as a dark-gray @ pill', () => {
    const draftDoc: ComposerDoc = {
      nodes: [
        { type: 'text', text: 'analyze ' },
        {
          type: 'artifact',
          id: 'linked-1',
          name: 'study.csv',
          source: 'linked-folder',
          rootId: 'root-1',
          relativePath: 'data/study.csv'
        }
      ]
    }
    renderPanel({
      composer: {
        view: {
          doc: draftDoc
        }
      }
    })

    const chip = container.querySelector('[data-mention-source="linked-folder"]')
    expect(chip?.className).toContain('bg-path-chip')
    expect(chip?.className).toContain('text-path-chip-foreground')
    expect(chip?.textContent).toBe('@data/study.csv')
  })
})

describe('ConversationPanel fix loop lock', () => {
  const idleSession: ChatSession = {
    id: 'session-fix-loop',
    projectId: 'project-a',
    title: 'Fix loop session',
    cwd: '/workspace',
    status: 'idle',
    messages: [
      {
        id: 'msg-1',
        role: 'agent',
        content: 'Done',
        status: 'complete',
        eventIds: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    ],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }

  const lockedSession: ChatSession = {
    ...idleSession,
    fixLoopActive: true
  }

  const detachedChildSession: ChatSession = {
    ...idleSession,
    status: 'idle',
    activeRun: undefined,
    conversationGraph: {
      schemaVersion: 1,
      rootFrameId: 'detached-root',
      activeFrameId: 'detached-root',
      frames: [
        {
          id: 'detached-root',
          originBindingState: 'root',
          kind: 'root',
          status: 'completed',
          activeBranchId: 'detached-root-branch',
          createdAt: 1,
          completedAt: 2
        },
        {
          id: 'detached-child',
          parentFrameId: 'detached-root',
          originMessageId: 'detached-origin',
          originBindingState: 'validated',
          kind: 'delegate',
          status: 'running',
          activeBranchId: 'detached-child-branch',
          createdAt: 2
        }
      ],
      branches: [
        {
          id: 'detached-root-branch',
          agentFrameId: 'detached-root',
          headMessageId: 'detached-origin',
          createdAt: 1,
          updatedAt: 2
        },
        {
          id: 'detached-child-branch',
          agentFrameId: 'detached-child',
          createdAt: 2,
          updatedAt: 2
        }
      ],
      messages: [
        {
          id: 'detached-origin',
          role: 'user',
          content: 'Delegate background work.',
          status: 'complete',
          eventIds: [],
          agentFrameId: 'detached-root',
          introducedOnBranchId: 'detached-root-branch',
          revisionRootMessageId: 'detached-origin',
          createdAt: 1,
          updatedAt: 1
        }
      ],
      activities: [],
      activityGroups: [],
      runtimeSegments: []
    }
  }

  it('send button is disabled when canSendMessage is false (fix loop active)', () => {
    // canSendMessage is passed from outside (computed by WorkspacePage)
    renderPanel({
      view: {
        activeSession: idleSession
      },
      conversation: {
        availability: {
          submit: false
        }
      }
    })

    const sendButton = container.querySelector('[aria-label="Send message"]') as HTMLButtonElement
    expect(sendButton).not.toBeNull()
    expect(sendButton.disabled).toBe(true)
  })

  it('send button is enabled when canSendMessage is true (no fix loop)', () => {
    renderPanel({
      view: {
        activeSession: idleSession
      },
      conversation: {
        availability: {
          submit: true
        }
      }
    })

    const sendButton = container.querySelector('[aria-label="Send message"]') as HTMLButtonElement
    expect(sendButton).not.toBeNull()
    expect(sendButton.disabled).toBe(false)
  })

  it('send button stays disabled when typing does not change canSendMessage (fix loop active)', () => {
    const onDraftDocChange = vi.fn()
    renderPanel({
      view: {
        activeSession: lockedSession
      },
      conversation: {
        availability: {
          submit: false
        }
      },
      composer: {
        actions: {
          changeDoc: onDraftDocChange
        }
      }
    })

    // Simulate typing — the doc change is fired but canSendMessage remains false (external prop)
    const editor = container.querySelector('[role="textbox"]') as HTMLElement
    editor.textContent = 'some text'
    act(() => {
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Even after typing, the send button remains disabled because canSendMessage=false is external
    const sendButton = container.querySelector('[aria-label="Send message"]') as HTMLButtonElement
    if (sendButton) {
      expect(sendButton.disabled).toBe(true)
    }
    // The doc change is still fired (composing is allowed)
    expect(onDraftDocChange).toHaveBeenCalled()
  })

  it('preserves the attachment transfer send block with an unavailable Specialist', () => {
    const submit = vi.fn()
    const changeDoc = vi.fn()
    const panel = (uploading: boolean): DeepPartial<PanelProps> => ({
      view: { activeSession: { ...idleSession, specialistId: 'literature' } },
      conversation: {
        availability: { submit: !uploading },
        actions: { submit: { draft: submit } }
      },
      composer: {
        view: {
          doc: docFromText('Keep this draft'),
          isUploading: uploading,
          transfers: uploading
            ? [
                {
                  transferId: 'pending',
                  name: 'large.csv',
                  mimeType: 'text/csv',
                  receivedBytes: 25,
                  totalBytes: 100,
                  status: 'uploading'
                }
              ]
            : []
        },
        actions: { changeDoc }
      },
      specialist: { view: { specialist: { unavailable: true } } }
    })
    renderPanel(panel(true))
    const send = (): HTMLButtonElement =>
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!
    expect(send().disabled).toBe(true)
    act(() => {
      send().click()
      getComposerEditor().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
    renderPanel(panel(false))
    expect(send().disabled).toBe(false)
    act(() => send().click())
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).not.toBeNull()
    renderPanel(panel(true))
    expect(send().disabled).toBe(true)
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
    expect(submit).not.toHaveBeenCalled()
    expect(changeDoc).not.toHaveBeenCalled()
    expect(getComposerEditor().textContent).toBe('Keep this draft')
  })

  it.each(['Enter', 'click'] as const)(
    'shows unavailable Specialist guidance only after %s and preserves the draft',
    (trigger) => {
      const submit = vi.fn()
      const changeDoc = vi.fn()
      renderPanel({
        view: {
          activeSession: { ...idleSession, specialistId: 'deleted-specialist' }
        },
        conversation: {
          availability: {
            submit: true
          },
          actions: { submit: { draft: submit } }
        },
        composer: {
          view: { doc: docFromText('Keep this research draft') },
          actions: { changeDoc }
        },
        specialist: {
          view: {
            specialist: {
              unavailable: true
            }
          }
        }
      })

      expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
      const attemptSend = (): void => {
        act(() => {
          if (trigger === 'Enter') {
            getComposerEditor().dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
            )
          } else {
            container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click()
          }
        })
      }
      attemptSend()
      expect(
        document.querySelectorAll('[data-testid="specialist-unavailable-notice"]')
      ).toHaveLength(1)
      const notice = document.querySelector('[data-testid="specialist-unavailable-notice"]')
      expect(notice?.textContent).toContain('This Specialist is no longer available')
      expect(notice?.textContent).toContain('Choose another Specialist before sending a message.')
      expect(notice?.textContent).toContain('Your draft is preserved.')
      expect(
        container
          .querySelector('[data-testid="composer-card-backdrop"]')
          ?.classList.contains('hidden')
      ).toBe(true)

      const controls = container.querySelector('[data-testid="mock-agent-controls"]')
      const chooseButton = notice
        ?.closest('[role="dialog"]')
        ?.querySelector<HTMLButtonElement>('[data-slot="popover-panel-footer"] button')
      expect(chooseButton?.textContent).toBe('Choose Specialist')
      expect(controls?.getAttribute('data-open-request')).toBe('0')
      act(() => {
        chooseButton?.click()
      })
      expect(controls?.getAttribute('data-open-request')).toBe('1')
      expect(submit).not.toHaveBeenCalled()
      expect(changeDoc).not.toHaveBeenCalled()
      expect(getComposerEditor().textContent).toBe('Keep this research draft')
    }
  )

  it.each(['Enter', 'click'] as const)(
    'shows unavailable Specialist guidance for an annotation-only draft after %s',
    (trigger) => {
      const submit = vi.fn()
      const changeDoc = vi.fn()
      const removeAnnotation = vi.fn()
      renderPanel({
        view: { activeSession: { ...idleSession, specialistId: 'deleted-specialist' } },
        conversation: {
          availability: { submit: true },
          actions: { submit: { draft: submit } }
        },
        composer: {
          view: {
            doc: emptyDoc,
            annotations: [
              {
                id: 'retained-annotation',
                kind: 'text',
                target: 'agent',
                quote: 'Quoted research evidence',
                source: {
                  kind: 'agent-message',
                  sessionId: idleSession.id,
                  messageId: 'message-1'
                }
              }
            ]
          },
          actions: { changeDoc, removeAnnotation }
        },
        specialist: { view: { specialist: { unavailable: true } } }
      })

      expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
      act(() => {
        if (trigger === 'Enter') {
          getComposerEditor().dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
          )
        } else {
          container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click()
        }
      })

      const notice = document.querySelector('[data-testid="specialist-unavailable-notice"]')
      expect(notice).not.toBeNull()
      expect(notice?.textContent).toContain('Choose another Specialist before sending a message.')
      expect(container.textContent).toContain('Quoted research evidence')
      expect(getComposerEditor().textContent).toBe('')
      expect(submit).not.toHaveBeenCalled()
      expect(changeDoc).not.toHaveBeenCalled()
      expect(removeAnnotation).not.toHaveBeenCalled()
    }
  )

  it('does not show a Specialist unavailable notice for an available session', () => {
    renderPanel({
      view: {
        activeSession: { ...idleSession, specialistId: 'available-specialist' }
      },
      specialist: {
        view: {
          specialist: {
            unavailable: false
          }
        }
      }
    })

    expect(container.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
  })

  it('forgets the attempted-send bubble after changing session or restoring the Specialist', () => {
    const panel = (id: string, unavailable: boolean): DeepPartial<PanelProps> => ({
      view: { activeSession: { ...idleSession, id, specialistId: 'literature' } },
      conversation: { availability: { submit: true } },
      composer: { view: { doc: docFromText('Keep this draft') } },
      specialist: { view: { specialist: { unavailable } } }
    })
    const send = (): void =>
      act(() => {
        getComposerEditor().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        )
      })
    renderPanel(panel('first', true))
    send()
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).not.toBeNull()
    renderPanel(panel('second', true))
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
    send()
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).not.toBeNull()
    renderPanel(panel('second', false))
    renderPanel(panel('second', true))
    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
  })

  it('hides then repeats the Specialist bubble on another send and restarts its six-second countdown', async () => {
    vi.useFakeTimers()
    renderPanel({
      view: { activeSession: { ...idleSession, specialistId: 'literature' } },
      conversation: { availability: { submit: true } },
      composer: { view: { doc: docFromText('Keep this draft') } },
      specialist: { view: { specialist: { unavailable: true } } }
    })
    const send = (): void =>
      act(() => {
        container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click()
      })
    const notice = (): Element | null =>
      document.querySelector('[data-testid="specialist-unavailable-notice"]')
    send()
    expect(notice()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[aria-label="Send message"]')!
        .dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }))
    })
    send()
    expect(notice()).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(150))
    expect(notice()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(5999))
    expect(notice()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(notice()).toBeNull()
    expect(getComposerEditor().textContent).toBe('Keep this draft')
  })

  it('pauses the Specialist bubble countdown while hovered and resumes its remaining time', async () => {
    vi.useFakeTimers()
    const submit = vi.fn()
    renderPanel({
      view: { activeSession: { ...idleSession, specialistId: 'literature' } },
      conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } },
      composer: { view: { doc: docFromText('Keep this draft') } },
      specialist: { view: { specialist: { unavailable: true } } }
    })
    const notice = (): Element | null =>
      document.querySelector('[data-testid="specialist-unavailable-notice"]')
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click())
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    const bubble = notice()!.closest('[role="dialog"]')!
    act(() => bubble.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    await act(async () => vi.advanceTimersByTimeAsync(7000))
    expect(notice()).not.toBeNull()
    act(() =>
      bubble.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })
      )
    )
    await act(async () => vi.advanceTimersByTimeAsync(4999))
    expect(notice()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(notice()).toBeNull()
    expect(getComposerEditor().textContent).toBe('Keep this draft')
    expect(submit).not.toHaveBeenCalled()
  })

  it('keeps the Specialist bubble while focusing its actions and permits dismissal and another attempt', async () => {
    vi.useFakeTimers()
    const submit = vi.fn()
    renderPanel({
      view: { activeSession: { ...idleSession, specialistId: 'literature' } },
      conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } },
      composer: { view: { doc: docFromText('Keep this draft') } },
      specialist: { view: { specialist: { unavailable: true } } }
    })
    const notice = (): Element | null =>
      document.querySelector('[data-testid="specialist-unavailable-notice"]')
    const send = (): void =>
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click())
    send()
    const choose = notice()!
      .closest('[role="dialog"]')!
      .querySelector<HTMLButtonElement>('[data-slot="popover-panel-footer"] button')!
    act(() => choose.focus())
    await act(async () => vi.advanceTimersByTimeAsync(7000))
    expect(notice()).not.toBeNull()
    const close = notice()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!
    act(() => close.focus())
    await act(async () => vi.advanceTimersByTimeAsync(7000))
    expect(notice()).not.toBeNull()
    act(() => close.click())
    expect(notice()).toBeNull()
    send()
    expect(notice()).not.toBeNull()
    act(() =>
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    )
    expect(notice()).toBeNull()
    expect(getComposerEditor().textContent).toBe('Keep this draft')
    expect(submit).not.toHaveBeenCalled()
  })

  it('adds the enhanced composer edge and compact picker for an available Specialist', () => {
    useSpecialistStore.setState({
      items: [
        {
          kind: 'custom',
          id: 'available-specialist',
          name: 'AVAILABLE_SPECIALIST',
          displayName: 'Available Specialist',
          colorKey: 'purple',
          description: 'Available for this session.',
          systemPrompt: 'Help the user.',
          enabled: true,
          capabilityMode: 'full',
          fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
          selectedCapabilities: { skillIds: [], connectorIds: [], connectorTools: [] },
          revision: 1
        }
      ],
      isLoaded: true
    })

    renderPanel({
      view: {
        activeSession: { ...idleSession, specialistId: 'available-specialist' }
      }
    })

    const composer = container.querySelector<HTMLFormElement>('[data-specialist-color="#ede9fe"]')
    const specialistEdge = composer?.querySelector<HTMLElement>('.composer-specialist-color-in')
    expect(specialistEdge?.style.borderColor).toBe('rgb(237, 233, 254)')
    expect(
      container
        .querySelector('[data-testid="composer-specialist-picker-trigger"]')
        ?.getAttribute('aria-label')
    ).toContain('Available Specialist')
  })

  it('shows the selected Specialist while idle reconfiguration is in flight', () => {
    useSpecialistStore.setState({
      items: [
        {
          kind: 'custom',
          id: 'specialist-a',
          name: 'SPECIALIST_A',
          displayName: 'Specialist A',
          colorKey: 'blue',
          description: 'Currently applied.',
          systemPrompt: 'Help the user.',
          enabled: true,
          capabilityMode: 'full',
          fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
          selectedCapabilities: { skillIds: [], connectorIds: [], connectorTools: [] },
          revision: 1
        },
        {
          kind: 'custom',
          id: 'specialist-b',
          name: 'SPECIALIST_B',
          displayName: 'Specialist B',
          colorKey: 'purple',
          description: 'Being configured.',
          systemPrompt: 'Help the user.',
          enabled: true,
          capabilityMode: 'full',
          fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
          selectedCapabilities: { skillIds: [], connectorIds: [], connectorTools: [] },
          revision: 1
        }
      ],
      isLoaded: true
    })

    renderPanel({
      view: {
        activeSession: { ...idleSession, specialistId: 'specialist-a' }
      },
      specialist: {
        view: {
          specialist: {
            historyId: 'specialist-b',
            barrierInFlight: true
          }
        }
      }
    })

    expect(
      container
        .querySelector('[data-testid="composer-specialist-picker-trigger"]')
        ?.getAttribute('aria-label')
    ).toContain('Specialist B')
  })

  it('keeps the Specialist control visible while switching back to Main Agent', () => {
    useSpecialistStore.setState({
      items: [
        {
          kind: 'custom',
          id: 'specialist-a',
          name: 'SPECIALIST_A',
          displayName: 'Specialist A',
          colorKey: 'blue',
          description: 'Currently applied.',
          systemPrompt: 'Help the user.',
          enabled: true,
          capabilityMode: 'full',
          fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
          selectedCapabilities: { skillIds: [], connectorIds: [], connectorTools: [] },
          revision: 1
        }
      ],
      isLoaded: true
    })

    renderPanel({
      view: {
        activeSession: { ...idleSession, specialistId: 'specialist-a' }
      },
      specialist: {
        view: {
          specialist: {
            historyId: undefined,
            barrierInFlight: true
          }
        }
      }
    })

    expect(
      container
        .querySelector('[data-testid="composer-specialist-picker-trigger"]')
        ?.getAttribute('aria-label')
    ).toContain('Specialist A')
  })

  it('offers Stop while a follow-up message is preparing for dispatch', () => {
    const cancel = vi.fn()
    const view = { activeSession: idleSession, sendPreparing: true, canEditDraft: false }
    // Other operations, such as a memory change, also hold the preparation lock.
    renderPanel({ view })
    expect(container.querySelector('[aria-label="Cancel run"]')).toBeNull()
    expect(container.textContent).not.toContain('Checking conversation storage…')

    renderPanel({
      view,
      conversation: {
        optimisticMessage: {
          id: 'optimistic-follow-up',
          role: 'user',
          content: 'Find related papers',
          status: 'complete',
          eventIds: [],
          createdAt: 0,
          updatedAt: 0
        },
        sendStorageSlow: true,
        actions: { cancel }
      }
    })
    expect(
      [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent)
    ).toContain('Checking conversation storage…')
    const stop = container.querySelector<HTMLButtonElement>('[aria-label="Cancel run"]')
    expect(stop).not.toBeNull()
    act(() => stop!.click())
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('offers Stop while retrying the original message before a new run exists', () => {
    const cancel = vi.fn()
    const message = { ...idleSession.messages[0], role: 'user' as const }
    const activeSession = { ...idleSession, messages: [message] }
    renderPanel({
      view: { activeSession, sendPreparing: true },
      conversation: {
        messageSendRecoveries: new Map([
          [
            message.id,
            {
              projectId: activeSession.projectId,
              status: 'retrying',
              failure: {
                kind: 'prepare-transaction-expired',
                sessionId: activeSession.id,
                promptMessageId: message.id,
                messageBranchId: 'branch-1',
                retryToken: 'prompt-retry-token',
                detail: 'The preparation transaction expired.'
              }
            }
          ]
        ]),
        actions: { cancel }
      }
    })

    const stop = container.querySelector<HTMLButtonElement>('[aria-label="Cancel run"]')
    expect(stop).not.toBeNull()
    act(() => stop!.click())
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancel button is visible when session is running and calls onCancelRun', () => {
    const onCancelRun = vi.fn()
    const runningSession: ChatSession = {
      ...idleSession,
      status: 'running',
      activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
    }
    renderPanel({
      view: {
        activeSession: runningSession
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          cancel: onCancelRun
        }
      }
    })

    const cancelButton = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    expect(cancelButton).not.toBeNull()
    act(() => {
      cancelButton.click()
    })

    expect(onCancelRun).toHaveBeenCalledTimes(1)
  })

  it.each(['completed', 'cancelled'] as const)(
    'keeps Stop stable across durable idle echoes and tool updates until the prompt is %s',
    (outcome) => {
      const store = createSessionStore()
      store.getState().hydrateSessions([idleSession])
      store.getState().appendUserMessage({ sessionId: idleSession.id, content: 'Continue' })
      store.getState().setAgentPromptInFlight(idleSession.id, true)
      const running = store.getState().sessions[0]
      const durable = toPersistedSession(running)
      const renderCurrent = (): void => {
        renderPanel({ view: { activeSession: store.getState().sessions[0] } })
      }
      renderCurrent()
      const originalStop = container.querySelector('[aria-label="Cancel run"]')
      expect(originalStop).not.toBeNull()

      // Main's live prompt ownership stays unchanged while the two projection lanes interleave.
      for (const revision of [2, 3, 4]) {
        store.getState().applyDurableSessionProjection({
          source: store.getState().sessions[0],
          session: { ...durable, revision, status: 'idle' },
          mode: 'runtime-transcript-authority'
        })
        renderCurrent()
        expect(container.querySelector('[aria-label="Cancel run"]')).toBe(originalStop)
        expect(container.querySelector('[aria-label="Send message"]')).toBeNull()

        store.getState().upsertToolActivity({
          sessionId: idleSession.id,
          toolCallId: 'notebook-tool',
          eventId: `tool-event-${revision}`,
          promptMessageId: running.activeRun!.promptMessageId,
          title: 'Notebook',
          status: 'in_progress'
        })
        renderCurrent()
        expect(container.querySelector('[aria-label="Cancel run"]')).toBe(originalStop)
      }

      if (outcome === 'completed') store.getState().finishRun(idleSession.id)
      else store.getState().interruptRun(idleSession.id, 'cancelled', 'Cancelled')
      renderCurrent()
      expect(container.querySelector('[aria-label="Cancel run"]')).toBeNull()
      expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
    }
  )

  it('replaces Stop with queue submission for a sendable draft and preserves Enter queueing', () => {
    const onQueueMessage = vi.fn()
    const runningSession: ChatSession = {
      ...idleSession,
      status: 'running',
      activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
    }
    renderPanel({
      view: { activeSession: runningSession },
      composer: { view: { doc: { nodes: [{ type: 'text', text: 'next prompt' }] } } },
      conversation: {
        availability: { submit: true, submitMode: 'queue' },
        actions: {
          submit: { draft: routeDraftSubmit({ send: onQueueMessage }) }
        }
      }
    })

    const queueSubmit = container.querySelector(
      '[data-testid="composer-queue-submit"]'
    ) as HTMLButtonElement
    expect(queueSubmit.disabled).toBe(false)
    expect(queueSubmit.getAttribute('aria-label')).toBe('Add message to queue')
    const slot = container.querySelector('[data-testid="composer-running-control-slot"]')!
    expect(slot.querySelector(':scope > button')).toBe(queueSubmit)
    expect(queueSubmit.parentElement).toBe(slot)
    expect(container.querySelector('[aria-label="Send message"]')).toBeNull()
    act(() => queueSubmit.click())
    expect(onQueueMessage).toHaveBeenCalledWith([])
    act(() => {
      getComposerEditor().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      )
    })
    expect(onQueueMessage).toHaveBeenCalledTimes(2)
    renderPanel({
      view: { activeSession: runningSession },
      composer: { view: { doc: { nodes: [] } } },
      conversation: { availability: { submit: false, submitMode: 'queue' } }
    })
    expect(container.querySelector('[data-testid="composer-queue-submit"]')).toBeNull()
    expect(slot.querySelector(':scope > button')).toBe(queueSubmit)
    expect(queueSubmit.getAttribute('aria-label')).toBe('Cancel run')
  })

  it.each([
    { submit: false, submitMode: 'queue' as const },
    { submit: true, submitMode: 'send' as const }
  ])(
    'keeps Stop as the primary action when queue submission is unavailable: %j',
    (availability) => {
      const onQueueMessage = vi.fn()
      renderPanel({
        view: {
          activeSession: {
            ...idleSession,
            status: 'running',
            activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
          }
        },
        conversation: {
          availability,
          actions: { submit: { draft: routeDraftSubmit({ send: onQueueMessage }) } }
        }
      })
      expect(container.querySelector('[data-testid="composer-queue-submit"]')).toBeNull()
      const slot = container.querySelector('[data-testid="composer-running-control-slot"]')!
      expect(slot.querySelector(':scope > button')?.getAttribute('aria-label')).toBe('Cancel run')
      expect(onQueueMessage).not.toHaveBeenCalled()
    }
  )

  it.each(['Enter', 'click'] as const)(
    'shows unavailable Specialist guidance for a queued draft after %s',
    (trigger) => {
      const submit = vi.fn()
      renderPanel({
        view: {
          activeSession: {
            ...idleSession,
            specialistId: 'deleted-specialist',
            status: 'running',
            activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
          }
        },
        conversation: {
          availability: { submit: true, submitMode: 'queue' },
          actions: { submit: { draft: submit } }
        },
        composer: { view: { doc: docFromText('Keep this queued draft') } },
        specialist: { view: { specialist: { unavailable: true } } }
      })
      const send = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-queue-submit"]'
      )!
      expect(send.disabled).toBe(false)
      act(() => {
        if (trigger === 'click') send.click()
        else
          getComposerEditor().dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
          )
      })
      expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).not.toBeNull()
      expect(submit).not.toHaveBeenCalled()
      expect(getComposerEditor().textContent).toBe('Keep this queued draft')
    }
  )

  it.each(['completed', 'stopped'] as const)(
    'repeats queued Specialist guidance and preserves the draft after a %s run',
    async (outcome) => {
      vi.useFakeTimers()
      const submit = vi.fn()
      const cancel = vi.fn(async () => undefined)
      const panel = (running: boolean, unavailable = true): DeepPartial<PanelProps> => ({
        view: {
          activeSession: {
            ...idleSession,
            specialistId: 'literature',
            status: running ? 'running' : 'idle',
            activeRun: running ? { promptMessageId: 'msg-1', startedAt: 1 } : undefined
          }
        },
        conversation: {
          availability: { submit: true, submitMode: running ? 'queue' : 'send' },
          actions: { submit: { draft: submit }, cancel }
        },
        composer: { view: { doc: docFromText('Keep this queued draft') } },
        specialist: { view: { specialist: { unavailable } } }
      })
      const notice = (): Element | null =>
        document.querySelector('[data-testid="specialist-unavailable-notice"]')
      renderPanel(panel(true))
      const queue = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-queue-submit"]'
      )!
      act(() => queue.click())
      expect(notice()).not.toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(5000))
      act(() => {
        queue.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }))
        queue.click()
      })
      expect(notice()).toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(150))
      expect(notice()).not.toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(5999))
      expect(notice()).not.toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(1))
      expect(notice()).toBeNull()
      act(() => queue.click())
      expect(notice()).not.toBeNull()
      const options = container.querySelector<HTMLButtonElement>(
        '[data-testid="running-side-chat-menu-trigger"]'
      )!
      expect(options.disabled).toBe(false)
      if (outcome === 'stopped') {
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[aria-label="Cancel run"]')!.click()
        )
        expect(cancel).toHaveBeenCalledOnce()
      } else expect(cancel).not.toHaveBeenCalled()
      renderPanel(panel(false))
      expect(container.querySelector('[data-testid="composer-queue-submit"]')).toBeNull()
      expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
      if (outcome === 'stopped') {
        expect(notice()).toBeNull()
        act(() =>
          container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click()
        )
      }
      expect(
        document.querySelectorAll('[data-testid="specialist-unavailable-notice"]')
      ).toHaveLength(1)
      expect(submit).not.toHaveBeenCalled()
      expect(getComposerEditor().textContent).toBe('Keep this queued draft')
      renderPanel(panel(false, false))
      expect(notice()).toBeNull()
      expect(submit).not.toHaveBeenCalled()
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click())
      expect(submit).toHaveBeenCalledOnce()
    }
  )

  it('keeps the options menu enabled to stop with a draft when side chat is unavailable', () => {
    renderPanel({
      view: {
        activeSession: {
          ...idleSession,
          status: 'running',
          activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
        },
        sideChatDisabledReason: 'Side chat unavailable'
      },
      sideChat: { createDraft: undefined, retryHydration: undefined },
      conversation: { availability: { submit: true, submitMode: 'queue' } }
    })
    const menu = container.querySelector(
      '[data-testid="running-side-chat-menu-trigger"]'
    ) as HTMLButtonElement
    expect(menu.disabled).toBe(false)
  })

  it('keeps Send and branch-scoped Stop together after a timed Main turn settles', () => {
    const onCancelRun = vi.fn()
    const onStopSubagents = vi.fn()
    renderPanel({
      view: {
        activeSession: detachedChildSession
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          cancel: onCancelRun
        }
      },
      subagents: {
        stop: onStopSubagents
      }
    })

    expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="subagents-bar"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Running"]')).not.toBeNull()
    expect(container.textContent).not.toContain('1 subagent running')
    const stop = container.querySelector('[aria-label="Stop subagents"]') as HTMLButtonElement
    expect(stop).not.toBeNull()
    expect(
      [...container.querySelectorAll('[data-testid="tooltip-content"]')].some(
        (tooltip) => tooltip.textContent === 'Stop subagents'
      )
    ).toBe(true)

    act(() => stop.click())
    expect(onStopSubagents).toHaveBeenCalledOnce()
    expect(onCancelRun).not.toHaveBeenCalled()
  })

  it('preserves duplicate prevention, progress, and failure recovery for detached-only Stop', async () => {
    let rejectStop!: (error: Error) => void
    const onStopSubagents = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStop = reject
        })
    )
    renderPanel({
      view: {
        activeSession: detachedChildSession
      },
      conversation: {
        availability: {
          submit: true
        }
      },
      subagents: {
        stop: onStopSubagents
      }
    })

    const stop = container.querySelector('[aria-label="Stop subagents"]') as HTMLButtonElement
    act(() => {
      stop.click()
      stop.click()
    })
    expect(onStopSubagents).toHaveBeenCalledOnce()
    expect(stop.disabled).toBe(true)
    expect(stop.getAttribute('aria-label')).toBe('Stopping subagents')

    await act(async () => {
      rejectStop(new Error('detached cascade unavailable'))
      await Promise.resolve()
    })

    const retry = container.querySelector('[aria-label="Stop subagents"]') as HTMLButtonElement
    expect(retry.disabled).toBe(false)
    const stopAlert = container.querySelector(
      '[data-notice-operation="stop"] [role="status"]'
    ) as HTMLElement
    expect(stopAlert.textContent).toContain('Could not confirm that all subagents stopped.')
    expect(stopAlert.classList.contains('sr-only')).toBe(false)
    const graph = detachedChildSession.conversationGraph!
    renderPanel({
      view: {
        activeSession: {
          ...detachedChildSession,
          conversationGraph: {
            ...graph,
            frames: graph.frames.map((frame) =>
              frame.id === graph.rootFrameId ? { ...frame, activeBranchId: 'sibling' } : frame
            ),
            branches: [
              ...graph.branches,
              { id: 'sibling', agentFrameId: graph.rootFrameId, createdAt: 3, updatedAt: 3 }
            ]
          }
        }
      }
    })
    expect(container.querySelector('[data-notice-operation="stop"]')).toBeNull()
  })

  it('uses the same disabled gate for mouse and Enter while branch Stop is pending', () => {
    const onSendMessage = vi.fn()
    const onStopSubagents = vi.fn(() => new Promise<void>(() => undefined))
    renderPanel({
      view: {
        activeSession: detachedChildSession
      },
      conversation: {
        availability: {
          submit: true
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ send: onSendMessage })
          }
        }
      },
      subagents: {
        stop: onStopSubagents
      }
    })
    const stop = container.querySelector('[aria-label="Stop subagents"]') as HTMLButtonElement
    act(() => stop.click())

    const send = container.querySelector('[aria-label="Send message"]') as HTMLButtonElement
    expect(send.disabled).toBe(true)
    act(() => {
      send.click()
      getComposerEditor().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    expect(onSendMessage).not.toHaveBeenCalled()
  })

  it('shows cascade progress, prevents duplicate Stop, and restores the control after failure', async () => {
    const onQueueMessage = vi.fn()
    let rejectStop!: (error: Error) => void
    const onCancelRun = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStop = reject
        })
    )
    const runningSession: ChatSession = {
      ...detachedChildSession,
      status: 'running',
      activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
    }
    renderPanel({
      view: {
        activeSession: runningSession
      },
      conversation: {
        availability: {
          submit: true,
          submitMode: 'queue'
        },
        actions: {
          cancel: onCancelRun,
          submit: { draft: routeDraftSubmit({ send: onQueueMessage }) }
        }
      }
    })

    const queue = container.querySelector(
      '[data-testid="composer-queue-submit"]'
    ) as HTMLButtonElement
    const cancelButton = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    act(() => {
      cancelButton.click()
      cancelButton.click()
    })

    expect(onCancelRun).toHaveBeenCalledOnce()
    const stopping = container.querySelector(
      '[aria-label="Stopping run and subagents"]'
    ) as HTMLButtonElement
    expect(stopping.disabled).toBe(true)
    expect(container.querySelector('[data-testid="composer-queue-submit"]')).toBeNull()
    expect(queue.disabled).toBe(true)
    act(() => {
      queue.click()
      getComposerEditor().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      )
    })
    expect(onQueueMessage).not.toHaveBeenCalled()

    await act(async () => {
      rejectStop(new Error('cascade unavailable'))
      await Promise.resolve()
    })

    const retry = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    expect(retry.disabled).toBe(false)
    expect(queue.disabled).toBe(false)
    expect(container.textContent).toContain('cascade unavailable')
    renderPanel({
      view: {
        activeSession: {
          ...runningSession,
          status: 'idle',
          activeRun: undefined,
          resumeRecovery: { kind: 'resume-required', cause: 'cancelled', promptMessageId: 'msg-1' }
        }
      }
    })
    expect(container.querySelector('[data-notice-operation="stop"]')).toBeNull()
    expect(container.querySelector('[aria-label="Resume session"]')).not.toBeNull()
  })

  it('does not carry a pending Stop state or its failure into another Session', async () => {
    let rejectFirstStop!: (error: Error) => void
    const cancelFirstSession = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirstStop = reject
        })
    )
    const cancelSecondSession = vi.fn()
    const firstSession: ChatSession = {
      ...idleSession,
      id: 'session-a',
      title: 'Session A',
      status: 'running',
      activeRun: { promptMessageId: 'msg-a', startedAt: Date.now() }
    }
    const secondSession: ChatSession = {
      ...idleSession,
      id: 'session-b',
      title: 'Session B',
      status: 'running',
      activeRun: { promptMessageId: 'msg-b', startedAt: Date.now() }
    }

    renderPanel({
      view: { activeSession: firstSession },
      conversation: {
        availability: { submit: true, submitMode: 'queue' },
        actions: { cancel: cancelFirstSession }
      }
    })
    act(() => {
      const cancel = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
      cancel.click()
    })

    renderPanel({
      view: { activeSession: secondSession },
      conversation: {
        availability: { submit: true, submitMode: 'queue' },
        actions: { cancel: cancelSecondSession }
      }
    })

    const secondSessionCancel = container.querySelector(
      'section[data-session-id="session-b"] [aria-label="Cancel run"], ' +
        'section[data-session-id="session-b"] [aria-label="Stopping run and subagents"]'
    )
    const secondSessionQueue = container.querySelector(
      '[data-testid="composer-queue-submit"]'
    ) as HTMLButtonElement
    const secondSessionState = {
      cancelLabel: secondSessionCancel?.getAttribute('aria-label'),
      cancelDisabled: (secondSessionCancel as HTMLButtonElement | null)?.disabled,
      queueDisabled: secondSessionQueue.disabled,
      firstSessionErrorVisible: false
    }

    act(() => {
      secondSessionCancel?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(cancelSecondSession).toHaveBeenCalledOnce()

    await act(async () => {
      rejectFirstStop(new Error('Session A stop failed'))
      await Promise.resolve()
    })

    secondSessionState.firstSessionErrorVisible =
      container.textContent?.includes('Session A stop failed') ?? false
    expect(secondSessionState).toEqual({
      cancelLabel: 'Cancel run',
      cancelDisabled: false,
      queueDisabled: false,
      firstSessionErrorVisible: false
    })

    renderPanel({
      view: { activeSession: firstSession },
      conversation: {
        availability: { submit: true, submitMode: 'queue' },
        actions: { cancel: cancelFirstSession }
      }
    })
    expect(container.textContent).toContain('Session A stop failed')
  })

  it('keeps the split-send width while running so adjacent hover controls do not shift', () => {
    const runningSession: ChatSession = {
      ...idleSession,
      status: 'running',
      activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() }
    }
    renderPanel({
      view: {
        activeSession: runningSession
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          submit: {
            draft: routeDraftSubmit({ branch: vi.fn() })
          }
        }
      }
    })

    const slot = container.querySelector(
      '[data-testid="composer-running-control-slot"]'
    ) as HTMLDivElement
    expect(slot.className.split(' ')).toEqual(
      expect.arrayContaining(['w-16', 'justify-end', '[@media(pointer:coarse)]:mx-3'])
    )
    expect(slot.querySelector('[aria-label="Cancel run"]')).not.toBeNull()
  })

  it('cancel button during fix loop calls onCancelRun which unlocks the composer', () => {
    const onCancelRun = vi.fn()
    const runningLockedSession: ChatSession = {
      ...idleSession,
      status: 'running',
      activeRun: { promptMessageId: 'msg-1', startedAt: Date.now() },
      fixLoopActive: true
    }
    // When the fix loop is active and session is running, onCancelRun handles both
    // ACP cancel and fix loop abort (wired in WorkspacePage)
    renderPanel({
      view: {
        activeSession: runningLockedSession
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          cancel: onCancelRun
        }
      }
    })

    const cancelButton = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    expect(cancelButton).not.toBeNull()
    act(() => {
      cancelButton.click()
    })

    // The same cancel button is reused; the wiring to abort the loop happens in WorkspacePage
    expect(onCancelRun).toHaveBeenCalledTimes(1)
  })

  it('cancel button is visible during the reviewer-review sub-phase (fix loop active, main agent idle)', () => {
    const onCancelRun = vi.fn()
    // Reviewer-review sub-phase: the fix loop is active but the main agent is idle (the reviewer runs in
    // a separate ACP session, so the main session's status is not 'running'). The cancel affordance
    // must still be reachable so the user can abort the loop during this window.
    renderPanel({
      view: {
        activeSession: lockedSession
      },
      conversation: {
        availability: {
          submit: false
        },
        actions: {
          cancel: onCancelRun
        }
      }
    })

    const cancelButton = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    expect(cancelButton).not.toBeNull()
    // The send button is replaced by cancel while the loop is active — not merely disabled.
    expect(container.querySelector('[aria-label="Send message"]')).toBeNull()

    act(() => {
      cancelButton.click()
    })
    expect(onCancelRun).toHaveBeenCalledTimes(1)
  })
})

describe('ConversationPanel compacting state', () => {
  const compactingSession: ChatSession = {
    id: 'session-compacting',
    projectId: 'project-a',
    title: 'Compacting session',
    cwd: '/workspace',
    status: 'idle',
    compacting: true,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }

  it('shows a neutral compacting note and hides the overflow error during recovery', () => {
    const onCancelRun = vi.fn()
    // The raw overflow error is still present as a global actionError, but must be suppressed while the
    // session is compacting so the user sees the recovery affordance, not a dead-end.
    renderPanel({
      view: {
        activeSession: compactingSession,
        actionError: 'Internal error: Request too large (max 32MB).'
      },
      conversation: {
        actions: {
          cancel: onCancelRun
        }
      }
    })

    expect(container.textContent).toContain('Compacting conversation to fit the context limit')
    expect(container.textContent).not.toContain('Request too large')
    const cancelButton = container.querySelector('[aria-label="Cancel run"]') as HTMLButtonElement
    expect(cancelButton).not.toBeNull()
    act(() => cancelButton.click())
    expect(onCancelRun).toHaveBeenCalledOnce()
  })
})

describe('ConversationPanel notebook bar', () => {
  const session: ChatSession = {
    id: 'session-bar',
    projectId: 'project-a',
    title: 'Bar session',
    cwd: '/workspace',
    status: 'idle',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  const notebookReference = {
    notebookId: 'nb-1',
    sessionId: 'session-bar',
    projectId: 'proj',
    workspaceCwd: '/workspace',
    notebookSessionRoot: '/nb',
    dataRoot: '/data',
    runtimeRoot: '/rt',
    runJsonPath: '/run.json'
  }

  it('hides the notebook bar when there is no notebookReference and no running job', () => {
    mockHasRunningJobs = false
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined
      }
    })

    expect(container.querySelector('[aria-label="Open notebook"]')).toBeNull()
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).toBeNull()
  })

  it('does not render an empty task strip before a new session becomes active', () => {
    mockAllJobs = [{ job_id: 'job-from-previous-session', status: 'done', created_at: 1 }]

    renderPanel({ view: { activeSession: undefined } })

    expect(container.querySelector('div.min-h-9.shadow-card')).toBeNull()
  })

  it('keeps the Notebook chrome available when queued work exists before a notebook reference', () => {
    renderPanel({
      view: { activeSession: session },
      conversation: {
        queue: {
          items: [
            {
              id: 'queued-a',
              text: 'Analyze the next sample',
              attachmentCount: 0,
              phase: 'queued'
            }
          ]
        }
      }
    })

    const queueTrigger = container.querySelector('[data-testid="composer-queue-trigger"]')
    expect(queueTrigger).not.toBeNull()
    expect(queueTrigger?.parentElement?.classList.contains('min-h-[68px]')).toBe(true)
    expect(container.querySelector('[aria-label="Open notebook"]')).toBeNull()
  })

  it('shows only the Notebook button when notebookReference exists and no running job', () => {
    mockHasRunningJobs = false
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })

    expect(container.querySelector('[aria-label="Open notebook"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).toBeNull()
  })

  it('keeps the Notebook dock and editor usable when Specialist sending is blocked', () => {
    renderPanel({
      view: { activeSession: { ...session, specialistId: 'deleted-specialist' } },
      sessionTools: { notebookReference },
      conversation: { availability: { submit: true } },
      composer: { view: { doc: docFromText('Keep this draft') } },
      specialist: { view: { specialist: { unavailable: true } } }
    })

    expect(document.querySelector('[data-testid="specialist-unavailable-notice"]')).toBeNull()
    const notebookBar = container.querySelector('[aria-label="Open notebook"]')!.parentElement!
    expect(notebookBar.nextElementSibling?.contains(getComposerForm())).toBe(true)
    expect(getComposerEditor().getAttribute('contenteditable')).toBe('true')
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled
    ).toBe(false)
  })

  it('places the queue disclosure at the right edge of the Notebook bar', () => {
    renderPanel({
      view: { activeSession: session },
      sessionTools: { notebookReference },
      conversation: {
        queue: {
          items: [
            {
              id: 'queued-a',
              text: 'Analyze the next sample',
              attachmentCount: 0,
              phase: 'queued'
            }
          ]
        }
      }
    })

    const notebookBar = container.querySelector('[aria-label="Open notebook"]')?.parentElement
    const queueTrigger = container.querySelector('[data-testid="composer-queue-trigger"]')
    expect(queueTrigger?.parentElement).toBe(notebookBar)
    expect(notebookBar?.lastElementChild).toBe(queueTrigger)
    expect(getComposerForm().contains(queueTrigger)).toBe(false)

    act(() => (queueTrigger as HTMLButtonElement).click())
    expect(getComposerForm().querySelector('[data-testid="composer-queue-item"]')).not.toBeNull()
  })

  it('animates the notebook bar upward when it appears', () => {
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })

    const notebookBar = container.querySelector('[aria-label="Open notebook"]')?.parentElement

    expect(notebookBar?.className).toContain('motion-safe:animate-in')
    expect(notebookBar?.className).toContain('motion-safe:fade-in-0')
    expect(notebookBar?.className).toContain('motion-safe:slide-in-from-bottom-1')
  })

  it('shows a pointer cursor over the Notebook button', () => {
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })

    const notebookButton = container.querySelector('[aria-label="Open notebook"]')

    expect(notebookButton?.className).toContain('cursor-pointer')
  })

  it('shows only the job badge when there is no notebookReference but there are running jobs', () => {
    mockHasRunningJobs = true
    mockAllJobs = [{ job_id: 'job-1', status: 'running', created_at: Date.now() }]
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined
      }
    })

    expect(container.querySelector('[aria-label="Open notebook"]')).toBeNull()
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).not.toBeNull()
  })

  it('keeps the job-only bar compact and static', () => {
    mockAllJobs = [{ job_id: 'job-1', status: 'running', created_at: Date.now() }]
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined
      }
    })

    const jobBar = container.querySelector('[data-testid="background-tasks-chip"]')?.parentElement

    expect(jobBar?.classList.contains('min-h-9')).toBe(true)
    expect(jobBar?.classList.contains('bg-bg-000')).toBe(true)
    expect(jobBar?.classList.contains('motion-safe:animate-in')).toBe(false)
  })

  it('remounts the bar when a Notebook appears after jobs', () => {
    mockAllJobs = [{ job_id: 'job-1', status: 'running', created_at: Date.now() }]
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined
      }
    })
    const jobBar = container.querySelector('[data-testid="background-tasks-chip"]')?.parentElement

    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })
    const notebookBar = container.querySelector('[aria-label="Open notebook"]')?.parentElement

    expect(notebookBar).not.toBe(jobBar)
    expect(notebookBar?.classList.contains('motion-safe:animate-in')).toBe(true)
  })

  it('does not layer card shadows behind the composer border', () => {
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })

    const notebookBar = container.querySelector('[aria-label="Open notebook"]')?.parentElement
    const composerBackdrop = getComposerForm().previousElementSibling

    expect(notebookBar?.classList.contains('shadow-card')).toBe(false)
    expect(composerBackdrop?.classList.contains('shadow-card')).toBe(false)
  })

  it('shows both the Notebook button and the job badge when both are present', () => {
    mockHasRunningJobs = true
    mockAllJobs = [{ job_id: 'job-1', status: 'running', created_at: Date.now() }]
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: notebookReference
      }
    })

    expect(container.querySelector('[aria-label="Open notebook"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).not.toBeNull()
  })

  it('keeps the notebook bar visible when there are finished jobs but no running jobs', () => {
    mockHasRunningJobs = false
    mockAllJobs = [{ job_id: 'job-1', status: 'done', created_at: Date.now() }]
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined
      }
    })

    // The badge's parent is the shared notebook/job bar.
    const notebookBar = container.querySelector(
      '[data-testid="background-tasks-chip"]'
    )?.parentElement
    expect(notebookBar).not.toBeNull()
    // Badge should be visible even though no jobs are running
    expect(container.querySelector('[data-testid="background-tasks-chip"]')).not.toBeNull()
  })

  it('expands the background tasks ledger from the chip and opens the job list from View all jobs', () => {
    mockHasRunningJobs = true
    mockAllJobs = [{ job_id: 'job-1', status: 'running', created_at: Date.now() }]
    const handleOpenJobList = vi.fn()
    renderPanel({
      view: {
        activeSession: session
      },
      sessionTools: {
        notebookReference: undefined,
        openJobs: handleOpenJobList
      }
    })

    const chip = container.querySelector('[data-testid="background-tasks-chip"]')
    expect(chip).not.toBeNull()
    expect(container.querySelector('[data-testid="session-background-activity"]')).toBeNull()

    act(() => {
      ;(chip as HTMLElement).click()
    })

    const ledger = container.querySelector('[data-testid="session-background-activity"]')
    expect(ledger).not.toBeNull()

    const viewAll = [...(ledger?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'View all jobs'
    )
    expect(viewAll).toBeDefined()
    act(() => {
      viewAll?.click()
    })

    expect(handleOpenJobList).toHaveBeenCalledTimes(1)
    expect(handleOpenJobList).toHaveBeenCalledWith('session-bar')
  })
})

describe('ConversationPanel unified failure notices', () => {
  const errorSession: ChatSession = {
    id: 'session-err',
    projectId: 'project-a',
    title: 'Error session',
    cwd: '/workspace',
    status: 'error',
    error: 'Run failed: connection reset',
    failure: { category: 'internal', diagnostics: {} },
    messages: [],
    createdAt: 1,
    updatedAt: 2
  }
  const slot = (): HTMLElement | null =>
    container.querySelector('[data-testid="composer-notice-slot"]')
  const action = (id: string): HTMLButtonElement | null =>
    slot()?.querySelector(`[data-notice-action="${id}"]`) ?? null
  const dismiss = (): void =>
    act(() => slot()?.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]')?.click())

  it.each(['configuration', 'service', 'environment', 'input', 'internal'] as const)(
    'uses the category contract for %s regardless of opaque diagnostic prose',
    (category) => {
      renderPanel({
        view: {
          activeSession: {
            ...errorSession,
            failure: {
              category,
              diagnostics: { raw: 'Opaque detail', status: 503, requestId: 'request-example' }
            }
          }
        }
      })
      expect(slot()?.dataset.noticeCategory).toBe(category)
      expect(action('report') !== null).toBe(category === 'internal')
      expect(slot()?.textContent?.includes('Still need help? Report this error')).toBe(
        ['configuration', 'service', 'environment'].includes(category)
      )
      expect(slot()?.querySelector('pre')?.textContent).toContain('Opaque detail')
      expect(action('copy-error')).not.toBeNull()
    }
  )

  it('keeps the raw unknown tool outcome in details instead of the session status line', () => {
    const raw =
      'Built-in Agent tool outcome is unknown: mcp__open_science_literature__read_document (call-1)'
    renderPanel({
      view: {
        activeSession: {
          ...errorSession,
          error: raw,
          failure: {
            category: 'session',
            reason: 'session/tool-outcome-unknown',
            diagnostics: { raw }
          }
        }
      }
    })
    expect(slot()?.querySelector('[role="status"]')?.textContent).not.toContain(raw)
    expect(slot()?.querySelector('[role="status"]')?.textContent).toContain(
      'Check the interrupted tool result'
    )
  })

  it('dismisses only the current failure and retains that choice through unrelated updates', () => {
    renderPanel({
      view: { activeSession: errorSession, actionError: 'An independent operation failed' }
    })
    expect(slot()?.textContent).toContain(errorSession.error)
    expect(slot()?.textContent).toContain('1 more notice')
    dismiss()
    expect(slot()?.textContent).toContain('An independent operation failed')
    renderPanel({
      view: {
        activeSession: { ...errorSession, updatedAt: 99 },
        actionError: 'An independent operation failed'
      }
    })
    expect(slot()?.textContent).not.toContain(errorSession.error)
    dismiss()
    expect(slot()).toBeNull()
    renderPanel({
      view: { activeSession: { ...errorSession, status: 'running', error: undefined } }
    })
    renderPanel({ view: { activeSession: errorSession } })
    expect(slot()?.textContent).toContain(errorSession.error)
  })

  it('keeps dismissal scoped to the session', () => {
    renderPanel({ view: { activeSession: errorSession } })
    dismiss()
    renderPanel({ view: { activeSession: { ...errorSession, id: 'other-session' } } })
    expect(slot()?.textContent).toContain(errorSession.error)
  })

  it.each(['composer', 'resume', 'legacy', 'turn'] as const)(
    'opens settings for a classified %s authentication failure without changing the draft',
    (surface) => {
      const openSettingsToPanel = vi.fn()
      const changeDoc = vi.fn()
      useSettingsStore.setState({ openSettingsToPanel })
      const failure = {
        category: 'configuration' as const,
        reason: 'configuration/auth-failed' as const,
        diagnostics: { raw: 'Authentication required' }
      }
      const activeSession: ChatSession = {
        ...errorSession,
        status: surface === 'legacy' ? 'error' : 'idle',
        error: surface === 'legacy' ? 'Authentication required' : undefined,
        failure,
        messages:
          surface === 'turn'
            ? [
                {
                  ...planOriginMessages()[0],
                  turnOutcome: { kind: 'failed', settledAt: 2, failure }
                }
              ]
            : []
      }
      const before = structuredClone(activeSession)
      renderPanel({
        view: {
          activeSession,
          actionError: surface === 'resume' ? 'Authentication required' : null
        },
        composer: {
          view: {
            error: surface === 'composer' ? 'Authentication required' : null,
            doc: docFromText('Keep my draft')
          },
          actions: { changeDoc }
        }
      })
      expect(slot()?.dataset.noticeCategory).toBe('configuration')
      act(() => action('open-provider-settings')?.click())
      expect(openSettingsToPanel).toHaveBeenCalledWith('model')
      expect(changeDoc).not.toHaveBeenCalled()
      expect(activeSession).toEqual(before)
    }
  )

  it('folds an independent failed turn below blocking authentication and preserves its report', () => {
    renderPanel({
      view: {
        activeSession: errorSession,
        authenticationRecovery: { required: true, openSettings: vi.fn() }
      }
    })
    expect(slot()?.dataset.noticeCategory).toBe('configuration')
    expect(action('report')).toBeNull()
    selectAdditionalNotice()
    expect(slot()?.dataset.noticeCategory).toBe('internal')
    expect(action('report')).not.toBeNull()
  })

  it('opens Model settings from a localized image annotation failure without clearing the draft', async () => {
    const { i18next } = await import('../../i18n')
    try {
      await act(async () => i18next.changeLanguage('zh-Hans'))
      const error = i18next.t(
        "The selected model doesn't support images. Configure a Vision model in Settings > Model to enable image support."
      )
      const openSettingsToPanel = vi.fn()
      useSettingsStore.setState({ openSettingsToPanel })
      renderPanel({
        view: { actionError: error },
        composer: {
          view: {
            error,
            errorFailure: {
              category: 'configuration',
              reason: 'configuration/vision-model',
              diagnostics: {}
            },
            doc: docFromText('Keep my annotation draft')
          }
        }
      })
      const settings = action('open-provider-settings')
      expect(settings?.textContent).toContain(i18next.t('Model settings'))
      act(() => settings!.click())
      expect(openSettingsToPanel).toHaveBeenCalledWith('model')
      expect(getComposerEditor().textContent).toBe('Keep my annotation draft')
    } finally {
      await act(async () => i18next.changeLanguage('en'))
    }
  })

  it.each([
    ['configuration/vision-model', 'open-provider-settings', 'model'],
    ['configuration/agent-runtime-unavailable', 'open-agent-settings', 'agent'],
    ['configuration/codex-cli', 'open-agent-settings', 'agent'],
    ['configuration/codex-adapter', 'open-agent-settings', 'agent'],
    ['configuration/claude-cli', 'open-agent-settings', 'agent']
  ] as const)('routes %s to its existing settings entry', (reason, button, panel) => {
    const openSettingsToPanel = vi.fn()
    useSettingsStore.setState({ openSettingsToPanel })
    renderPanel({
      view: {
        activeSession: {
          ...errorSession,
          failure: { category: 'configuration', reason, diagnostics: {} }
        }
      }
    })
    act(() => action(button)?.click())
    expect(openSettingsToPanel).toHaveBeenCalledWith(panel)
    expect(action('report')).toBeNull()
  })

  it('routes a Team model configuration failure to the Team settings panel', () => {
    const openSettingsToPanel = vi.fn()
    useSettingsStore.setState({
      openSettingsToPanel,
      providers: [
        {
          id: 'builtin-lab',
          type: 'lab',
          name: 'team',
          models: ['team:research-default'],
          supportsImageInput: false,
          hasKey: false,
          needsKey: false,
          lastValidatedAt: 10
        }
      ]
    })
    renderPanel({
      view: {
        activeSession: {
          ...errorSession,
          failure: {
            category: 'configuration',
            reason: 'configuration/model-unavailable',
            diagnostics: {}
          }
        }
      },
      agentControls: {
        modelConfiguration: {
          providerId: 'builtin-lab',
          model: 'team:research-default',
          reasoningEffort: 'default'
        }
      }
    })
    act(() => action('open-provider-settings')?.click())
    expect(openSettingsToPanel).toHaveBeenCalledWith('team')
  })

  it('keeps sending blocked until Notebook stop is confirmed after an empty monitor read', async () => {
    const processId = 'original-shell'
    const notebookCleanupId = 'original-file-cleanup'
    const getProcessMonitor = vi.fn().mockResolvedValue({ instances: [] })
    const terminateMonitoredProcess = vi.fn().mockRejectedValue(new Error('Target unavailable'))
    window.api.notebook.getProcessMonitor = getProcessMonitor
    window.api.notebook.terminateMonitoredProcess = terminateMonitoredProcess
    const activeSession: ChatSession = {
      ...errorSession,
      projectId: 'project-1',
      messages: [
        {
          ...planOriginMessages()[0],
          turnOutcome: {
            kind: 'failed',
            settledAt: 2,
            failure: {
              category: 'environment',
              reason: 'environment/notebook-stop',
              diagnostics: { code: 'notebook-stop-files', requestId: processId, notebookCleanupId }
            }
          }
        }
      ]
    }
    await act(async () => {
      renderPanel({
        view: { activeSession },
        conversation: { availability: { submit: true } },
        composer: { view: { doc: docFromText('Keep unsent draft') } }
      })
    })
    const send = (): HTMLButtonElement =>
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!
    const retryStop = (): HTMLButtonElement =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Retry stop'
      )!
    expect(getProcessMonitor).toHaveBeenCalledWith({
      sourceIds: [processId, notebookCleanupId],
      stopScope: { projectId: activeSession.projectId, sessionId: activeSession.id }
    })
    expect(send().disabled).toBe(true)
    await act(async () => retryStop().click())
    expect(terminateMonitoredProcess).toHaveBeenCalledWith({
      id: processId,
      notebookCleanupId,
      projectId: activeSession.projectId,
      sessionId: activeSession.id
    })
    expect(send().disabled).toBe(true)

    terminateMonitoredProcess.mockResolvedValueOnce(undefined)
    await act(async () => retryStop().click())
    expect(send().disabled).toBe(false)
    expect(getComposerEditor().textContent).toBe('Keep unsent draft')
  })

  it('retries a failed prompt through the recovery owner and preserves the draft and attachments', async () => {
    const revise = vi.fn().mockResolvedValue({ ok: true, disposition: 'sent' })
    const resume = vi.fn()
    const retry = vi.fn().mockResolvedValue(undefined)
    const changeDoc = vi.fn(),
      removeAttachment = vi.fn()
    const attachment = {
      id: 'retained-file',
      sessionId: 'session-err',
      originalName: 'cohort.csv',
      name: 'cohort.csv',
      path: '/cohort.csv',
      size: 23,
      mimeType: 'text/csv'
    }
    const prompt = {
      ...planOriginMessages()[0],
      content: 'Retry this prompt',
      turnOutcome: {
        kind: 'failed' as const,
        settledAt: 2,
        failure: { category: 'service' as const, diagnostics: { status: 429 } }
      }
    }
    renderPanel({
      view: { activeSession: { ...errorSession, messages: [prompt] } },
      composer: {
        view: { doc: docFromText('Keep unsent draft'), attachments: [attachment] },
        actions: { changeDoc, removeAttachment }
      },
      conversation: {
        availability: { revise: false, resume: true },
        actions: { revise, resume, retry }
      }
    })
    await act(async () => action('retry')?.click())
    expect(retry).toHaveBeenCalledExactlyOnceWith(prompt.id)
    expect(revise).not.toHaveBeenCalled()
    expect(changeDoc).not.toHaveBeenCalled()
    expect(removeAttachment).not.toHaveBeenCalled()
    expect(container.textContent).toContain('cohort.csv')
    expect(resume).not.toHaveBeenCalled()
    expect(getComposerEditor().textContent).toBe('Keep unsent draft')
  })

  it('keeps authentication-gated drafts editable while blocking mouse and keyboard sends', () => {
    const submit = vi.fn(),
      changeDoc = vi.fn()
    renderPanel({
      view: {
        activeSession: { ...errorSession, status: 'idle', error: undefined },
        authenticationRecovery: { required: true, openSettings: vi.fn() },
        canEditDraft: true
      },
      composer: {
        view: { doc: docFromText('Keep editing during sign-in') },
        actions: { changeDoc }
      },
      conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } }
    })
    const form = getComposerForm()
    expect(form.hasAttribute('inert')).toBe(false)
    expect(form.getAttribute('aria-hidden')).not.toBe('true')
    expect(form.classList.contains('invisible')).toBe(false)
    const editor = getComposerEditor()
    expect(editor.getAttribute('contenteditable')).toBe('true')
    expect(editor.textContent).toBe('Keep editing during sign-in')
    const send = container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!
    expect(send.disabled).toBe(true)
    act(() => {
      send.click()
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(submit).not.toHaveBeenCalled()
    expect(changeDoc).not.toHaveBeenCalled()
  })

  it('does not offer prompt Retry when the recovery command capability is missing', () => {
    const revise = vi.fn()
    renderPanel({
      view: {
        activeSession: {
          ...errorSession,
          messages: [
            {
              ...planOriginMessages()[0],
              turnOutcome: {
                kind: 'failed',
                settledAt: 2,
                failure: { category: 'service', diagnostics: {} }
              }
            }
          ]
        }
      },
      conversation: { actions: { revise, retry: undefined } }
    })
    expect(action('retry')).toBeNull()
    expect(revise).not.toHaveBeenCalled()
  })

  it('keeps failed recovery available after rejection without editing or accepting the unsent draft', async () => {
    const retry = vi.fn().mockRejectedValue(new Error('Recovery attempt failed'))
    const revise = vi.fn(),
      changeDoc = vi.fn()
    const prompt = {
      ...planOriginMessages()[0],
      turnOutcome: {
        kind: 'failed' as const,
        settledAt: 2,
        failure: { category: 'service' as const, diagnostics: {} }
      }
    }
    renderPanel({
      view: { activeSession: { ...errorSession, messages: [prompt] } },
      composer: { view: { doc: docFromText('Still not delivered') }, actions: { changeDoc } },
      conversation: { actions: { retry, revise } }
    })
    await act(async () => action('retry')?.click())
    expect(retry).toHaveBeenCalledExactlyOnceWith(prompt.id)
    expect(action('retry')?.disabled).toBe(false)
    expect(slot()?.textContent).toContain('The action could not be completed.')
    expect(getComposerEditor().textContent).toBe('Still not delivered')
    expect(changeDoc).not.toHaveBeenCalled()
    expect(revise).not.toHaveBeenCalled()
  })

  it('keeps an older failed publication in the transcript and retries only saving', async () => {
    const request = vi.fn(),
      retry = vi.fn(),
      revise = vi.fn()
    const olderPrompt = {
      ...planOriginMessages()[0],
      id: 'save-results',
      turnOutcome: {
        kind: 'failed' as const,
        settledAt: 2,
        error: 'EACCES while saving completed results',
        failure: {
          category: 'environment' as const,
          reason: 'environment/filesystem' as const,
          diagnostics: { raw: 'EACCES while saving completed results' }
        },
        recovery: 'retry-artifact-publication' as const
      }
    }
    const laterPrompt = {
      ...planOriginMessages()[0],
      id: 'new-instruction',
      content: 'Explain the findings',
      createdAt: 3,
      turnOutcome: { kind: 'completed' as const, settledAt: 4 }
    }
    const activeSession = {
      ...errorSession,
      status: 'idle' as const,
      error: undefined,
      messages: [olderPrompt, laterPrompt]
    }
    const original = structuredClone(activeSession)
    renderPanel({
      view: { activeSession },
      conversation: { actions: { retry, revise } },
      workflows: { artifactFinalization: { request } }
    })
    const historical = container.querySelector<HTMLDetailsElement>(
      '[data-slot="historical-turn-outcome"][data-prompt-message-id="save-results"]'
    )
    expect(historical?.open).toBe(false)
    const notices = [...container.querySelectorAll('[data-testid="composer-notice-slot"]')]
    expect(notices).toEqual([historical?.querySelector('[data-testid="composer-notice-slot"]')])
    act(() => historical?.querySelector('summary')?.click())
    expect(historical?.open).toBe(true)
    await act(async () =>
      historical?.querySelector<HTMLButtonElement>('[data-notice-action="retry"]')?.click()
    )
    expect(request).toHaveBeenCalledExactlyOnceWith(activeSession.id, 'save-results')
    expect(retry).not.toHaveBeenCalled()
    expect(revise).not.toHaveBeenCalled()
    expect(activeSession).toEqual(original)
  })

  it('routes a legacy failure with a recorded prompt through the synthesized recovery target', async () => {
    const resume = vi.fn().mockResolvedValue(undefined),
      retry = vi.fn(),
      revise = vi.fn()
    renderPanel({
      view: { activeSession: { ...errorSession, messages: planOriginMessages() } },
      conversation: { availability: { resume: true }, actions: { resume, retry, revise } }
    })
    expect(action('retry')?.disabled).toBe(false)
    await act(async () => action('retry')?.click())
    expect(retry).toHaveBeenCalledExactlyOnceWith('plan-origin')
    expect(resume).not.toHaveBeenCalled()
    expect(revise).not.toHaveBeenCalled()
  })

  it('deduplicates the same composer and operation error', () => {
    renderPanel({
      view: { actionError: 'This annotation could not be added.' },
      composer: { view: { error: 'This annotation could not be added.' } }
    })
    expect(container.querySelectorAll('[data-testid="composer-notice-slot"]')).toHaveLength(1)
    expect(slot()?.textContent).not.toContain('more notice')
    expect(slot()?.querySelector('pre')?.textContent).toContain(
      'This annotation could not be added.'
    )
  })

  it.each([undefined, '   '])(
    'reports a fallback when a failed run has no usable diagnostic (%s)',
    async (error) => {
      renderPanel({ view: { activeSession: { ...errorSession, error } } })
      await act(async () => action('report')?.click())
      const details = document.body.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Error details"]'
      )
      expect(details?.value).toContain('The run failed with no error message.')
      expect(details?.value).toContain('An unexpected application error occurred')
    }
  )

  it('keeps session recovery non-dismissible while folded operation diagnostics remain accessible', () => {
    const resume = vi.fn().mockResolvedValue(undefined)
    const activeSession = {
      ...errorSession,
      resumeRecovery: { kind: 'resume-required' as const, cause: 'connection-lost' as const }
    }
    renderPanel({
      view: { activeSession, actionError: 'Resume preparation could not be saved.' },
      conversation: { actions: { resume } }
    })
    expect(slot()?.dataset.noticeCategory).toBe('session')
    expect(slot()?.querySelector('[aria-label="Dismiss error"]')).toBeNull()
    expect(action('resume')?.disabled).toBe(false)
    selectAdditionalNotice()
    expect(slot()?.textContent).toContain('Resume preparation could not be saved.')
    dismiss()
    expect(slot()?.dataset.noticeCategory).toBe('session')
  })

  it('preserves provider interruption details while resuming the existing session', async () => {
    const resume = vi.fn().mockResolvedValue(undefined)
    const revise = vi.fn()
    const failure = {
      category: 'service' as const,
      reason: 'service/response-interrupted' as const,
      diagnostics: {
        protocol: 'chat-completions' as const,
        phase: 'stream',
        requestId: 'cut-stream',
        provider: 'Example Provider',
        model: 'example-model'
      }
    }
    renderPanel({
      view: {
        activeSession: {
          ...errorSession,
          status: 'idle',
          failure,
          resumeRecovery: { kind: 'resume-required', cause: 'connection-lost' },
          messages: [
            {
              ...planOriginMessages()[0],
              turnOutcome: {
                kind: 'interrupted',
                settledAt: 2,
                cause: 'connection-lost',
                recovery: 'resume',
                failure
              }
            }
          ]
        }
      },
      conversation: { actions: { resume, revise } }
    })
    expect(slot()?.textContent).toContain('The model response was interrupted')
    expect(slot()?.textContent).toContain('This turn was interrupted. Resume to continue.')
    const summary = slot()?.querySelector('details > summary')
    expect(summary?.textContent).toContain('provider: Example Provider')
    expect(summary?.textContent).toContain('model: example-model')
    expect(slot()?.querySelector('pre')?.textContent).toContain('cut-stream')
    expect(slot()?.querySelector('[aria-label="Dismiss error"]')).toBeNull()
    expect(action('retry')).toBeNull()
    await act(async () => action('resume')?.click())
    expect(resume).toHaveBeenCalledOnce()
    expect(revise).not.toHaveBeenCalled()
  })

  it('checks the exact send receipt without resending and only offers send after its rollback', async () => {
    const activeSession = { ...errorSession, status: 'idle' as const, error: undefined }
    const check = {
      id: 'prepare-one',
      projectId: activeSession.projectId,
      sessionId: 'durable-id',
      promptMessageId: 'question',
      previousAdmissionIds: new Set(['earlier-run'])
    }
    const message = 'Lost write receipt'
    const send = vi.fn()
    const loadOne = vi.fn().mockResolvedValue({
      id: check.sessionId,
      projectId: check.projectId,
      runtimeSessionAdmissions: [
        { executionId: 'earlier-run', promptMessageId: check.promptMessageId }
      ]
    })
    window.api.sessions = { ...window.api.sessions, loadOne }
    act(() =>
      reportWorkspaceOperationError(activeSession.id, message, {
        sendCheck: check,
        rawError: { code: 'payload-write-unconfirmed', message }
      })
    )
    renderPanel({
      view: { activeSession, actionError: message },
      composer: { view: { doc: docFromText('My question') } },
      conversation: {
        actions: { submit: { draft: routeDraftSubmit({ send }) } },
        availability: { submit: true }
      }
    })
    expect(slot()).toBeNull()
    await act(async () => {})
    expect(slot()?.dataset.alertLevel).toBe('warning')
    expect(loadOne).toHaveBeenCalledExactlyOnceWith({
      projectId: check.projectId,
      sessionId: check.sessionId
    })
    expect(slot()?.querySelector('details summary')?.textContent).not.toContain('payload-')
    expect(action('send-again')).toBeNull()
    await act(async () => action('check-send')!.click())
    expect(loadOne).toHaveBeenCalledTimes(2)
    expect(send).not.toHaveBeenCalled()
    act(() => confirmWorkspaceSendRollback('different-preparation'))
    expect(action('send-again')).toBeNull()
    act(() => confirmWorkspaceSendRollback(check.id))
    expect(action('check-send')).toBeNull()
    expect(action('send-again')?.disabled).toBe(false)
    await act(async () => action('send-again')!.click())
    expect(send).toHaveBeenCalledOnce()
    act(() => clearWorkspaceOperationError(activeSession.id))
  })

  it.each([false, true])(
    'silently confirms delivery and opens only a pending placeholder (pending=%s)',
    async (pending) => {
      const openSession = vi.fn()
      const activeSession = {
        ...errorSession,
        status: 'idle' as const,
        error: undefined,
        isPending: pending
      }
      const message = 'Lost write receipt'
      const check = {
        id: 'prepare-two',
        projectId: activeSession.projectId,
        sessionId: pending ? 'confirmed-session' : activeSession.id,
        promptMessageId: 'question-two',
        previousAdmissionIds: new Set<string>()
      }
      const loadOne = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({
          id: check.sessionId,
          projectId: check.projectId,
          runtimeSessionAdmissions: [
            { executionId: 'new-run', promptMessageId: check.promptMessageId }
          ]
        })
      window.api.sessions = { ...window.api.sessions, loadOne }
      act(() =>
        reportWorkspaceOperationError(activeSession.id, message, {
          sendCheck: check,
          rawError: { code: 'desktop-runtime-disconnected', message }
        })
      )
      renderPanel({ view: { activeSession, actionError: message }, sessionTools: { openSession } })
      await act(async () => {})
      expect(action('check-send')).not.toBeNull()
      await act(async () => action('check-send')!.click())
      expect(slot()).toBeNull()
      expect(container.textContent).not.toContain('Message received')
      if (pending) expect(openSession).toHaveBeenCalledExactlyOnceWith(check.sessionId)
      else expect(openSession).not.toHaveBeenCalled()
      act(() => clearWorkspaceOperationError(activeSession.id))
    }
  )

  it('keeps the draft and directs unavailable account models to the conversation picker', () => {
    const activeSession = { ...errorSession, status: 'idle' as const, error: undefined }
    const message =
      'ApplicationCommandError: The selected model "hy4-preview" is not available for this account.'
    act(() =>
      reportWorkspaceOperationError(activeSession.id, message, {
        providerTarget: { providerId: 'codebuddy', model: 'hy4-preview' }
      })
    )
    renderPanel({
      view: { activeSession, actionError: message },
      composer: { view: { doc: docFromText('123') } }
    })
    expect(slot()?.textContent).toContain(
      "Choose an available model in this conversation's model picker, then try again."
    )
    expect(action('report')).toBeNull()
    expect(action('export-diagnostics')).toBeNull()
    expect(slot()?.querySelector('pre')?.textContent).toContain(message)
    expect(getComposerEditor().textContent).toBe('123')
    act(() => clearWorkspaceOperationError(activeSession.id))
  })

  it('directs resume failures for a missing saved provider to the conversation model picker', () => {
    const activeSession = { ...errorSession, status: 'idle' as const, error: undefined }
    const raw = new Error(
      `Error invoking remote method 'acp:resume-session': ApplicationCommandError: ${EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE}`
    )
    const message = getResumeFailureMessage(raw)
    expect(message).toBe(EXPLICIT_MODEL_PROVIDER_UNAVAILABLE_MESSAGE)

    act(() =>
      reportWorkspaceOperationError(activeSession.id, message, {
        operation: 'resume',
        rawError: raw
      })
    )
    renderPanel({ view: { activeSession, actionError: message } })

    expect(slot()?.querySelector('h2')?.textContent).toBe('Session model unavailable')
    expect(slot()?.textContent).toContain(
      "Choose an available model in this conversation's model picker, then try again."
    )
    expect(action('open-provider-settings')).toBeNull()
    expect(action('retry')).toBeNull()
    expect(slot()?.querySelector('pre')?.textContent).toContain(raw.message)
    act(() => clearWorkspaceOperationError(activeSession.id))
  })

  it.each([
    {
      transport: 'auto',
      actionId: 'restore-codex-transport',
      mode: 'restore-transport',
      title: 'This conversation uses a different connection mode'
    },
    {
      transport: undefined,
      actionId: 'continue-with-current-setup',
      mode: 'continue-with-current-setup',
      title: 'This conversation uses a different setup'
    }
  ] as const)(
    'offers the matching recovery and keeps the draft ($mode)',
    async ({ transport, actionId, mode, title }) => {
      const activeSession = { ...errorSession, status: 'idle' as const, error: undefined }
      const recoverCodexSession = vi.fn(async () => undefined)
      const rawError = {
        code: 'CODEX_SESSION_PROVIDER_MISMATCH',
        message: 'Internal error for open-science-chatgpt-https',
        parameters: {
          savedProvider: 'openai',
          currentProvider: transport ? 'open-science-chatgpt-https' : 'imported',
          ...(transport ? { recoverableTransport: transport } : {})
        }
      }
      act(() => reportWorkspaceOperationError(activeSession.id, title, { rawError }))
      renderPanel({
        view: { activeSession, actionError: title },
        composer: { view: { doc: docFromText('Keep the draft') } },
        conversation: { actions: { recoverCodexSession } }
      })

      expect(slot()?.querySelector('h2')?.textContent).toBe(title)
      expect(slot()?.querySelector('h2')?.textContent).not.toContain('provider')
      expect(slot()?.querySelector('summary')?.textContent).toBe('Details')
      expect(slot()?.querySelector('details pre')?.textContent).toContain(
        'CODEX_SESSION_PROVIDER_MISMATCH'
      )
      if (!transport) expect(slot()?.textContent).toContain('will send your chat history')
      expect(action(actionId)).not.toBeNull()
      await act(async () => action(actionId)?.click())
      expect(recoverCodexSession).toHaveBeenCalledWith(mode)
      expect(getComposerEditor().textContent).toBe('Keep the draft')
      act(() => clearWorkspaceOperationError(activeSession.id))
    }
  )

  it.each([false, true])(
    'keeps full operation diagnostics, copy retry and optional export (%s)',
    async (canExport) => {
      const raw = new Error('Resume transport rejected a request')
      const message = 'Agent session resume failed: Unknown error'
      const activeSession = { ...errorSession, status: 'idle' as const, error: undefined }
      const exportDiagnostics = vi.fn()
      const writeText = vi
        .fn()
        .mockRejectedValueOnce(new Error('Clipboard unavailable'))
        .mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      act(() =>
        reportWorkspaceOperationError(activeSession.id, message, {
          operation: 'resume',
          rawError: raw
        })
      )
      renderPanel({
        view: { activeSession, actionError: message },
        sessionTools: { exportDiagnostics: canExport ? exportDiagnostics : undefined }
      })
      expect(slot()?.querySelector('pre')?.textContent).toContain(raw.stack)
      await act(async () => action('copy-error')?.click())
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining(raw.stack!))
      expect(slot()?.textContent).toContain(
        'The action could not be completed. See details and try again.'
      )
      await act(async () => action('copy-error')?.click())
      expect(writeText).toHaveBeenCalledTimes(2)
      expect(slot()?.textContent).not.toContain(
        'The action could not be completed. See details and try again.'
      )
      expect(action('export-diagnostics') !== null).toBe(canExport)
      if (canExport) {
        act(() => action('export-diagnostics')?.click())
        expect(exportDiagnostics).toHaveBeenCalledWith(activeSession)
      }
      renderPanel({
        view: { activeSession: { ...activeSession, id: 'different-session' }, actionError: message }
      })
      expect(slot()?.querySelector('pre')?.textContent).not.toContain(raw.stack)
      act(() => clearWorkspaceOperationError(activeSession.id))
    }
  )
})

it.each(['legacy', 'turn'] as const)(
  'keeps an imported %s failure out of the live error area',
  async (surface) => {
    const response =
      'stream disconnected before completion: Transport error: network error: error decoding response body'
    const error = 'Internal error: ' + response
    const activeSession: ChatSession = {
      id: 'imported-session',
      projectId: 'project-a',
      title: 'Imported research',
      cwd: '',
      status: surface === 'legacy' ? 'error' : 'idle',
      error,
      messages:
        surface === 'turn'
          ? [
              {
                id: 'imported-prompt',
                role: 'user',
                content: 'Research request',
                status: 'complete',
                eventIds: [],
                createdAt: 1,
                updatedAt: 1,
                turnOutcome: { kind: 'failed', settledAt: 2, error }
              }
            ]
          : [],
      createdAt: 1,
      updatedAt: 2,
      packageOrigin: {
        importId: 'import-operation',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 3,
        manifestChecksum: 'a'.repeat(64)
      }
    }
    const original = structuredClone(activeSession)
    vi.stubGlobal('api', { ...window.api, packageAttachments: { list: async () => [] } })
    await act(async () => renderPanel({ view: { activeSession } }))
    const liveAlerts = (): Element[] =>
      [...container.querySelectorAll('[data-testid="composer-notice-slot"]')].filter(
        (alert) => !alert.closest('[data-slot="historical-turn-outcome"]')
      )
    expect(liveAlerts()).toEqual([])
    const history = container.querySelector<HTMLDetailsElement>(
      '[data-slot="historical-turn-outcome"]'
    )
    if (surface === 'turn') {
      expect(history?.open).toBe(false)
      expect(history?.querySelector('pre')?.textContent).toBe('Info: ' + response)
      expect(history?.textContent).not.toContain('Internal error:')
      act(() => history?.querySelector('summary')?.click())
      expect(history?.open).toBe(true)
    } else {
      expect(history).toBeNull()
      expect(container.textContent).not.toContain(error)
    }
    expect(activeSession).toEqual(original)

    renderPanel({ view: { activeSession, actionError: 'Could not fork session' } })
    expect(
      liveAlerts()
        .map((alert) => alert.textContent)
        .join(' ')
    ).toContain('Could not fork session')
    expect(
      liveAlerts()
        .map((alert) => alert.textContent)
        .join(' ')
    ).not.toContain(error)
  }
)

it('keeps the imported conversation read-only and opens its source guide', async () => {
  const activeSession: ChatSession = {
    id: 'import-session',
    projectId: 'project-a',
    title: 'Imported research',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
    packageOrigin: {
      importId: 'import-operation',
      sourceProjectId: 'source-project',
      sourceSessionId: 'source-session',
      importedAt: 1,
      manifestChecksum: 'a'.repeat(64)
    }
  }
  renderPanel({
    view: { activeSession: { ...activeSession, contentLoaded: false, packageOrigin: undefined } }
  })
  expect(container.querySelector('[data-testid="session-switch-skeleton"]')).not.toBeNull()
  expect(
    container.querySelector('[data-testid="conversation-composer-dock"]')?.childElementCount
  ).toBe(0)
  vi.stubGlobal('api', {
    ...window.api,
    packageAttachments: {
      list: async () => [
        {
          readOnly: true,
          index: {
            projectId: activeSession.projectId,
            sessionId: activeSession.id,
            files: [],
            resourceReferences: [{ kind: 'skill', id: 'analysis', name: 'Analysis' }]
          }
        }
      ]
    }
  })
  await act(async () => renderPanel({ view: { activeSession } }))
  const history = container.querySelector('[aria-label="Imported research history"]')!
  expect(history.textContent).not.toContain('Fork to continue')
  expect(history.textContent).not.toContain('View replay')
  expect(
    container.querySelector('[data-testid="ordinary-composer-form"]')?.hasAttribute('inert') ?? true
  ).toBe(true)
  await act(async () => history.querySelector('button')!.click())
  expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
    expect.objectContaining({
      toolKind: 'package-guide',
      projectId: activeSession.projectId,
      sessionId: activeSession.id
    })
  )
})

it('shows the branch source chat number and opens that source session', () => {
  const source: ChatSession = {
    id: 'branch-source',
    projectId: 'default',
    number: 42,
    title: 'Source',
    cwd: '',
    status: 'idle',
    messages: [],
    createdAt: 1,
    updatedAt: 1
  }
  useSessionStore.setState({ sessions: [source] })
  const openSession = vi.fn()
  renderPanel({
    view: {
      activeSession: {
        ...source,
        id: 'branch-child',
        number: 43,
        branchSource: { sessionId: source.id, headMessageId: 'answer' }
      }
    },
    sessionTools: { openSession }
  })
  const sourceLink = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Continued from chat #42'
  )
  expect(sourceLink).toBeDefined()
  act(() => sourceLink!.click())
  expect(openSession).toHaveBeenCalledWith('branch-source')
})

it.each(['question', 'delegated question', 'plan', 'permission', 'delegated permission'] as const)(
  'does not reactivate an imported historical %s',
  async (kind) => {
    window.api.researchVideo = {
      start: vi.fn(),
      status: vi.fn().mockResolvedValue({})
    } as unknown as typeof window.api.researchVideo
    const activeSession: ChatSession = {
      ...delegatedQuestionSession(),
      packageOrigin: {
        importId: 'import-operation',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 1,
        manifestChecksum: 'a'.repeat(64)
      }
    }
    vi.stubGlobal('api', { ...window.api, packageAttachments: { list: async () => [] } })
    if (kind === 'question') {
      activeSession.activities = [
        {
          id: 'historical-question',
          kind: 'tool',
          title: 'Choose an approach',
          status: 'failed',
          eventIds: [],
          sortIndex: 1,
          createdAt: 1,
          updatedAt: 1,
          elicitation: {
            message: 'Choose an approach',
            fields: [],
            state: 'pending',
            durable: { kind: 'agent-user-choice', requestId: 'historical-choice' }
          }
        }
      ]
    }
    if (kind === 'plan') {
      activeSession.status = 'waiting-plan-approval'
      activeSession.messages = planOriginMessages()
      activeSession.activePlanProjection = {
        ...completedPlanProjection,
        approval: 'pending',
        lifecycle: 'awaiting_approval'
      }
    }
    if (kind.endsWith('permission')) activeSession.status = 'waiting-permission'
    renderPanel({
      view: { activeSession },
      permissions: {
        requests: kind.endsWith('permission')
          ? [
              {
                sessionId: activeSession.id,
                ...(kind === 'delegated permission'
                  ? { delegated: { frameId: 'child', attemptId: 'attempt' } }
                  : {})
              } as never
            ]
          : []
      }
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.querySelector('[data-testid="permission-approval-controls"]')).toBeNull()
    const importedHistory = container.querySelector('[aria-label="Imported research history"]')
    expect(importedHistory).not.toBeNull()
    expect(importedHistory?.textContent).not.toContain('Read-only')
    expect(importedHistory?.textContent).not.toContain(
      'Code execution and continuation are disabled.'
    )
    expect(importedHistory?.querySelector('details')).toBeNull()
    expect(importedHistory?.textContent).not.toContain('Package source')
    expect(importedHistory?.textContent).not.toContain('Imported on')
    expect(window.api.researchVideo.start).not.toHaveBeenCalled()
    expect(getConversationHeader().textContent).not.toContain('Generate research film')
    expect(getConversationHeader().querySelector('[aria-label="Play research film"]')).toBeNull()
    expect(container.querySelector('[data-testid="blocking-composer-overlay"]')).toBeNull()
    expect(container.textContent).not.toContain('Asked by Researcher')
    expect(
      container.querySelector('[data-testid="ordinary-composer-form"]')?.hasAttribute('inert') ??
        true
    ).toBe(true)
  }
)

describe('prompt optimization admission', () => {
  it('passes the fixed prompt optimization provider, model, and reasoning effort to IPC', async () => {
    const optimizePrompt = vi.fn(async () => ({ text: 'Improved' }))
    window.api.projects = {
      optimizePrompt,
      recordOptimizationEvent: vi.fn(async () => {})
    } as unknown as typeof window.api.projects
    useSettingsStore.setState({
      promptOptimizationModel: {
        mode: 'fixed',
        providerId: 'prompt-provider',
        model: 'prompt-model',
        reasoningEffort: 'xhigh'
      }
    })
    renderPanel({
      view: {
        activeSession: {
          id: 'optimization-model-session',
          projectId: 'project',
          title: 'Session',
          cwd: '/workspace',
          status: 'idle',
          messages: [],
          createdAt: 1,
          updatedAt: 1
        }
      },
      composer: { view: { doc: docFromText('Original') } },
      conversation: { availability: { submit: true } }
    })

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Optimize question"]')!.click()
    )

    expect(optimizePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project',
        input: 'Original',
        agentConfiguration: {
          providerId: 'prompt-provider',
          model: 'prompt-model',
          reasoningEffort: 'xhigh'
        }
      })
    )
  })

  it.each([false, true])(
    'routes optimization failures without a send retry or stale diagnostics when oversized=%s',
    async (oversized) => {
      let reject!: (error: Error) => void
      window.api.projects = {
        optimizePrompt: vi.fn(
          () =>
            new Promise((_resolve, fail) => {
              reject = fail
            })
        ),
        recordOptimizationEvent: vi.fn(async () => {})
      } as unknown as typeof window.api.projects
      const submit = vi.fn()
      const render = (text: string): void =>
        renderPanel({
          view: {
            activeSession: {
              id: 'optimization-session',
              projectId: 'project',
              title: 'Session',
              cwd: '/workspace',
              status: 'idle',
              messages: [],
              createdAt: 1,
              updatedAt: 1
            }
          },
          composer: { view: { doc: docFromText(text) } },
          agentControls: {
            modelConfiguration: {
              providerId: 'session',
              model: 'session-model',
              reasoningEffort: 'high'
            }
          },
          conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } }
        })
      render('Original')
      act(() =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Optimize question"]')!
          .click()
      )
      if (oversized) render('x'.repeat(16001))
      await act(async () => reject(new Error('Optimization unavailable')))
      const notices = container.querySelectorAll('[data-testid="composer-notice-slot"]')
      expect(notices).toHaveLength(1)
      const description = oversized
        ? 'Shorten your question to optimize it (maximum 16,000 characters).'
        : 'Could not optimize your question. Your draft was kept. Please try again.'
      expect(notices[0].textContent).toContain(description)
      const details = notices[0].querySelector('pre')!.textContent!
      expect(details.split(description)).toHaveLength(2)
      if (oversized) expect(details).not.toContain('requestId:')
      else expect(details).toMatch(/requestId: [\da-f-]{36}/)
      expect(details).not.toContain('Optimization unavailable')
      expect(notices[0].querySelector('[data-notice-action="retry"]')).toBeNull()
      expect(submit).not.toHaveBeenCalled()
    }
  )

  it.each(['select', 'paste', 'drop'] as const)(
    'resets optimization when files are added by %s, including while a request is pending',
    async (method) => {
      let finish!: (result: { text: string }) => void
      window.api.projects = {
        optimizePrompt: vi.fn(
          () =>
            new Promise<{ text: string }>((resolve) => {
              finish = resolve
            })
        ),
        recordOptimizationEvent: vi.fn(async () => {})
      } as unknown as typeof window.api.projects
      let doc = docFromText('Original')
      const render = (): void =>
        renderPanel({
          view: {
            activeSession: {
              id: 'attachment-session',
              projectId: 'project',
              title: 'Session',
              cwd: '/workspace',
              status: 'idle',
              messages: [],
              createdAt: 1,
              updatedAt: 1
            }
          },
          composer: {
            view: { doc },
            actions: {
              changeDoc: (next) => {
                doc = next
                render()
              }
            }
          },
          agentControls: {
            modelConfiguration: { providerId: 'session', model: 'model', reasoningEffort: 'high' }
          }
        })
      const button = (label: string): HTMLButtonElement | null =>
        container.querySelector(`button[aria-label="${label}"]`)
      const attach = (): void => {
        const files = [new File(['data'], 'data.csv', { type: 'text/csv' })]
        if (method === 'paste') dispatchPaste(files)
        else if (method === 'drop') dispatchDrag('drop', ['Files'], files)
        else {
          const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
          Object.defineProperty(input, 'files', { configurable: true, value: files })
          act(() => {
            input.dispatchEvent(new Event('change', { bubbles: true }))
          })
        }
      }
      render()
      act(() => button('Optimize question')!.click())
      await act(async () => finish({ text: 'Improved' }))
      expect(button('Undo optimization')).not.toBeNull()
      attach()
      expect(button('Undo optimization')).toBeNull()
      expect(button('Optimize question')).not.toBeNull()
      expect(doc).toEqual(docFromText('Improved'))
      act(() => button('Optimize question')!.click())
      attach()
      await act(async () => finish({ text: 'Obsolete result' }))
      expect(doc).toEqual(docFromText('Improved'))
      expect(button('Undo optimization')).toBeNull()
      expect(button('Optimize question')).not.toBeNull()
    }
  )

  it('keeps undo after a rejected send and clears it only after acceptance', async () => {
    const recordOptimizationEvent = vi.fn(async () => {})
    window.api.projects = {
      optimizePrompt: vi.fn(async () => ({ text: 'Improved' })),
      recordOptimizationEvent
    } as unknown as typeof window.api.projects
    let doc = docFromText('Original')
    let sessionId = 'pending-session'
    const submit = vi.fn<PanelProps['conversation']['actions']['submit']['draft']>()
    const render = (): void =>
      renderPanel({
        view: {
          activeSession: {
            id: sessionId,
            projectId: 'project',
            title: 'Session',
            cwd: '/workspace',
            status: 'idle',
            messages: [],
            createdAt: 1,
            updatedAt: 1
          }
        },
        composer: {
          view: { doc },
          actions: {
            changeDoc: (next) => {
              doc = next
              render()
            }
          }
        },
        agentControls: {
          modelConfiguration: {
            providerId: 'session',
            model: 'session-model',
            reasoningEffort: 'high'
          }
        },
        conversation: { availability: { submit: true }, actions: { submit: { draft: submit } } }
      })
    const button = (label: string): HTMLButtonElement | undefined =>
      container.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]:not([aria-hidden="true"])`
      ) ??
      Array.from(container.querySelectorAll('button')).find((node) => node.textContent === label)
    render()
    await act(async () => button('Optimize question')!.click())
    expect(doc).toEqual(docFromText('Improved'))
    act(() => button('Send message')!.click())
    expect(submit).toHaveBeenCalledOnce()
    // WorkspacePage preserves this panel instance when its pending Session binds.
    sessionId = 'bound-session'
    render()
    expect(button('Undo optimization')).toBeDefined()
    expect(recordOptimizationEvent).not.toHaveBeenCalledWith({ action: 'send' })
    act(() => button('Undo optimization')!.click())
    expect(doc).toEqual(docFromText('Original'))
    await act(async () => button('Optimize question')!.click())
    act(() => button('Send message')!.click())
    act(() => submit.mock.calls.at(-1)![0].onAccepted?.())
    expect(button('Undo optimization')).toBeUndefined()
    expect(recordOptimizationEvent).toHaveBeenCalledWith({ action: 'send' })
  })
})

const selectAdditionalNotice = (index = 0): void => {
  const slot = [...container.querySelectorAll('[data-testid="composer-notice-slot"]')].find(
    (notice) => notice.querySelector('button[aria-expanded="false"]')
  )
  act(() => slot?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click())
  act(() => slot?.querySelectorAll<HTMLButtonElement>('[data-select-notice]')[index]?.click())
}
