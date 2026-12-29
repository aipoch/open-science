import { composerSend, withoutComposerSend } from './prompt-preparation-owner'
import { OpenCodeCatalogMismatch } from '../agent-framework/opencode-desktop-plugin'
import { traceMainSendWait } from '../send-attempt-diagnostics'
import type { CodeBuddySessionProfile } from '../settings/codebuddy-session-profile'
import { DEFAULT_ARTIFACT_PROJECT_ID } from '../../shared/artifacts'
import { requiresTaskRunTracing, requireTracingFramework } from './task-run-tracing'
import { SessionPromptAdmissionError } from './runtime-activity-port'
import { freshSessionAttachment } from './session-agent-target'
import type { NetworkApprovalRecordStatus } from '../../shared/sandbox-network-approval'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import {
  trackLifecycleSettlement,
  hasPendingLifecycleSettlement,
  waitForLifecycleSettlement
} from '../lifecycle-settlement'
import type { ActiveSession } from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'

import type {
  AcpCompactSessionRequest,
  AcpConnectRequest,
  AcpCreateSessionRequest,
  AcpCreateSessionResponse,
  AcpDeleteSessionRequest,
  AcpHandoffFailure,
  AcpPermissionResponse,
  AcpPromptRequest,
  AcpResumeSessionRequest,
  AcpRevokePermissionGrantRequest,
  AcpRuntimeEvent,
  AcpRuntimeState,
  AcpSessionAgentTarget,
  AcpSetPermissionProfileRequest,
  AcpStateSnapshot,
  AcpStateUpdate,
  AcpSteerFollowUpRequest,
  AcpSteerFollowUpResult,
  ElicitationResponse
} from '../../shared/acp'
import {
  ApplicationCommandError,
  CODEX_HISTORY_REPLAY_DESTINATION_CHANGED
} from '../../shared/application-command-contract'
import { MAX_ACP_RUNTIME_EVENTS } from '../../shared/acp'
import {
  exactReasoningEffortValue,
  REASONING_EFFORT_INTENTS
} from '../../shared/model-preference-contract'
import type { AgentUserChoiceRequest, AgentUserChoiceResult } from '../../shared/elicitation'
import type { DelegateSessionContext } from './delegate-session-context'
import type { ResolvedReasoningEffort } from '@aipoch/providers'
import type { MessageAttribution } from '../../shared/session-persistence'
import type { AgentFrameworkId } from '../../shared/settings'
import type { TaskContinuationTracker } from '../../shared/task-continuation'
import type { AgentModelChangeTarget } from '../agent-framework'
import type { ApprovedSwitchReadBack, ClaudeCodeReplayInput } from '../agents/claude-code-handoff'
import {
  DelegateMessageParkedError,
  DelegateMessagePreAcceptanceError,
  type DelegateMessageAcceptanceEvidence
} from '../delegation/execution-port'
import type { RootDelegatedWorkControl } from '../delegation/production-composition'
import type { ShutdownStepOutcome } from '../lifecycle-shutdown'
import { notebookUserOperation, withNotebookUserOperation } from '../notebook/execution-intent'
import { ConversationPermissionGrantStore, type AppPermissionRequest } from './permission-broker'
import { AcpRuntime } from './runtime'
import {
  retainSessionCreationCleanup,
  waitForSessionCreationCleanup
} from './session-creation-cleanup'
import type { AcpRuntimeActivity, AcpRuntimeActivityOptions } from './runtime-activity'
import type { AcpRuntimeCallbacks, RuntimeCancelPromptRequest } from './runtime-contract'
import { projectPermissionRequest } from './runtime-publication-owner'

const log = createLogger('acp')

const QUIT_PREPARATION_TIMEOUT_MS = 4_000
const SETTLEMENT_GRACE_MS = 3_000

const isOwnershipScopedControlEvent = (event: AcpRuntimeEvent): boolean =>
  event.kind === 'compaction' ||
  event.recoverable === 'context-overflow' ||
  event.recoverable === 'session-lost'

const hasArtifactProvenance = (event: AcpRuntimeEvent): boolean =>
  Boolean(event.runId && event.promptMessageId && event.artifactClaimId)

const toLiveCodexEffort = (
  effort: AcpSessionAgentTarget['reasoningEffort'] | undefined
): ResolvedReasoningEffort | undefined =>
  effort === 'default'
    ? 'default'
    : (REASONING_EFFORT_INTENTS.find((intent) => intent === effort) ??
      exactReasoningEffortValue(effort))

type RuntimeFactory = (
  callbacks: AcpRuntimeCallbacks,
  permissionGrantStore: ConversationPermissionGrantStore,
  target?: AcpSessionAgentTarget,
  codeBuddySession?: CodeBuddySessionProfile,
  dedicated?: boolean
) => AcpRuntime

type AcpRuntimeCoordinatorTeardownCallbacks = {
  onSessionTurnStarted?: (sessionId: string, turnToken: string) => void
  onSessionTurnEnded?: (sessionId: string, turnToken: string) => void
  onSkillImportAttachmentEligible?: (
    sessionId: string,
    turnToken: string,
    attachmentUri: string
  ) => void
  onSessionCancellationRequested?: (sessionId: string) => void
  onAllSessionsCancellationRequested?: () => void
  onSessionDeleteStarted?: (sessionId: string) => void
  beforeSessionDelete?: (sessionId: string) => Promise<void>
  // Runs after the runtime deletion attempt. `retained` is true after failure or when a concurrent
  // runtime adoption kept the logical Session alive.
  afterSessionDelete?: (sessionId: string, retained: boolean) => void
  removeUnpublishedCodeBuddyProfile?: (profile: CodeBuddySessionProfile) => Promise<void>
}

type PermissionGrantSnapshotProvider = () => AcpStateSnapshot['permissionGrants']

type PendingPromptStart = {
  id: string
  runtime: AcpRuntime
  cancelled: boolean
  globalCancellationGeneration: number
  startAdmission?: PromptAcceptance
  notebookAdmission?: AbortController
}

type ActivePromptRequest = {
  request: AcpPromptRequest
  runtime: AcpRuntime
  attemptId: string
  turnToken?: string
  acceptance?: PromptAcceptance
}

type VerifyAttachment = (response: AcpCreateSessionResponse) => void
export type AdmittedSessionResume = (
  request: AcpResumeSessionRequest,
  verifyAttachment?: VerifyAttachment
) => Promise<AcpCreateSessionResponse>
type ValidateRootAdmission = (resumeSession: AdmittedSessionResume) => Promise<void>

type PromptAcceptance = {
  recoverDetached?: ValidateRootAdmission
  resolve: () => void
  reject: (error: unknown) => void
  settled: boolean
}

const observePromptAcceptance = (onAccepted: () => void): PromptAcceptance => {
  const acceptance: PromptAcceptance = {
    resolve: () => undefined,
    reject: () => undefined,
    settled: false
  }
  acceptance.resolve = () => {
    if (acceptance.settled) return
    acceptance.settled = true
    onAccepted()
  }
  acceptance.reject = () => {
    acceptance.settled = true
  }
  return acceptance
}

type PendingSessionDrain = {
  runtime: AcpRuntime
  promise: Promise<void>
  resolve: () => void
}

type PendingSessionAdoption = {
  runtime: AcpRuntime
  projectId?: string
  unpublished?: true
  cleanup?: () => Promise<void>
}

type PendingResumeReconciliation = {
  runtime: AcpRuntime
  response: AcpCreateSessionResponse
  specialistId: string | undefined
}

type RootAdmissionLease = {
  cancellation: RootAdmissionCancellation
  settled: Promise<void>
  resumeOperation?: Promise<unknown>
  release: () => void
}

type RootAdmissionCancellation = {
  cancelled: boolean
  promise: Promise<never>
  reject?: (error: unknown) => void
  throwIfCancelled: () => void
}

type PromptAdmissionGuard = <Result>(
  sessionId: string,
  dispatch: () => Promise<Result>,
  requireAvailable?: boolean
) => Promise<Result>

// Keeps each framework generation in its own AcpRuntime. Framework changes preserve active turns, then
// retire their runtime so every later turn resumes through the newly selected framework.
class AcpRuntimeCoordinator {
  private continuationTracker?: TaskContinuationTracker

  setContinuationTracker(tracker: TaskContinuationTracker): () => void {
    this.continuationTracker = tracker
    return () => {
      if (this.continuationTracker === tracker) this.continuationTracker = undefined
    }
  }

  trackTaskContinuation: TaskContinuationTracker = (identity, send) => {
    if (this.continuationTracker) return this.continuationTracker(identity, send)
    if (identity.kind === 'permission')
      return Promise.reject(new Error('Task continuation tracking is unavailable.'))
    return send(() => undefined)
  }
  private readonly runtimes = new Set<AcpRuntime>()
  // A failed incoming resume must retry the same provider history even after its writer detached.
  private readonly sessionWriterTransfers = new Map<
    string,
    NonNullable<Parameters<AcpRuntime['resumeSession']>[1]>
  >()
  private readonly retiredRuntimes = new Set<AcpRuntime>()
  private skillsReloadGeneration = 0
  private configurationGeneration = 0
  private readonly sessionRuntimes = new Map<string, AcpRuntime>()
  private readonly foregroundSessions = new Map<AbortSignal, readonly string[]>()
  private readonly fullAccessSubscriptions = new Map<string, Set<() => void>>()
  private readonly sessionConnectionStatuses = new Map<string, AcpStateSnapshot['status']>()
  private readonly permissionRuntimes = new Map<string, AcpRuntime>()
  // A cold decision is committed before runtime restoration. This single-use claim survives a
  // runtime-generation handoff, but never a process restart or an explicit end-wait response.
  private readonly preparedElicitationContinuations = new Map<string, string>()
  private readonly reviewerRuntimes = new WeakMap<ActiveSession, AcpRuntime>()
  private readonly runtimeIds = new WeakMap<AcpRuntime, string>()
  private readonly unpublishedCodeBuddyProfiles = new WeakMap<AcpRuntime, CodeBuddySessionProfile>()
  // Once a Reviewer retires, its runtime no longer participates in update or quit.
  // Keep only the profile and an in-flight removal, if any, until deletion succeeds.
  private readonly pendingReviewerRemovals = new Map<
    CodeBuddySessionProfile,
    Promise<void> | undefined
  >()
  private readonly runtimeTargetKeys = new WeakMap<AcpRuntime, string>()
  private readonly runtimeTargets = new WeakMap<AcpRuntime, AcpSessionAgentTarget>()
  private readonly runtimeActivityCounts = new WeakMap<AcpRuntime, number>()
  private readonly runtimeAdmissions = new WeakMap<AcpRuntime, object>()
  private readonly isolatedRuntimes = new WeakSet<AcpRuntime>()
  private readonly targetedRuntimes = new Map<string, AcpRuntime>()
  private readonly publishedRuntimeEventIds = new WeakMap<AcpRuntime, Set<string>>()
  private readonly applicationEvents: AcpRuntimeEvent[] = []
  private readonly durableQuitDetachedSessionIds = new Set<string>()
  private readonly permissionGrantStore = new ConversationPermissionGrantStore()
  // Runtime events are persisted on Message nodes. A process-local sequence alone restarts at one
  // after every app launch and can collide with a historical Session's event ids.
  private readonly eventNamespace = randomUUID()
  private runtimeSequence = 0
  private snapshotRevision = 0
  private initializationGeneration = 0
  private globalCancellationGeneration = 0
  private readonly handoffOutcomeGenerations = new Map<string, object>()
  private delegatedWorkRevision = 0
  private promptAttemptSequence = 0
  private readonly pendingPromptStarts = new Map<string, PendingPromptStart[]>()
  private readonly pendingComposerStarts = new Map<string, Set<AbortController>>()
  private readonly activePromptRequests = new Map<string, ActivePromptRequest>()
  private readonly activePromptCounts = new Map<string, number>()
  private readonly interactionReleaseWaiters = new Map<string, Set<() => void>>()
  private readonly rootAdmissionTails = new Map<string, Promise<void>>()
  private readonly rootAdmissionCancellations = new Map<string, Set<RootAdmissionCancellation>>()
  private readonly activeRootAdmissions = new Map<string, RootAdmissionLease>()
  private promptAdmissionGuard?: (sessionId: string) => Promise<void>
  private promptDispatchAdmissionGuard?: PromptAdmissionGuard
  private historyReplayDestinationGuard?: AcpRuntimeCallbacks['assertHistoryReplayDestination']
  private sessionResumeObserver?: (
    request: AcpResumeSessionRequest,
    response: AcpCreateSessionResponse
  ) => Promise<void>
  private quitPreparationEpoch = 0
  private promptAdmissionClosedForQuit = false
  private updateAdmissionHolds = 0
  private providerShutdownStartedForQuit = false
  private readonly pendingSessionCreations = new Set<{ runtime: AcpRuntime; projectId?: string }>()
  private readonly sessionResumeOperations = new Map<
    string,
    {
      operation: Promise<AcpCreateSessionResponse>
      invalidated: boolean
      admittedRoot?: RootAdmissionLease
    }
  >()
  private readonly pendingSessionAdoptions = new Map<string, PendingSessionAdoption>()
  private readonly pendingResumeReconciliations = new Map<string, PendingResumeReconciliation>()
  private readonly pendingSessionDrains = new Map<string, PendingSessionDrain>()
  // The latest user-originated prompt is retained only long enough to construct an app-owned
  // continuation for an approved handoff. The continuation keeps its provenance context but never
  // republishes this text as a new user message.
  private readonly latestPromptRequests = new Map<string, AcpPromptRequest>()
  private activeRuntime: AcpRuntime | undefined
  private lastRuntime: AcpRuntime | undefined

  constructor(
    private readonly createRuntime: RuntimeFactory,
    private readonly callbacks: AcpRuntimeCallbacks = {},
    private readonly defaultCwd = '',
    private readonly initializationBarrier?: Promise<unknown>,
    private readonly onDisconnected?: () => void,
    private readonly onSessionUnavailable?: (sessionId: string) => void,
    private readonly teardownCallbacks: AcpRuntimeCoordinatorTeardownCallbacks = {},
    private readonly permissionGrantSnapshot?: PermissionGrantSnapshotProvider,
    private readonly delegatedWork?: RootDelegatedWorkControl,
    private readonly configuredFramework?: () => Promise<AgentFrameworkId>,
    // A delegate pool owns one process for several Sessions. OpenCode's per-directory MCP registry
    // stays isolated because every Attempt has its own cwd and route, so the default one-process-
    // per-primary-Session rule is deliberately relaxed here.
    private readonly sharedSessionRuntime = false,
    private readonly desktopOpenCode = false
  ) {
    this.activeRuntime = this.addRuntime()
    this.lastRuntime = this.activeRuntime
    this.delegatedWork?.subscribe((event) => {
      this.delegatedWorkRevision += 1
      if (event.kind === 'permission-requested') {
        this.callbacks.onPermissionRequest?.(projectPermissionRequest(event.request))
      }
      this.emitState()
    })
  }

  getState(): AcpRuntimeState {
    this.snapshotRevision += 1
    return this.projectState(
      Array.from(this.runtimes, (runtime) => ({ runtime, state: runtime.getState() }))
    )
  }

  pendingNotebookReviews(sessionId: string): ReturnType<AcpRuntime['pendingNotebookReviews']> {
    return Array.from(this.runtimes).flatMap((runtime) => runtime.pendingNotebookReviews(sessionId))
  }

  getSnapshot(): AcpStateSnapshot {
    this.snapshotRevision += 1
    const snapshots = Array.from(this.runtimes, (runtime) => ({
      runtime,
      snapshot: runtime.getSnapshot()
    }))
    const state = this.projectState(
      snapshots.map(({ runtime, snapshot }) => ({ runtime, state: snapshot }))
    )
    const events = [
      ...snapshots.flatMap(({ runtime, snapshot }) =>
        snapshot.events
          .filter((event) => this.shouldPublishEvent(runtime, event))
          .map((event) => ({
            ...event,
            id: this.eventId(runtime, event.id)
          }))
      ),
      ...this.applicationEvents
    ]
      .sort((left, right) => left.timestamp - right.timestamp)
      .slice(-MAX_ACP_RUNTIME_EVENTS)
    return { ...state, events }
  }

  private projectState(
    states: Array<{ runtime: AcpRuntime; state: AcpRuntimeState }>
  ): AcpRuntimeState {
    const primaryRuntime = this.activeRuntime ?? this.lastRuntime
    const primary = states.find(({ runtime }) => runtime === primaryRuntime)?.state
    const sessionIds = Array.from(
      new Set(states.flatMap(({ runtime, state }) => this.visibleSessionIds(runtime, state)))
    )
    const sessionResumeRequiredIds = Array.from(
      new Set(
        states.flatMap(({ runtime, state }) =>
          this.retiredRuntimes.has(runtime)
            ? this.visibleSessionIds(runtime, state).filter(
                (sessionId) => this.sessionRuntimes.get(sessionId) === runtime
              )
            : []
        )
      )
    )
    // A retired generation may keep draining after the same logical session was resumed by a fresh
    // runtime. Only its current owner may publish interaction state to the renderer.
    const ownedSessionIds = (select: (state: AcpRuntimeState) => readonly string[]): string[] =>
      Array.from(
        new Set(
          states.flatMap(({ runtime, state }) =>
            select(state).filter((sessionId) => this.sessionRuntimes.get(sessionId) === runtime)
          )
        )
      )
    // A queued root continuation still owns admission between provider turns. Publishing idle in
    // that gap lets the renderer append a user message against a head the continuation will change.
    const promptInFlightSessionIds = Array.from(
      new Set([
        ...ownedSessionIds((snapshot) => snapshot.promptInFlightSessionIds),
        ...Array.from(this.rootAdmissionTails.keys()).filter((sessionId) =>
          this.sessionRuntimes.has(sessionId)
        )
      ])
    )
    const agentPromptInFlightSessionIds = ownedSessionIds(
      (snapshot) => snapshot.agentPromptInFlightSessionIds ?? []
    )
    const contextUsageBySession = Object.fromEntries(
      states.flatMap(({ runtime, state }) =>
        // A framework selection takes effect immediately even when the prior generation must finish
        // an active turn. Keep its conversation visible for routing, but stop publishing its context.
        this.retiredRuntimes.has(runtime)
          ? []
          : this.visibleSessionIds(runtime, state).flatMap((sessionId) => {
              // A runtime may still hold a stale measurement after the same logical session was adopted
              // by the next generation. Only the current owner may publish its context.
              if (this.sessionRuntimes.get(sessionId) !== runtime) return []
              const contextUsage = state.contextUsageBySession[sessionId]
              return contextUsage ? [[sessionId, contextUsage] as const] : []
            })
      )
    )
    const nativeContextCompactionSessionIds = states.flatMap(({ runtime, state }) =>
      this.retiredRuntimes.has(runtime)
        ? []
        : (state.nativeContextCompactionSessionIds ?? []).filter(
            (sessionId) =>
              this.sessionRuntimes.get(sessionId) === runtime && sessionIds.includes(sessionId)
          )
    )

    return {
      revision: this.snapshotRevision,
      status: primary?.status ?? 'idle',
      sessionConnectionStatuses: Object.fromEntries(this.sessionConnectionStatuses),
      cwd: primary?.cwd ?? this.defaultCwd,
      ...(primary?.sessionId && sessionIds.includes(primary.sessionId)
        ? { sessionId: primary.sessionId }
        : {}),
      sessionIds,
      sessionResumeRequiredIds,
      ...(primary?.error ? { error: primary.error } : {}),
      pendingPermissions: [
        ...states.flatMap(({ state }) => state.pendingPermissions),
        ...(this.delegatedWork?.pendingPermissions() ?? [])
      ].map(projectPermissionRequest),
      pendingElicitations: states.flatMap(({ state }) => state.pendingElicitations ?? []),
      permissionProfiles: Object.assign({}, ...states.map(({ state }) => state.permissionProfiles)),
      permissionGrants: this.permissionGrantSnapshot?.() ?? this.permissionGrantStore.snapshot(),
      contextUsageBySession,
      delegatedWorkRevision: this.delegatedWorkRevision,
      delegatedWorkUnavailableBySession: this.delegatedWork?.unavailableReasons?.() ?? {},
      nativeContextCompactionSessionIds,
      promptInFlight: promptInFlightSessionIds.length > 0,
      agentPromptInFlightSessionIds,
      promptInFlightSessionIds
    }
  }

  private emitState(): void {
    const onStateChanged = this.callbacks.onStateChanged
    if (!onStateChanged) return
    onStateChanged(this.callbacks.onEvent ? this.getState() : this.getSnapshot())
  }

  // Renderer aggregation intentionally hides idle sessions from retired generations. Destructive
  // lifecycle operations need the coordinator's complete ownership set instead.
  getOwnedSessionIds(): string[] {
    return Array.from(this.sessionRuntimes.keys())
  }

  captureSessionBackend(sessionId: string): ReturnType<AcpRuntime['captureBackend']> | undefined {
    return this.findRuntimeForSession(sessionId)?.captureBackend()
  }

  captureSessionModel(sessionId: string): ReturnType<AcpRuntime['captureSessionModel']> {
    return this.findRuntimeForSession(sessionId)?.captureSessionModel(sessionId)
  }

  callSessionPlan(input: Parameters<AcpRuntime['callSessionPlan']>[0]): Promise<unknown> {
    return this.runtimeForSession(input.sessionId).callSessionPlan(input)
  }

  getSessionPlanProjection(
    projectId: string,
    sessionId: string
  ): ReturnType<AcpRuntime['getSessionPlanProjection']> {
    return this.runtimeForSession(sessionId).getSessionPlanProjection(projectId, sessionId)
  }

  discardUnavailableSessionPlan(
    input: Parameters<AcpRuntime['discardUnavailableSessionPlan']>[0]
  ): Promise<{ revision: number }> {
    return this.runtimeForSession(input.sessionId).discardUnavailableSessionPlan(input)
  }

  respondSessionPlan(
    input: Parameters<AcpRuntime['respondSessionPlan']>[0],
    isAuthorizationCurrent?: () => boolean
  ): ReturnType<AcpRuntime['respondSessionPlan']> {
    return this.runtimeForSession(input.sessionId).respondSessionPlan(input, isAuthorizationCurrent)
  }

  getActivePromptSessions(): { projectId: string; sessionId: string }[] {
    return Array.from(this.runtimes).flatMap((runtime) => runtime.getActivePromptSessions())
  }

  getQuitBlockingPromptSessions(): { projectId: string; sessionId: string }[] {
    return Array.from(this.runtimes).flatMap((runtime) => runtime.getQuitBlockingPromptSessions())
  }

  hasLiveSession(projectId: string, sessionId: string): boolean {
    const runtime = this.sessionRuntimes.get(sessionId)
    const pending = this.pendingSessionAdoptions.get(sessionId)
    if (pending?.unpublished && pending.runtime === runtime) return false
    return runtime?.hasLiveSession(projectId, sessionId) ?? false
  }

  sessionMemorySignal(sessionId: string): AbortSignal | undefined {
    return this.findRuntimeForSession(sessionId)?.sessionMemorySignal(sessionId)
  }

  isSessionMemoryEnabled(sessionId: string): boolean {
    return this.findRuntimeForSession(sessionId)?.isSessionMemoryEnabled(sessionId) ?? false
  }

  liveSessionProjectId(sessionId: string): string | undefined {
    return this.sessionRuntimes.get(sessionId)?.liveSessionProjectId(sessionId)
  }

  async enableLiteratureContext(sessionId: string): Promise<void> {
    return this.setLiteratureContext(sessionId, true)
  }

  async disableLiteratureContext(sessionId: string): Promise<void> {
    return this.setLiteratureContext(sessionId, false)
  }

  private async setLiteratureContext(sessionId: string, enabled: boolean): Promise<void> {
    await this.waitForSessionInteractionRelease(sessionId)
    const apply = async (cancellation?: RootAdmissionCancellation): Promise<void> => {
      const runtime = this.sessionRuntimes.get(sessionId)
      if (!runtime) return
      if (await this.migrateOpenCodeLiterature(runtime, sessionId, enabled, cancellation)) return
      if (enabled) await runtime.enableLiteratureContext(sessionId)
      else await runtime.disableLiteratureContext(sessionId)
    }
    if (
      this.desktopOpenCode &&
      this.sessionRuntimes.get(sessionId)?.supportsOpenCodeDesktopSharing()
    )
      return this.linearizeRootAdmission(sessionId, apply)
    return apply()
  }

  private async migrateOpenCodeLiterature(
    owner: AcpRuntime,
    sessionId: string,
    enabled: boolean,
    cancellation?: RootAdmissionCancellation
  ): Promise<AcpRuntime | undefined> {
    if (!this.desktopOpenCode || !owner.supportsOpenCodeDesktopSharing()) return
    const request = owner.captureOpenCodeLiteratureMigration(sessionId, enabled)
    if (!request?.providerSessionId) return
    const target = this.runtimeTargets.get(owner)
    const replacement = this.dedicatedOpenCodeRuntime(target)
    await this.performSessionResume(
      { ...request, agentTarget: target },
      replacement,
      () => !cancellation?.cancelled && this.sessionRuntimes.get(sessionId) === owner,
      (response) => {
        if (
          response.contextReset ||
          response.sessionId !== sessionId ||
          response.frameworkId !== 'opencode' ||
          response.backendId !== request.previousBackendId ||
          response.providerSessionId !== request.providerSessionId
        )
          throw new Error('Literature reconfiguration could not preserve the OpenCode Session.')
      },
      0,
      { enabled }
    ).finally(() => this.retireUnusedTargetedRuntime(replacement))
    return replacement
  }

  isSessionReferenceAllowed(sessionId: string, referencedSessionId: string): boolean {
    return (
      this.sessionRuntimes
        .get(sessionId)
        ?.isSessionReferenceAllowed(sessionId, referencedSessionId) ?? false
    )
  }

  getSessionFramework(sessionId: string): AgentFrameworkId | undefined {
    return this.findRuntimeForSession(sessionId)?.getSessionFramework(sessionId)
  }

  async connect(request: AcpConnectRequest = {}): Promise<AcpRuntimeState> {
    await this.waitForInitialization()
    const runtime = this.claimRuntimeAdmission(this.getActiveRuntime())
    await runtime.connect(request)
    return this.getState()
  }

  async disconnect(emitClosedStatus = true): Promise<AcpRuntimeState> {
    // User teardown intent invalidates held approvals synchronously. Runtime shutdown may take time or
    // reject after partial cleanup, but a dialog that was already open must not remain actionable.
    this.invalidateAllSessionTurns()
    this.supersedeInitializationRequests()
    this.cancelRootAdmissions()
    const runtimes = Array.from(this.runtimes)
    const admissions = runtimes.map((runtime) => this.runtimeAdmissions.get(runtime))
    const [delegatedResult, ...results] = await Promise.allSettled([
      this.delegatedWork?.stopAll() ?? Promise.resolve(),
      ...runtimes.map((runtime) => runtime.disconnect(emitClosedStatus))
    ])
    const failure =
      results.find((result): result is PromiseRejectedResult => result.status === 'rejected') ??
      (delegatedResult.status === 'rejected' ? delegatedResult : undefined)
    // A fulfilled disconnect may still own an unreaped process. Retain it for retry, reconciling
    // detached sessions without discarding cleanup ownership or admissions acquired during teardown.
    results.forEach((result, index) => {
      const runtime = runtimes[index]
      if (this.runtimeAdmissions.get(runtime) !== admissions[index]) return
      if (result.status === 'fulfilled' && runtime.cleanupConfirmed)
        this.releaseRuntimeOwnership(runtime)
      else this.releaseMissingRuntimeSessions(runtime, runtime.getSnapshot())
    })
    if (failure) {
      this.emitState()
      throw failure.reason
    }
    if (this.runtimes.size === 0) {
      this.clearRuntimeOwnership()
      this.onDisconnected?.()
    } else this.emitState()
    return this.getState()
  }

  shutdown(): void {
    this.invalidateAllSessionTurns()
    this.supersedeInitializationRequests()
    this.cancelRootAdmissions()
    void this.delegatedWork?.shutdown().catch(() => undefined)
    for (const runtime of this.runtimes) runtime.shutdown()
    this.clearRuntimeOwnership()
    this.onDisconnected?.()
  }

  async shutdownForQuit(): Promise<{ reaped: boolean }> {
    this.quitPreparationEpoch += 1
    this.providerShutdownStartedForQuit = true
    this.invalidateAllSessionTurns()
    this.supersedeInitializationRequests()
    return this.shutdownAll(
      (runtime) => runtime.shutdownForQuit(),
      () => this.delegatedWork?.shutdownForQuit()
    )
  }

  // Gives active agents a bounded chance to return their terminal stop response before process-tree
  // teardown. Those responses carry the final usage available from Claude Code/OpenCode/managed Codex;
  // an unresponsive agent cannot hold app quit indefinitely.
  async prepareForQuit(
    timeoutMs = QUIT_PREPARATION_TIMEOUT_MS
  ): Promise<Extract<ShutdownStepOutcome, 'completed' | 'timeout' | 'failed'>> {
    this.quitPreparationEpoch += 1
    this.promptAdmissionClosedForQuit = true
    const activePromptSessionIds = new Set(
      this.getActivePromptSessions().map(({ sessionId }) => sessionId)
    )
    const quitBlockingSessionIds = new Set(
      this.getQuitBlockingPromptSessions().map(({ sessionId }) => sessionId)
    )
    const durableWaitSessionIds = new Set(
      [...activePromptSessionIds].filter((sessionId) => !quitBlockingSessionIds.has(sessionId))
    )
    for (const sessionId of durableWaitSessionIds) {
      this.durableQuitDetachedSessionIds.add(sessionId)
    }
    // A durable question can outlive its provider turn: the live interaction is already gone while
    // the snapshot still lists the session as prompt-in-flight. Cancel-prompting such a session
    // would destroy the question that restart recovery is supposed to restore.
    const durableQuestionSessionIds = new Set(
      (this.getSnapshot().pendingElicitations ?? [])
        .filter((request) => request.durable)
        .map((request) => request.sessionId)
    )
    const sessionIds = Array.from(
      new Set([
        ...this.activePromptRequests.keys(),
        ...this.pendingPromptStarts.keys(),
        ...this.getSnapshot().promptInFlightSessionIds
      ])
    ).filter(
      (sessionId) =>
        !durableWaitSessionIds.has(sessionId) && !durableQuestionSessionIds.has(sessionId)
    )
    if (sessionIds.length === 0 && !this.delegatedWork) return 'completed'

    const cancelAndDrain = async (): Promise<void> => {
      // Observe both branches immediately: delegated stop may reject while a root cancellation
      // is still waiting for its terminal response. Keep that rejection as the final outcome.
      await Promise.all([
        this.delegatedWork?.stopAll() ?? Promise.resolve(),
        Promise.allSettled(
          sessionIds.map((sessionId) => this.cancelPrompt({ sessionId }).then(() => undefined))
        )
      ])
      await Promise.all(
        sessionIds.map((sessionId) => this.waitForSessionInteractionRelease(sessionId))
      )
    }

    return new Promise<'completed' | 'timeout' | 'failed'>((resolve) => {
      let settled = false
      const finish = (outcome: 'completed' | 'timeout' | 'failed'): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(outcome)
      }
      const timer = setTimeout(() => finish('timeout'), Math.max(0, timeoutMs))
      void trackLifecycleSettlement(cancelAndDrain(), {
        owner: 'quit-preparation',
        abandonAfterMs: Math.max(0, timeoutMs) + SETTLEMENT_GRACE_MS
      }).then(
        () => finish('completed'),
        () => finish('failed')
      )
    })
  }

  // Quit may be cancelled when renderer persistence cannot prove its final snapshot durable. Reopen
  // only the admission state owned by prepareForQuit; completed prompt cancellation remains completed.
  abortQuitPreparation(): void {
    if (this.providerShutdownStartedForQuit) return
    const epoch = this.quitPreparationEpoch
    const reopen = (): void => {
      if (epoch !== this.quitPreparationEpoch || this.providerShutdownStartedForQuit) return
      this.promptAdmissionClosedForQuit = false
      this.durableQuitDetachedSessionIds.clear()
    }
    // Bounded: a cancellation that never settles is abandoned, so a refused quit always reopens.
    if (hasPendingLifecycleSettlement()) void waitForLifecycleSettlement().then(reopen)
    else reopen()
  }

  holdUpdateAdmission(): () => void {
    this.updateAdmissionHolds++
    let held = true
    return () => {
      if (!held) return
      held = false
      this.updateAdmissionHolds--
    }
  }

  async shutdownForUpdateGate(): Promise<{ reaped: boolean }> {
    this.cancelRootAdmissions()
    this.invalidateAllSessionTurns()
    this.supersedeInitializationRequests()
    return this.shutdownAll(
      (runtime) => runtime.shutdownForUpdateGate(),
      () => this.delegatedWork?.shutdownForUpdateGate()
    )
  }

  async createSession(
    request: AcpCreateSessionRequest = {},
    delegate?: DelegateSessionContext
  ): Promise<AcpCreateSessionResponse> {
    return this.createSessionOnCurrentRuntime(request, 2, delegate)
  }

  private async createSessionOnCurrentRuntime(
    request: AcpCreateSessionRequest,
    remainingSkillReloads: number,
    delegate?: DelegateSessionContext,
    dedicated?: AcpRuntime
  ): Promise<AcpCreateSessionResponse> {
    this.assertPromptAdmissionOpen()
    await this.waitForInitialization()
    this.assertPromptAdmissionOpen()
    const initialization = this.initializationGeneration
    const configuration = this.configurationGeneration
    const skills = this.skillsReloadGeneration
    const runtime =
      dedicated ??
      (await this.runtimeForTarget(request.agentTarget, undefined, request.cwd, request))
    this.assertPromptAdmissionOpen()
    const pending = { runtime, projectId: request.projectId }
    this.pendingSessionCreations.add(pending)
    const superseded = new Error('ACP session creation was superseded before publication.')
    const assertCurrent = (): void => {
      this.assertPromptAdmissionOpen()
      if (
        initialization !== this.initializationGeneration ||
        !this.runtimes.has(runtime) ||
        this.retiredRuntimes.has(runtime)
      )
        throw superseded
    }
    let response: AcpCreateSessionResponse
    try {
      assertCurrent()
      response = delegate
        ? await runtime.createSession(request, assertCurrent, delegate)
        : await runtime.createSession(request, assertCurrent)
    } catch (error) {
      this.pendingSessionCreations.delete(pending)
      const capabilityCleanup = waitForSessionCreationCleanup(error)
      const cleanup = (
        capabilityCleanup
          ? capabilityCleanup.then(() => this.retireUnusedTargetedRuntime(runtime))
          : this.retireUnusedTargetedRuntime(runtime)
      )
        .then(async () => {
          const profile = this.unpublishedCodeBuddyProfiles.get(runtime)
          if (profile) await this.teardownCallbacks.removeUnpublishedCodeBuddyProfile?.(profile)
        })
        .catch((cleanupError) => {
          log.warn(
            'Agent runtime cleanup after creation failure failed',
            diagnosticErrorFields(cleanupError)
          )
        })
      if (error instanceof OpenCodeCatalogMismatch && !dedicated) {
        await cleanup
        this.assertPromptAdmissionOpen()
        if (
          initialization !== this.initializationGeneration ||
          configuration !== this.configurationGeneration
        )
          throw superseded
        return this.createSessionOnCurrentRuntime(
          request,
          remainingSkillReloads,
          delegate,
          this.dedicatedOpenCodeRuntime(request.agentTarget)
        )
      }
      // Retry only an unpublished provider session, after its provisional capabilities settle.
      if (
        error === superseded &&
        remainingSkillReloads > 0 &&
        skills !== this.skillsReloadGeneration
      ) {
        await cleanup
        if (
          initialization === this.initializationGeneration &&
          configuration === this.configurationGeneration
        )
          return this.createSessionOnCurrentRuntime(request, remainingSkillReloads - 1, delegate)
      }
      retainSessionCreationCleanup(error, cleanup)
      throw error
    } finally {
      this.pendingSessionCreations.delete(pending)
    }
    this.unpublishedCodeBuddyProfiles.delete(runtime)
    this.bindSessionRuntime(response.sessionId, runtime)
    this.lastRuntime = runtime
    return response
  }

  async resumeSession(request: AcpResumeSessionRequest): Promise<AcpCreateSessionResponse> {
    return this.resumeSessionOnRuntime(request)
  }

  private async resumeSessionOnRuntime(
    request: AcpResumeSessionRequest,
    pinnedRuntime?: AcpRuntime
  ): Promise<AcpCreateSessionResponse> {
    const previous = this.sessionResumeOperations.get(request.sessionId)
    if (pinnedRuntime && previous) {
      // The admitted activity may need its own lazy resume before the outer handoff can drain it.
      if (
        previous.admittedRoot === this.activeRootAdmissions.get(request.sessionId) &&
        previous.admittedRoot
      ) {
        return this.performSessionResume(request, pinnedRuntime)
      }
      throw new Error('ACP session must finish resuming before sending a prompt')
    }
    const generation = this.initializationGeneration
    const activeRoot = this.activeRootAdmissions.get(request.sessionId)
    const admittedRoot =
      previous?.admittedRoot ??
      (!pinnedRuntime && (!activeRoot?.cancellation.cancelled || activeRoot.resumeOperation)
        ? activeRoot
        : undefined)
    const perform = async (): Promise<AcpCreateSessionResponse> => {
      if (admittedRoot) {
        await traceMainSendWait('previous-turn', () => admittedRoot.settled)
        if (generation !== this.initializationGeneration || queue.invalidated) {
          throw new Error('ACP session resume was superseded.')
        }
      }
      return this.performSessionResume(request, pinnedRuntime)
    }
    const operation = previous
      ? traceMainSendWait('previous-resume', () => previous.operation)
          .catch(() => undefined)
          .then(() => {
            if (previous.invalidated || generation !== this.initializationGeneration) {
              throw new Error('ACP session resume was superseded.')
            }
            return perform()
          })
      : perform()
    const queue = previous ?? { operation, invalidated: false, admittedRoot }
    queue.admittedRoot = admittedRoot
    queue.operation = operation
    this.sessionResumeOperations.set(request.sessionId, queue)
    try {
      return await operation
    } finally {
      if (this.sessionResumeOperations.get(request.sessionId)?.operation === operation) {
        this.sessionResumeOperations.delete(request.sessionId)
      }
    }
  }

  private async performSessionResume(
    request: AcpResumeSessionRequest,
    pinnedRuntime?: AcpRuntime,
    admissionCurrent?: () => boolean,
    verifyAttachment?: VerifyAttachment,
    remainingSkillReloads = 2,
    literatureMigration?: { enabled: boolean }
  ): Promise<AcpCreateSessionResponse> {
    const skillsGeneration = this.skillsReloadGeneration
    const configurationGeneration = this.configurationGeneration
    const resumeGeneration = this.initializationGeneration
    await traceMainSendWait('runtime-initialization', () => this.waitForInitialization())
    if (admissionCurrent && !admissionCurrent()) {
      throw new Error('Continuation resume admission is no longer active.')
    }
    // A pinned activity must not reacquire the prior writer during adoption. An explicit reset
    // holds adoption until the replacement is durable or its failed attachment has been closed.
    const existingAdoption = this.pendingSessionAdoptions.get(request.sessionId)
    if (
      existingAdoption &&
      (pinnedRuntime || (existingAdoption.unpublished && !existingAdoption.cleanup))
    ) {
      throw new Error('ACP session must finish resuming before sending a prompt')
    }
    const retainedProviderId = this.sessionWriterTransfers.get(request.sessionId)?.providerSessionId
    if (retainedProviderId) {
      request = { ...request, providerSessionId: retainedProviderId }
    }
    const cleanup = existingAdoption?.cleanup
    if (cleanup) await traceMainSendWait('resume-cleanup', cleanup)
    const owner = this.findRuntimeForSession(request.sessionId)
    // Consume a timed-out close on its owning runtime even when retrying the same model.
    // Publish the receipt here before resume can fail or state updates can remove the old owner.
    if (owner?.hasPendingSessionWriterRelease(request.sessionId)) {
      const generation = this.initializationGeneration
      const providerSessionId = await traceMainSendWait('resume-cleanup', () =>
        owner.releaseSessionForTransfer(request.sessionId)
      )
      if (
        generation !== this.initializationGeneration ||
        this.sessionResumeOperations.get(request.sessionId)?.invalidated
      ) {
        throw new Error('ACP session resume was superseded.')
      }
      if (providerSessionId) {
        this.sessionWriterTransfers.set(request.sessionId, {
          providerSessionId,
          writerReleased: true
        })
        request = { ...request, providerSessionId }
      }
    }
    const pendingReconciliation = this.pendingResumeReconciliations.get(request.sessionId)
    if (
      pendingReconciliation &&
      pendingReconciliation.runtime === owner &&
      request.specialistBindingPending === true &&
      request.specialistId === pendingReconciliation.specialistId
    ) {
      if (requiresTaskRunTracing(request)) await owner.assertAttachedTracingReady(request.sessionId)
      await this.sessionResumeObserver?.(request, pendingReconciliation.response)
      if (this.pendingResumeReconciliations.get(request.sessionId) === pendingReconciliation) {
        this.pendingResumeReconciliations.delete(request.sessionId)
      }
      await this.delegatedWork?.wakeMessages?.(pendingReconciliation.response.sessionId)
      verifyAttachment?.(pendingReconciliation.response)
      return pendingReconciliation.response
    }
    if (pendingReconciliation) this.pendingResumeReconciliations.delete(request.sessionId)
    const target = request.agentTarget
    if (target && requiresTaskRunTracing(request)) requireTracingFramework(target.frameworkId)
    const ownerTarget = owner && this.runtimeTargets.get(owner)
    const liveCodexEffort = toLiveCodexEffort(target?.reasoningEffort)
    const reuseCodexSession = Boolean(
      owner &&
      (!pinnedRuntime || pinnedRuntime === owner) &&
      !this.retiredRuntimes.has(owner) &&
      target?.frameworkId === 'codex' &&
      ownerTarget?.frameworkId === 'codex' &&
      target.providerId === ownerTarget.providerId &&
      target.model === ownerTarget.model &&
      owner.isSessionUsingFramework(request.sessionId, 'codex')
    )
    if (reuseCodexSession && owner && liveCodexEffort !== undefined) {
      await this.waitForSessionDrain(owner, request.sessionId)
      if (
        this.findRuntimeForSession(request.sessionId) !== owner ||
        this.retiredRuntimes.has(owner)
      ) {
        throw new Error('ACP session configuration was superseded.')
      }
      if (
        (owner.getSessionReasoningEffort(request.sessionId) ??
          toLiveCodexEffort(ownerTarget?.reasoningEffort)) !== liveCodexEffort &&
        !(await owner.applySessionReasoningEffortChange(request.sessionId, liveCodexEffort))
      ) {
        throw new Error(
          'The selected reasoning effort could not be applied to this Codex Session. Retry the change.'
        )
      }
    }
    const targetedRuntime =
      pinnedRuntime ??
      (reuseCodexSession && liveCodexEffort !== undefined
        ? owner
        : target
          ? await this.runtimeForTarget(target, request.sessionId, request.cwd, request)
          : undefined)
    const runtime =
      targetedRuntime ??
      (owner && !this.retiredRuntimes.has(owner)
        ? owner
        : await this.runtimeForTarget(undefined, request.sessionId, request.cwd, request))
    const transfersOwnership = runtime !== owner
    this.claimRuntimeAdmission(runtime)

    // Keep the prior owner authoritative until adoption finishes. The renderer does not create the
    // incoming optimistic run until this promise resolves, so terminal events emitted while the old
    // generation drains can still settle its own Runtime Segment without touching the next one.
    const pendingAdoption: PendingSessionAdoption | undefined =
      transfersOwnership || verifyAttachment
        ? {
            runtime,
            ...(verifyAttachment ? { unpublished: true as const } : {}),
            projectId: request.projectId ?? owner?.liveSessionProjectId(request.sessionId)
          }
        : undefined
    // A duplicate resume for the same app Session replaces the map entry. Keep the record identity
    // so an older failure cannot clear or retire the runtime needed by the newer adoption.
    if (pendingAdoption) {
      this.pendingSessionAdoptions.set(request.sessionId, pendingAdoption)
    }

    let response: AcpCreateSessionResponse
    try {
      // The outgoing CodeBuddy process can still read its prompt file mid-turn. A replacement
      // must not materialize its profile or attach until this Session's last turn has settled.
      if (transfersOwnership && owner?.isSessionUsingFramework(request.sessionId, 'codebuddy')) {
        await this.waitForSessionInteractionRelease(request.sessionId)
        await this.waitForSessionDrain(owner, request.sessionId)
        if (
          this.pendingSessionAdoptions.get(request.sessionId) !== pendingAdoption ||
          this.sessionResumeOperations.get(request.sessionId)?.invalidated ||
          resumeGeneration !== this.initializationGeneration ||
          this.retiredRuntimes.has(runtime)
        )
          throw new Error(
            'ACP session adoption was superseded before CodeBuddy profile preparation.'
          )
      }
      const destinationFramework = transfersOwnership
        ? (target?.frameworkId ?? runtime.captureBackend().framework?.id)
        : undefined
      if (
        (destinationFramework === 'codex' || destinationFramework === 'pi') &&
        owner?.isSessionUsingFramework(request.sessionId, destinationFramework)
      ) {
        // Drain before the new process reads the transcript. Pi caches a live copy
        // that would otherwise shadow later turns on return to this model.
        await this.waitForSessionInteractionRelease(request.sessionId)
        await this.waitForSessionDrain(owner, request.sessionId)
        if (this.pendingSessionAdoptions.get(request.sessionId) !== pendingAdoption) {
          throw new Error('ACP session adoption was superseded before writer release')
        }
        const providerSessionId = await owner.releaseSessionForTransfer(request.sessionId)
        if (providerSessionId) {
          this.sessionWriterTransfers.set(request.sessionId, {
            providerSessionId,
            writerReleased: true
          })
          request = { ...request, providerSessionId }
        }
        if (this.pendingSessionAdoptions.get(request.sessionId) !== pendingAdoption) {
          throw new Error('ACP session adoption was superseded before provider resume')
        }
      }
      if (
        destinationFramework === 'codex' &&
        runtime.isSessionUsingFramework(request.sessionId, 'codex')
      ) {
        // The detached Codex affinity predates the turns completed in the other Agent.
        const previous =
          owner?.getSessionFramework(request.sessionId) ?? request.previousFrameworkId
        if (previous && previous !== 'codex') {
          const fresh = { ...request, [freshSessionAttachment]: true }
          request = fresh
        }
      }
      const writerTransfer = this.sessionWriterTransfers.get(request.sessionId)
      response = literatureMigration
        ? await runtime.resumeSession(request, undefined, undefined, literatureMigration)
        : writerTransfer
          ? await runtime.resumeSession(
              { ...request, providerSessionId: writerTransfer.providerSessionId },
              writerTransfer
            )
          : await runtime.resumeSession(request)
    } catch (error) {
      if (this.pendingSessionAdoptions.get(request.sessionId) === pendingAdoption) {
        this.pendingSessionAdoptions.delete(request.sessionId)
        // A consumed close can detach the writer even when the retry reuses the same runtime.
        if (owner) this.handleRuntimeState(owner, owner.getSnapshot())
      }
      await this.retireUnusedTargetedRuntime(runtime)
      if (
        error instanceof OpenCodeCatalogMismatch &&
        !pinnedRuntime &&
        resumeGeneration === this.initializationGeneration &&
        configurationGeneration === this.configurationGeneration &&
        (!admissionCurrent || admissionCurrent()) &&
        !this.sessionResumeOperations.get(request.sessionId)?.invalidated
      )
        return this.performSessionResume(
          request,
          this.dedicatedOpenCodeRuntime(target),
          admissionCurrent,
          verifyAttachment,
          remainingSkillReloads
        )
      throw error
    }

    if (transfersOwnership && owner) {
      // The incoming provider can attach before the draining generation emits its terminal event.
      // Keep the old owner authoritative until its active turn clears so stop/error settles the old
      // Runtime Segment before the renderer is allowed to append a turn for the adopted runtime.
      await this.waitForSessionDrain(owner, request.sessionId)
    }

    const adoptionCurrent = (): boolean =>
      resumeGeneration === this.initializationGeneration &&
      (!admissionCurrent || admissionCurrent()) &&
      (!pendingAdoption ||
        (this.pendingSessionAdoptions.get(request.sessionId) === pendingAdoption &&
          this.runtimes.has(runtime) &&
          (!this.retiredRuntimes.has(runtime) || !!pinnedRuntime)))
    if (!adoptionCurrent()) {
      // Catalog notifications can arrive again while session/new is attaching. Retry only this
      // uncommitted admission after releasing its writer; never retry an admitted prompt or tool.
      const retrySkills =
        remainingSkillReloads > 0 &&
        !pinnedRuntime &&
        (!admissionCurrent || admissionCurrent()) &&
        resumeGeneration === this.initializationGeneration &&
        configurationGeneration === this.configurationGeneration &&
        skillsGeneration !== this.skillsReloadGeneration &&
        !this.sessionResumeOperations.get(request.sessionId)?.invalidated &&
        (this.retiredRuntimes.has(runtime) || !this.runtimes.has(runtime))
      if (
        pendingAdoption &&
        (retrySkills || (admissionCurrent && !admissionCurrent())) &&
        this.pendingSessionAdoptions.get(request.sessionId) === pendingAdoption
      ) {
        pendingAdoption.cleanup = this.captureSessionAdoptionCleanup(
          request.sessionId,
          pendingAdoption,
          response
        )
        await pendingAdoption.cleanup()
        if (retrySkills) {
          if (
            resumeGeneration !== this.initializationGeneration ||
            configurationGeneration !== this.configurationGeneration ||
            this.sessionResumeOperations.get(request.sessionId)?.invalidated
          )
            throw new Error('ACP session resume was superseded.')
          return traceMainSendWait('retry-resume-after-skills-refresh', () =>
            this.performSessionResume(
              request,
              undefined,
              admissionCurrent,
              verifyAttachment,
              remainingSkillReloads - 1
            )
          )
        }
      } else if (this.pendingSessionAdoptions.get(request.sessionId) === pendingAdoption) {
        this.pendingSessionAdoptions.delete(request.sessionId)
      }
      throw new Error('ACP session adoption was superseded before ownership could commit')
    }

    if (
      pendingAdoption &&
      this.pendingSessionAdoptions.get(request.sessionId) === pendingAdoption
    ) {
      try {
        verifyAttachment?.(response)
        if (
          transfersOwnership &&
          owner &&
          !this.retiredRuntimes.has(owner) &&
          response.frameworkId &&
          response.frameworkId !== 'codex' &&
          owner.isSessionUsingFramework(request.sessionId, 'codex') &&
          owner.getSnapshot().sessionIds.some((id) => id !== request.sessionId)
        ) {
          // After the incoming Agent attaches and the old turn drains, close only this
          // writer. Otherwise a sibling can republish it when the new Agent goes idle.
          await owner.releaseSessionForTransfer(request.sessionId)
          if (
            !adoptionCurrent() ||
            this.sessionResumeOperations.get(request.sessionId)?.invalidated
          ) {
            throw new Error('ACP session adoption was superseded during Codex writer release.')
          }
        }
      } catch (error) {
        // An unaccepted attachment cannot own the next prompt. Release the provisional
        // writer so a retry can resume explicitly and open its history replay Segment.
        pendingAdoption.cleanup = this.captureSessionAdoptionCleanup(
          request.sessionId,
          pendingAdoption,
          response
        )
        await pendingAdoption.cleanup()
        throw error
      }
      this.pendingSessionAdoptions.delete(request.sessionId)
    }

    if (
      response.sessionId !== request.sessionId &&
      this.sessionRuntimes.get(request.sessionId) === owner
    ) {
      this.setSessionRuntime(request.sessionId, undefined)
      this.sessionConnectionStatuses.delete(request.sessionId)
    }
    this.sessionWriterTransfers.delete(request.sessionId)
    this.bindSessionRuntime(response.sessionId, runtime)
    // The incoming runtime's attached snapshot is deliberately ignored while adoption is pending.
    // Commit its current connection status together with ownership so a stale status from the
    // draining owner cannot classify later prompt failures as disconnects.
    this.sessionConnectionStatuses.set(response.sessionId, runtime.getSnapshot().status)
    if (literatureMigration && request.providerSessionId)
      owner?.detachMigratedOpenCodeSession(request.sessionId, request.providerSessionId)
    this.lastRuntime = runtime
    if (transfersOwnership) await this.retireUnusedTargetedRuntime(owner)
    if (pendingAdoption) this.emitState()
    try {
      await this.sessionResumeObserver?.(request, response)
    } catch (error) {
      if (request.specialistBindingPending === true) {
        this.pendingResumeReconciliations.set(request.sessionId, {
          runtime,
          response,
          specialistId: request.specialistId
        })
      }
      throw error
    }
    await this.delegatedWork?.wakeMessages?.(response.sessionId)
    return response
  }

  async resetSessionContext(
    request: AcpResumeSessionRequest,
    persistAttachment?: (
      attached: AcpCreateSessionResponse,
      destination: string | undefined
    ) => Promise<void>
  ): Promise<AcpCreateSessionResponse> {
    await this.waitForInitialization()
    const { sessionId } = request
    const previousAdoption = this.pendingSessionAdoptions.get(sessionId)
    if (previousAdoption) {
      if (!previousAdoption.cleanup)
        throw new Error('ACP session attachment is already in progress.')
      await previousAdoption.cleanup()
    }
    const owner = this.findRuntimeForSession(sessionId)
    const runtime =
      owner && !this.retiredRuntimes.has(owner) && request.agentTarget?.frameworkId !== 'codex'
        ? owner
        : await this.runtimeForTarget(request.agentTarget, sessionId, request.cwd, request)
    const projectId = request.projectId ?? owner?.liveSessionProjectId(sessionId)
    if (owner && runtime !== owner && projectId && owner.hasLiveSession(projectId, sessionId)) {
      throw new Error('The previous Agent connection is still attached to this conversation.')
    }
    // A cold reset has no attached Session yet. Keep background workflow completion from
    // retiring its generation before reset commits ownership, and release failed allocations.
    this.claimRuntimeAdmission(runtime)
    this.runtimeActivityCounts.set(runtime, (this.runtimeActivityCounts.get(runtime) ?? 0) + 1)
    const pendingReset: PendingSessionAdoption | undefined = persistAttachment
      ? { runtime, projectId, unpublished: true }
      : undefined
    try {
      if (pendingReset) {
        if (
          this.pendingSessionAdoptions.has(sessionId) ||
          this.sessionResumeOperations.has(sessionId)
        )
          throw new Error('ACP session attachment is already in progress.')
        this.pendingSessionAdoptions.set(sessionId, pendingReset)
      }
      const response = await runtime.resetSessionContext(request)
      if (persistAttachment && pendingReset) {
        const cleanup = this.captureSessionAdoptionCleanup(sessionId, pendingReset, response)
        try {
          if (this.pendingSessionAdoptions.get(sessionId) !== pendingReset)
            throw new Error('ACP session reset was superseded.')
          await persistAttachment(response, runtime.captureBackend().codexHistoryReplayDestination)
        } catch (error) {
          pendingReset.cleanup = cleanup
          try {
            await cleanup()
          } catch (cleanupError) {
            log.warn('ACP reset attachment cleanup failed', diagnosticErrorFields(cleanupError))
          }
          throw error
        }
        if (this.pendingSessionAdoptions.get(sessionId) !== pendingReset) return response
        this.pendingSessionAdoptions.delete(sessionId)
      }
      this.sessionWriterTransfers.delete(sessionId)
      // The durable identity can be resumed if its connection disappeared during the write.
      if (pendingReset && !runtime.getSnapshot().sessionIds.includes(response.sessionId))
        return response
      this.bindSessionRuntime(response.sessionId, runtime)
      this.lastRuntime = runtime
      if (pendingReset) {
        this.sessionConnectionStatuses.set(response.sessionId, runtime.getSnapshot().status)
        this.emitState()
      }
      return response
    } finally {
      if (
        pendingReset &&
        !pendingReset.cleanup &&
        this.pendingSessionAdoptions.get(sessionId) === pendingReset
      )
        this.pendingSessionAdoptions.delete(sessionId)
      this.runtimeActivityCounts.set(runtime, this.runtimeActivityCounts.get(runtime)! - 1)
      await this.retireUnusedTargetedRuntime(runtime).catch((error) => {
        if (!pendingReset?.cleanup) throw error
        log.warn('ACP reset runtime retirement failed', diagnosticErrorFields(error))
      })
    }
  }

  private captureSessionAdoptionCleanup(
    sessionId: string,
    adoption: PendingSessionAdoption,
    response: AcpCreateSessionResponse
  ): () => Promise<void> {
    const { runtime } = adoption
    const release = runtime.captureSessionResumeCleanup(response)
    return async () => {
      await release()
      if (this.pendingSessionAdoptions.get(sessionId) === adoption)
        this.pendingSessionAdoptions.delete(sessionId)
      if (!runtime.getSnapshot().sessionIds.includes(response.sessionId))
        await this.retireUnusedTargetedRuntime(runtime)
    }
  }

  async waitForPromptOwnershipRelease(sessionId: string): Promise<void> {
    const runtime = this.runtimeForSession(sessionId)
    await this.waitForSessionDrain(runtime, sessionId)
  }

  prepareClaudeCodeHandoffReplay(input: ClaudeCodeReplayInput): void {
    this.runtimeForSession(input.sessionId).prepareClaudeCodeHandoffReplay(input)
  }

  discardClaudeCodeHandoffReplay(sessionId: string): void {
    this.runtimeForSession(sessionId).discardClaudeCodeHandoffReplay(sessionId)
  }

  async createClaudeCodeContinuationRequest(input: {
    sessionId: string
    switchReadBack: ApprovedSwitchReadBack
  }): Promise<AcpPromptRequest> {
    return this.runtimeForSession(input.sessionId).createClaudeCodeContinuationRequest(input)
  }

  captureHandoffProcess(sessionId: string):
    | {
        hold: () => () => void
        restoreSession: (specialistId: string | undefined) => Promise<void>
      }
    | undefined {
    const captured = this.capturePromptForHandoff(sessionId)
    const runtime = this.activePromptRequests.get(sessionId)?.runtime
    if (!captured || !runtime) return undefined
    return {
      restoreSession: async (specialistId) => {
        try {
          await captured.restoreSession(specialistId)
        } finally {
          runtime.requestIdleRelease()
        }
      },
      hold: () => {
        let release!: () => void
        void runtime.withPromptAdmission(
          () =>
            new Promise<void>((resolve) => {
              release = resolve
            })
        )
        return () => {
          runtime.requestIdleRelease()
          release()
        }
      }
    }
  }

  captureApprovedHandoffFailure(sessionId: string): (() => Promise<void>) | undefined {
    const active = this.activePromptRequests.get(sessionId)
    const promptMessageId = active?.request.provenanceContext?.promptMessageId
    if (!active?.turnToken || !promptMessageId) return undefined
    const executionId = active.turnToken
    const originatingRuntime = active.runtime
    const generation = {}
    this.handoffOutcomeGenerations.set(sessionId, generation)
    const cancellationGeneration = this.globalCancellationGeneration
    const isApprovedHandoffCurrent = (): boolean =>
      this.handoffOutcomeGenerations.get(sessionId) === generation &&
      this.globalCancellationGeneration === cancellationGeneration
    const isCurrent = (): boolean => {
      const current = this.activePromptRequests.get(sessionId)
      return (
        isApprovedHandoffCurrent() &&
        (!current || current.turnToken === undefined || current.turnToken === executionId)
      )
    }
    const originalStartedAt = originatingRuntime.authorizeApprovedHandoffContinuation(
      sessionId,
      promptMessageId,
      executionId,
      isApprovedHandoffCurrent
    )
    return async () => {
      await originatingRuntime.reportApprovedHandoffFailure(
        sessionId,
        promptMessageId,
        executionId,
        isCurrent,
        originalStartedAt
      )
      this.emitState()
    }
  }

  // Hot-switches the specialist on a live session. Delegates to the owning runtime so a framework
  // generation switch cannot strand a binding on a retired runtime.
  async switchSpecialist(
    sessionId: string,
    specialistId: string | undefined
  ): Promise<{ contextReset: boolean }> {
    await this.waitForInitialization()
    // A cold Session has no runtime facts. Its durable binding is applied on normal resume;
    // allocating the default runtime here loses the saved project/model identity.
    const runtime =
      this.findRuntimeForSession(sessionId) ??
      [...this.runtimes].find(
        (candidate) =>
          !this.retiredRuntimes.has(candidate) &&
          candidate.getSessionFramework(sessionId) !== undefined
      )
    if (!runtime) return { contextReset: false }
    return runtime.switchSpecialist(sessionId, specialistId)
  }

  isSessionUsingFramework(sessionId: string, frameworkId: AgentFrameworkId): boolean {
    return this.getSessionFramework(sessionId) === frameworkId
  }

  async waitForPromptRelease(sessionId: string): Promise<void> {
    await this.waitForPromptOwnershipRelease(sessionId)
  }

  async continueApprovedHandoff(sessionId: string, text: string): Promise<void> {
    const prior = this.latestPromptRequests.get(sessionId)
    if (!prior)
      throw new Error('Cannot continue an approved handoff without its originating prompt.')
    await this.sendAppContinuation({
      sessionId,
      text,
      ...(prior.provenanceContext ? { provenanceContext: prior.provenanceContext } : {})
    })
  }

  getLatestUserPrompt(sessionId: string, promptMessageId: string): AcpPromptRequest | undefined {
    const prompt = this.latestPromptRequests.get(sessionId)
    return prompt?.provenanceContext?.promptMessageId === promptMessageId ? prompt : undefined
  }

  // Captures the app-owned original user request while its provider prompt still owns this session.
  // The framework adapter calls this before requesting cancellation, so the continuation can retain
  // the same text, attachments, and provenance without fabricating another user action.
  capturePromptForHandoff(sessionId: string):
    | {
        prompt: AcpPromptRequest
        originatingTurnToken: string
        restoreSession: (specialistId: string | undefined) => Promise<void>
      }
    | undefined {
    const active = this.activePromptRequests.get(sessionId)
    if (!active?.turnToken) return undefined
    const runtime = active.runtime
    const resume = runtime.captureHandoffSessionResume(sessionId)
    return {
      // The handoff outlives the original send attempt and its cancellation guard.
      prompt: withoutComposerSend(active.request),
      originatingTurnToken: active.turnToken,
      restoreSession: async (specialistId) => {
        const owner = this.findRuntimeForSession(sessionId)
        if (
          !this.runtimes.has(runtime) ||
          this.retiredRuntimes.has(runtime) ||
          (owner && owner !== runtime)
        ) {
          throw new Error('The approved handoff runtime was superseded.')
        }
        await resume(specialistId)
        const restoredOwner = this.findRuntimeForSession(sessionId)
        if (
          !this.runtimes.has(runtime) ||
          this.retiredRuntimes.has(runtime) ||
          (restoredOwner && restoredOwner !== runtime)
        ) {
          throw new Error('The approved handoff runtime was superseded.')
        }
        this.bindSessionRuntime(sessionId, runtime)
      }
    }
  }

  // Publishes only sanitized lifecycle metadata. The captured completion and original prompt remain
  // in the app-owned failure store and never cross the renderer/event boundary.
  publishHandoffFailure(
    failure: Omit<AcpHandoffFailure, 'retryable'> & { sessionId: string }
  ): void {
    const target = failure.targetName ?? 'Main Agent'
    const event: AcpRuntimeEvent = {
      id: `app-handoff-${randomUUID()}`,
      timestamp: Date.now(),
      kind: 'error',
      level: 'error',
      sessionId: failure.sessionId,
      title: 'Specialist handoff failed',
      text: `Switching to ${target} failed. The approved handoff is retained and can be retried.`,
      status: 'failed',
      handoffFailure: {
        targetName: failure.targetName,
        generation: failure.generation,
        failedPhase: failure.failedPhase,
        retryable: true
      }
    }
    this.applicationEvents.push(event)
    if (this.applicationEvents.length > MAX_ACP_RUNTIME_EVENTS) {
      this.applicationEvents.splice(0, this.applicationEvents.length - MAX_ACP_RUNTIME_EVENTS)
    }
    this.callbacks.onEvent?.(event)
    this.emitState()
  }

  async compactSession(request: AcpCompactSessionRequest): Promise<AcpRuntimeState> {
    this.assertPromptAdmissionOpen()
    await this.waitForInitialization()
    this.assertPromptAdmissionOpen()
    await this.runtimeForSession(request.sessionId).compactSession(request)
    return this.getState()
  }

  setPromptAdmissionGuard(guard: (sessionId: string) => Promise<void>): void {
    this.promptAdmissionGuard = guard
  }

  setPromptDispatchAdmissionGuard(guard: PromptAdmissionGuard): void {
    this.promptDispatchAdmissionGuard = guard
  }

  setHistoryReplayDestinationGuard(
    guard: NonNullable<AcpRuntimeCallbacks['assertHistoryReplayDestination']>
  ): void {
    this.historyReplayDestinationGuard = guard
  }

  setSessionResumeObserver(
    observer: (
      request: AcpResumeSessionRequest,
      response: AcpCreateSessionResponse
    ) => Promise<void>
  ): void {
    this.sessionResumeObserver = observer
  }

  sendPrompt(request: AcpPromptRequest): ReturnType<AcpRuntime['sendPrompt']> {
    return this.sendObservedPrompt(request)
  }

  async assertAttachedTracingReady(sessionId: string): Promise<void> {
    await this.runtimeForSession(sessionId).assertAttachedTracingReady(sessionId)
  }

  captureNotebookTaskIntent(request: AcpPromptRequest): AcpPromptRequest {
    return this.runtimeForSession(request.sessionId).captureNotebookTaskIntent(request)
  }

  // Interactive prompt dispatch is an admission RPC, while the authoritative turn lifecycle is
  // streamed through runtime state/events. Settle when the application runtime publishes the exact
  // matching prompt start after its durable Session turn is admitted. Provider output and later
  // human approval waits must not retain a Web request until their own lifecycle completes.
  startPrompt(request: AcpPromptRequest, recoverDetached?: ValidateRootAdmission): Promise<void> {
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const accepted = new Promise<void>((promiseResolve, promiseReject) => {
      resolve = promiseResolve
      reject = promiseReject
    })
    const admission: PromptAcceptance = {
      recoverDetached,
      resolve: () => undefined,
      reject: () => undefined,
      settled: false
    }
    admission.resolve = () => {
      if (admission.settled) return
      admission.settled = true
      resolve()
    }
    admission.reject = (error: unknown) => {
      if (admission.settled) return
      admission.settled = true
      reject(error)
    }

    const send = composerSend(request)
    if (send) {
      const controller = new AbortController()
      const pending = this.pendingComposerStarts.get(request.sessionId) ?? new Set()
      pending.add(controller)
      this.pendingComposerStarts.set(request.sessionId, pending)
      send.cancellationSignal = controller.signal
      send.assertAttemptCurrent = () => controller.signal.throwIfAborted()
      controller.signal.addEventListener(
        'abort',
        () => admission.reject(controller.signal.reason),
        {
          once: true
        }
      )
      const release = (): void => {
        pending.delete(controller)
        if (pending.size === 0 && this.pendingComposerStarts.get(request.sessionId) === pending)
          this.pendingComposerStarts.delete(request.sessionId)
      }
      void accepted.then(release, release)
    }
    void this.sendObservedPrompt(
      request,
      undefined,
      undefined,
      undefined,
      'renderer',
      admission
    ).then(
      () =>
        admission.reject(
          new Error('ACP prompt completed before its runtime Session turn was admitted')
        ),
      admission.reject
    )
    return accepted
  }

  sendApplicationPrompt(
    request: AcpPromptRequest,
    attribution: MessageAttribution,
    options?: Parameters<AcpRuntime['sendApplicationPrompt']>[2],
    onApplicationPromptAdmitted?: (prompt: ReturnType<AcpRuntime['sendPrompt']>) => void
  ): ReturnType<AcpRuntime['sendApplicationPrompt']> {
    return this.linearizeRootAdmission(request.sessionId, (cancellation) =>
      this.dispatchPrompt(
        request,
        undefined,
        'sendApplicationPrompt',
        undefined,
        false,
        attribution,
        onApplicationPromptAdmitted,
        options?.onPromptAdmitted,
        'renderer',
        undefined,
        cancellation,
        options?.beforeSessionWrite
      )
    )
  }

  sendPromptObserved(
    request: AcpPromptRequest,
    onProviderPromptAccepted: () => void,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>,
    runtimeReviewOwner: 'task' | 'renderer' = 'renderer'
  ): ReturnType<AcpRuntime['sendPrompt']> {
    return this.sendObservedPrompt(
      request,
      observePromptAcceptance(onProviderPromptAccepted),
      undefined,
      onPromptAdmitted,
      runtimeReviewOwner
    )
  }

  private sendObservedPrompt(
    request: AcpPromptRequest,
    acceptance?: PromptAcceptance,
    onApplicationPromptAdmitted?: (prompt: ReturnType<AcpRuntime['sendPrompt']>) => void,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>,
    runtimeReviewOwner: 'task' | 'renderer' = 'renderer',
    startAdmission?: PromptAcceptance
  ): ReturnType<AcpRuntime['sendPrompt']> {
    if (this.admissionClosedReason()) return this.rejectPromptForQuit()
    const dispatch = (): ReturnType<AcpRuntime['sendPrompt']> =>
      this.linearizeRootAdmission(request.sessionId, (cancellation) =>
        this.dispatchPrompt(
          request,
          acceptance,
          'sendPrompt',
          undefined,
          true,
          undefined,
          onApplicationPromptAdmitted,
          onPromptAdmitted,
          runtimeReviewOwner,
          startAdmission,
          cancellation
        ).finally(() => this.delegatedWork?.wakeMessages?.(request.sessionId))
      )
    const admission = this.promptAdmissionGuard?.(request.sessionId)
    return admission ? admission.then(dispatch) : dispatch()
  }

  sendAppContinuation(request: AcpPromptRequest): ReturnType<AcpRuntime['sendAppContinuation']> {
    return this.linearizeRootAdmission(request.sessionId, (cancellation) =>
      this.dispatchPrompt(
        request,
        undefined,
        'sendAppContinuation',
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        'renderer',
        undefined,
        cancellation
      )
    )
  }

  sendAppContinuationObserved(
    request: AcpPromptRequest,
    onProviderPromptAccepted: () => void
  ): ReturnType<AcpRuntime['sendAppContinuation']> {
    return this.linearizeRootAdmission(request.sessionId, (cancellation) =>
      this.dispatchPrompt(
        request,
        observePromptAcceptance(onProviderPromptAccepted),
        'sendAppContinuation',
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        'renderer',
        undefined,
        cancellation
      )
    )
  }

  private linearizeRootAdmission<Result>(
    sessionId: string,
    operation: (cancellation: RootAdmissionCancellation) => Promise<Result>
  ): Promise<Result> {
    const previous = this.rootAdmissionTails.get(sessionId)
    let released = false
    let rejectCancellation!: (error: unknown) => void
    const cancellationPromise = new Promise<never>((_, reject) => {
      rejectCancellation = reject
    })
    const cancellation: RootAdmissionCancellation = {
      cancelled: false,
      promise: cancellationPromise,
      reject: rejectCancellation,
      throwIfCancelled: () => {
        if (cancellation.cancelled || released) {
          throw new DelegateMessagePreAcceptanceError(
            'ACP prompt was superseded before provider dispatch during Session teardown'
          )
        }
      }
    }
    const cancellations = this.rootAdmissionCancellations.get(sessionId) ?? new Set()
    cancellations.add(cancellation)
    this.rootAdmissionCancellations.set(sessionId, cancellations)
    let resolveGate!: () => void
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve
    })
    const lease: RootAdmissionLease = {
      cancellation,
      settled: gate,
      release: () => {
        if (released) return
        if (lease.resumeOperation) {
          void lease.resumeOperation.then(lease.release, lease.release)
          return
        }
        released = true
        if (this.activeRootAdmissions.get(sessionId) === lease) {
          this.activeRootAdmissions.delete(sessionId)
        }
        resolveGate()
      }
    }
    const run = (): Promise<Result> => {
      if (cancellation.cancelled) {
        lease.release()
        return Promise.reject(
          new DelegateMessagePreAcceptanceError(
            'ACP prompt was superseded before provider dispatch during Session teardown'
          )
        )
      }
      this.activeRootAdmissions.set(sessionId, lease)
      let result: Promise<Result>
      try {
        result = operation(cancellation)
      } catch (error) {
        result = Promise.reject(error)
      }
      void result.then(lease.release, lease.release)
      return result
    }
    const ready = previous?.catch(() => undefined)
    const tail = ready ? ready.then(() => gate) : gate
    this.rootAdmissionTails.set(sessionId, tail)
    void tail
      .finally(() => {
        if (this.rootAdmissionTails.get(sessionId) === tail) {
          this.rootAdmissionTails.delete(sessionId)
          this.emitState()
        }
        cancellations.delete(cancellation)
        if (cancellations.size === 0) this.rootAdmissionCancellations.delete(sessionId)
      })
      .catch(() => undefined)
    const result = ready ? ready.then(run) : run()
    if (!previous) this.emitState()
    void result.catch(() => undefined)
    return Promise.race([result, cancellationPromise])
  }

  private cancelRootAdmissions(sessionId?: string): void {
    const ids = (
      sessionId ? [sessionId] : Array.from(this.rootAdmissionCancellations.keys())
    ).filter((id) => sessionId !== undefined || !this.durableQuitDetachedSessionIds.has(id))
    for (const id of ids) {
      for (const cancellation of this.rootAdmissionCancellations.get(id) ?? []) {
        cancellation.cancelled = true
        cancellation.reject?.(
          new DelegateMessagePreAcceptanceError(
            'ACP prompt was superseded before provider dispatch during Session teardown'
          )
        )
      }
      // Keep the tail and lease until the underlying operation settles. The public admission
      // rejects immediately, but releasing the lease here would let a resumed session dispatch
      // behind a provider call that is still unwinding.
    }
    this.emitState()
  }

  // Starts an app-owned continuation and reports the strongest acceptance evidence available.
  // Validation rejection is proven pre-accept; a provider-call rejection remains conservatively unknown.
  startContinuation(request: AcpPromptRequest): Promise<void> {
    return this.startContinuationWhen(request, async () => undefined).then(() => undefined)
  }

  startContinuationWhen(
    request: AcpPromptRequest,
    validate: () => Promise<void>
  ): Promise<DelegateMessageAcceptanceEvidence> {
    return this.startContinuationWhenWithDispatchAdmission(request, validate, false)
  }

  startContinuationWhenDispatchAdmitted(
    request: AcpPromptRequest,
    validate: ValidateRootAdmission,
    delegatedMessageId?: string,
    onAdmissionQueued?: () => void,
    admitDispatch?: (operation: () => Promise<void>) => Promise<void>
  ): Promise<DelegateMessageAcceptanceEvidence> {
    // Acquire deletion admission inside root admission, retaining it through validation, resume,
    // and acceptance. Taking the Project gate first can deadlock a user prompt waiting for it.
    // Legacy already-admitted callers can omit the wrapper; nested dispatch admission is bypassed.
    return this.startContinuationWhenWithDispatchAdmission(
      request,
      validate,
      true,
      delegatedMessageId,
      onAdmissionQueued,
      admitDispatch
    )
  }

  private startContinuationWhenWithDispatchAdmission(
    request: AcpPromptRequest,
    validate: ValidateRootAdmission,
    dispatchAdmitted: boolean,
    delegatedMessageId?: string,
    onAdmissionQueued?: () => void,
    admitDispatch?: (operation: () => Promise<void>) => Promise<void>
  ): Promise<DelegateMessageAcceptanceEvidence> {
    let resolve!: (evidence: DelegateMessageAcceptanceEvidence) => void
    let reject!: (error: unknown) => void
    const accepted = new Promise<DelegateMessageAcceptanceEvidence>(
      (promiseResolve, promiseReject) => {
        resolve = promiseResolve
        reject = promiseReject
      }
    )
    const acceptance: PromptAcceptance = {
      resolve: () => undefined,
      reject: () => undefined,
      settled: false
    }
    acceptance.resolve = () => {
      if (acceptance.settled) return
      acceptance.settled = true
      resolve('provider_prompt_accepted')
    }
    acceptance.reject = (error) => {
      if (acceptance.settled) return
      acceptance.settled = true
      reject(error)
    }

    const dispatch = async (cancellation: RootAdmissionCancellation): Promise<void> => {
      try {
        await this.validateRootAdmission(request.sessionId, cancellation, validate)
      } catch (error) {
        if (
          error instanceof DelegateMessageParkedError ||
          (error instanceof ApplicationCommandError && error.code === 'session-revision-conflict')
        )
          throw error
        throw new DelegateMessagePreAcceptanceError(
          error instanceof Error ? error.message : String(error),
          error
        )
      }
      await (dispatchAdmitted
        ? this.dispatchAdmittedPrompt(
            request,
            acceptance,
            'sendAppContinuation',
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            'renderer',
            undefined,
            delegatedMessageId,
            cancellation
          )
        : this.dispatchPrompt(
            request,
            acceptance,
            'sendAppContinuation',
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            'renderer',
            undefined,
            cancellation
          ))
      if (!acceptance.settled) {
        acceptance.settled = true
        resolve('provider_prompt_completed')
      }
    }
    const admission = this.linearizeRootAdmission(request.sessionId, async (cancellation) => {
      if (!admitDispatch) return dispatch(cancellation)
      let completion!: Promise<void>
      const guardedAdmission = admitDispatch(async () => {
        cancellation.throwIfCancelled()
        completion = dispatch(cancellation)
        void completion.catch((error) => acceptance.reject(error))
        // Release the Project gate at acceptance, while root admission still owns the whole turn.
        await accepted
      })
      try {
        await Promise.race([guardedAdmission, cancellation.promise])
      } catch (error) {
        if (completion) await completion.catch(() => undefined)
        throw error
      }
      await completion
    })
    onAdmissionQueued?.()
    void admission.catch((error) => acceptance.reject(error))
    return accepted
  }

  private async validateRootAdmission(
    sessionId: string,
    cancellation: RootAdmissionCancellation,
    validate: ValidateRootAdmission
  ): Promise<void> {
    let validating = true
    let resumeOperation: Promise<AcpCreateSessionResponse> | undefined
    const generation = this.initializationGeneration
    try {
      await Promise.race([
        validate(async (resumeRequest, verifyAttachment) => {
          cancellation.throwIfCancelled()
          if (
            !validating ||
            resumeRequest.sessionId !== sessionId ||
            generation !== this.initializationGeneration ||
            this.activeRootAdmissions.get(sessionId)?.cancellation !== cancellation
          )
            throw new Error('Continuation resume admission is no longer active.')
          if (
            verifyAttachment &&
            (this.activePromptRequests.has(sessionId) || this.pendingPromptStarts.has(sessionId))
          )
            throw new Error('A prompt is already active for this Session.')
          if (resumeOperation) throw new Error('Continuation resume was already requested.')
          const lease = this.activeRootAdmissions.get(sessionId)!
          const previous = this.sessionResumeOperations.get(sessionId)
          const admissionCurrent = (): boolean =>
            !cancellation.cancelled &&
            generation === this.initializationGeneration &&
            this.activeRootAdmissions.get(sessionId) === lease
          resumeOperation = (async () => {
            // An older external resume must settle; a resume waiting on our lease must not.
            if (previous && previous.admittedRoot !== lease) {
              await previous.operation.catch(() => undefined)
            }
            cancellation.throwIfCancelled()
            return this.performSessionResume(
              resumeRequest,
              undefined,
              admissionCurrent,
              verifyAttachment
            )
          })()
          lease.resumeOperation = resumeOperation
          void resumeOperation
            .finally(() => {
              if (lease.resumeOperation === resumeOperation) lease.resumeOperation = undefined
            })
            .catch(() => undefined)
          return resumeOperation
        }),
        cancellation.promise
      ])
    } finally {
      validating = false
      // Keep the root lease until a cancelled provider resume has stopped mutating ownership.
      await resumeOperation?.catch(() => undefined)
    }
    cancellation.throwIfCancelled()
  }

  private dispatchPrompt(
    request: AcpPromptRequest,
    acceptance: PromptAcceptance | undefined,
    operation: 'sendPrompt' | 'sendAppContinuation' | 'sendApplicationPrompt',
    pinnedRuntime?: AcpRuntime,
    retainAsLatestUserPrompt = operation === 'sendPrompt',
    attribution?: MessageAttribution,
    onApplicationPromptAdmitted?: (prompt: ReturnType<AcpRuntime['sendPrompt']>) => void,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>,
    runtimeReviewOwner: 'task' | 'renderer' = 'renderer',
    startAdmission?: PromptAcceptance,
    cancellation?: RootAdmissionCancellation,
    beforeSessionWrite?: () => Promise<void>
  ): ReturnType<AcpRuntime['sendPrompt']> {
    let dispatchStarted = false
    const send = async (): ReturnType<AcpRuntime['sendPrompt']> => {
      cancellation?.throwIfCancelled()
      composerSend(request)?.assertAttemptCurrent?.()
      if (
        operation === 'sendPrompt' &&
        this.desktopOpenCode &&
        request.referencedArtifacts?.some(
          (ref) => 'pdfReadingPosition' in ref && ref.pdfReadingPosition
        )
      ) {
        const owner = pinnedRuntime ?? this.findRuntimeForSession(request.sessionId)
        if (owner)
          pinnedRuntime =
            (await this.migrateOpenCodeLiterature(owner, request.sessionId, true, cancellation)) ??
            pinnedRuntime
        cancellation?.throwIfCancelled()
      }
      return this.dispatchAdmittedPrompt(
        request,
        acceptance,
        operation,
        pinnedRuntime,
        retainAsLatestUserPrompt,
        attribution,
        onApplicationPromptAdmitted,
        onPromptAdmitted,
        runtimeReviewOwner,
        startAdmission,
        undefined,
        cancellation,
        beforeSessionWrite
      )
    }
    const dispatch = (): ReturnType<AcpRuntime['sendPrompt']> => {
      dispatchStarted = true
      if (
        startAdmission?.recoverDetached &&
        cancellation &&
        !this.findRuntimeForSession(request.sessionId)
          ?.getSnapshot()
          .sessionIds.includes(request.sessionId)
      ) {
        return this.validateRootAdmission(
          request.sessionId,
          cancellation,
          startAdmission.recoverDetached
        ).then(send)
      }
      return send()
    }
    if (!this.promptDispatchAdmissionGuard) return dispatch()
    const guarded = this.promptDispatchAdmissionGuard(
      request.sessionId,
      dispatch,
      operation === 'sendPrompt'
    )
    return Promise.race([
      guarded,
      cancellation?.promise ?? new Promise<never>(() => undefined)
    ]).catch((error) => {
      if (dispatchStarted && cancellation?.cancelled) {
        return guarded.finally(() => {
          throw error
        })
      }
      if (
        error instanceof SessionPromptAdmissionError ||
        error instanceof DelegateMessagePreAcceptanceError ||
        (error instanceof ApplicationCommandError &&
          (error.code === CODEX_HISTORY_REPLAY_DESTINATION_CHANGED ||
            error.code === 'session-revision-conflict'))
      )
        throw error
      throw new DelegateMessagePreAcceptanceError(
        error instanceof Error ? error.message : String(error),
        error
      )
    })
  }

  private dispatchAdmittedPrompt(
    request: AcpPromptRequest,
    acceptance: PromptAcceptance | undefined,
    operation: 'sendPrompt' | 'sendAppContinuation' | 'sendApplicationPrompt',
    pinnedRuntime?: AcpRuntime,
    retainAsLatestUserPrompt = operation === 'sendPrompt',
    attribution?: MessageAttribution,
    onApplicationPromptAdmitted?: (prompt: ReturnType<AcpRuntime['sendPrompt']>) => void,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>,
    runtimeReviewOwner: 'task' | 'renderer' = 'renderer',
    startAdmission?: PromptAcceptance,
    delegatedMessageId?: string,
    cancellation?: RootAdmissionCancellation,
    beforeSessionWrite?: () => Promise<void>
  ): ReturnType<AcpRuntime['sendPrompt']> {
    if (this.admissionClosedReason()) return this.rejectPromptForQuit()
    const resume = this.sessionResumeOperations.get(request.sessionId)
    const admittedBeforeResume =
      cancellation &&
      resume?.admittedRoot?.cancellation === cancellation &&
      this.activeRootAdmissions.get(request.sessionId) === resume.admittedRoot
    if (this.pendingSessionAdoptions.has(request.sessionId) || (resume && !admittedBeforeResume)) {
      return Promise.reject(new Error('ACP session must finish resuming before sending a prompt'))
    }
    const origin =
      operation === 'sendAppContinuation' && request.provenanceContext?.promptMessageId
        ? this.getLatestUserPrompt(request.sessionId, request.provenanceContext.promptMessageId)
        : undefined
    if (origin?.provenanceContext) {
      request = {
        ...request,
        provenanceContext: { ...origin.provenanceContext, ...request.provenanceContext }
      }
    }
    if (origin?.permissionPrompts) {
      request = { ...request, permissionPrompts: origin.permissionPrompts }
    }
    const owner = pinnedRuntime ?? this.findRuntimeForSession(request.sessionId)
    if (!pinnedRuntime && owner && this.retiredRuntimes.has(owner)) {
      return Promise.reject(new Error('ACP session must resume before sending a prompt'))
    }

    const runtime = this.claimRuntimeAdmission(owner ?? this.getActiveRuntime())
    const admission = this.runtimeAdmissions.get(runtime)
    const notebookOperation = notebookUserOperation(request)
    const notebookAdmission =
      notebookOperation &&
      !notebookOperation.task &&
      (request.notebookSubmission || notebookOperation.retryNotStartedPrompt)
        ? new AbortController()
        : undefined
    const attempt: PendingPromptStart = {
      id: `prompt-attempt-${++this.promptAttemptSequence}`,
      runtime,
      cancelled: false,
      globalCancellationGeneration: this.globalCancellationGeneration,
      startAdmission,
      notebookAdmission
    }
    const pending = this.pendingPromptStarts.get(request.sessionId) ?? []
    pending.push(attempt)
    this.pendingPromptStarts.set(request.sessionId, pending)
    // Legacy callers may omit graph provenance. Give the originating task one stable identity before
    // its first runtime run so an app-owned continuation reuses that identity instead of receiving a
    // second per-run fallback from AcpRuntime.activateArtifactRun().
    let taskRequest: AcpPromptRequest = request.provenanceContext
      ? request
      : {
          ...request,
          provenanceContext: { promptMessageId: `prompt-${randomUUID()}` }
        }
    if (notebookOperation && notebookAdmission)
      taskRequest = withNotebookUserOperation(taskRequest, {
        ...notebookOperation,
        admissionSignal: notebookAdmission.signal
      })
    const activePrompt: ActivePromptRequest = {
      request: taskRequest,
      runtime,
      attemptId: attempt.id,
      acceptance
    }
    this.activePromptRequests.set(request.sessionId, activePrompt)
    const send = composerSend(taskRequest)
    if (send && startAdmission) {
      const assertPending = send.assertAttemptCurrent
      send.assertAttemptCurrent = () => {
        assertPending?.()
        if (
          attempt.cancelled ||
          attempt.globalCancellationGeneration !== this.globalCancellationGeneration ||
          this.activePromptRequests.get(request.sessionId) !== activePrompt
        )
          throw new Error('The send attempt is no longer current.')
      }
      send.onDispatched = startAdmission.resolve
    }
    if (retainAsLatestUserPrompt) this.latestPromptRequests.set(request.sessionId, taskRequest)
    const originatingPromptId = taskRequest.provenanceContext?.promptMessageId
    let settlementLeaseId: string | undefined
    const endRootTurn = async (clean: boolean): Promise<void> => {
      if (!originatingPromptId) return
      await this.delegatedWork
        ?.rootTurnEnded?.({
          sessionId: request.sessionId,
          originatingPromptId,
          clean,
          ...(settlementLeaseId ? { leaseId: settlementLeaseId } : {})
        })
        .catch(() => undefined)
    }
    // Admission includes delegate settlement before Runtime acquires its prompt lease.
    return runtime.withPromptAdmission(() => {
      const settlementStart = originatingPromptId
        ? this.delegatedWork
            ?.rootTurnStarted?.({
              sessionId: request.sessionId,
              originatingPromptId
            })
            .catch(() => undefined)
        : undefined
      const admitPrompt = onPromptAdmitted
        ? async (): Promise<AcpPromptRequest['provenanceContext']> => {
            const provenanceContext = await onPromptAdmitted()
            if (provenanceContext) taskRequest.provenanceContext = provenanceContext
            return provenanceContext
          }
        : undefined
      const prompt = Promise.resolve(settlementStart).then((leaseId) => {
        settlementLeaseId = leaseId
        cancellation?.throwIfCancelled()
        if (
          attempt.globalCancellationGeneration !== this.globalCancellationGeneration ||
          attempt.cancelled ||
          this.activePromptRequests.get(request.sessionId) !== activePrompt
        ) {
          throw new DelegateMessagePreAcceptanceError(
            'ACP prompt start was superseded before provider dispatch'
          )
        }
        if (operation === 'sendApplicationPrompt') {
          return runtime.sendApplicationPrompt(taskRequest, attribution!, {
            promptAttemptId: attempt.id,
            onPromptAdmitted: admitPrompt,
            beforeSessionWrite
          })
        }
        if (operation === 'sendPrompt') {
          if (runtimeReviewOwner === 'task') {
            return runtime.sendPrompt(taskRequest, attempt.id, admitPrompt, runtimeReviewOwner)
          }
          return admitPrompt
            ? runtime.sendPrompt(taskRequest, attempt.id, admitPrompt)
            : runtime.sendPrompt(taskRequest, attempt.id)
        }
        return delegatedMessageId
          ? runtime.sendAppContinuation(taskRequest, attempt.id, undefined, delegatedMessageId)
          : runtime.sendAppContinuation(taskRequest, attempt.id)
      })
      onApplicationPromptAdmitted?.(prompt)
      return prompt
        .then(async (response) => {
          await endRootTurn(response?.stopReason !== 'cancelled')
          return response
        })
        .catch(async (error: unknown) => {
          await endRootTurn(false)
          if (
            operation === 'sendPrompt' &&
            this.promptAdmissionClosedForQuit &&
            this.providerShutdownStartedForQuit &&
            this.durableQuitDetachedSessionIds.has(request.sessionId)
          ) {
            return { stopReason: 'cancelled' as const }
          }
          throw error
        })
        .finally(() => {
          this.durableQuitDetachedSessionIds.delete(request.sessionId)
          this.removePendingPromptStart(request.sessionId, attempt)
          if (this.activePromptRequests.get(request.sessionId) === activePrompt) {
            this.activePromptRequests.delete(request.sessionId)
          }
          if (this.runtimeAdmissions.get(runtime) === admission) runtime.requestIdleRelease()
        })
    })
  }

  async steerFollowUp(request: AcpSteerFollowUpRequest): Promise<AcpSteerFollowUpResult> {
    let dispatched = false
    try {
      return await this.admitFollowUp(request, (runtime, isCurrent) => {
        dispatched = true
        return runtime.steerFollowUp(request, isCurrent)
      })
    } catch (error) {
      if (dispatched) throw error
      log.info('native follow-up admission refused', { sessionId: request.sessionId })
      return { injected: false, reason: 'prompt-required' }
    }
  }

  private async admitFollowUp(
    request: AcpSteerFollowUpRequest,
    send: (runtime: AcpRuntime, isCurrent: () => boolean) => Promise<AcpSteerFollowUpResult>
  ): Promise<AcpSteerFollowUpResult> {
    this.assertPromptAdmissionOpen()
    const owner = this.findRuntimeForSession(request.sessionId)
    if (!owner) return { injected: false, reason: 'no-live-turn' }
    const capturedTurn = owner.captureSteeringTurn(request.sessionId)
    await this.waitForInitialization()
    this.assertPromptAdmissionOpen()
    await this.promptAdmissionGuard?.(request.sessionId)
    this.assertPromptAdmissionOpen()
    const dispatch = (): Promise<AcpSteerFollowUpResult> => {
      const runtime = this.findRuntimeForSession(request.sessionId)
      if (runtime !== owner || !capturedTurn())
        return Promise.resolve({ injected: false, reason: 'no-live-turn' })
      const isCurrent = (): boolean => {
        if (this.findRuntimeForSession(request.sessionId) !== runtime) return false
        if (!capturedTurn()) return false
        const expected = request.agentTarget
        if (!expected) return true
        const actual = this.runtimeTargets.get(runtime)
        const liveEffort = runtime.getSessionReasoningEffort(request.sessionId)
        // The runtime records the applied effort value, while the target may carry a `model:` prefix.
        const effortMatches =
          liveEffort === undefined
            ? actual?.reasoningEffort === expected.reasoningEffort
            : liveEffort ===
              (toLiveCodexEffort(expected.reasoningEffort) ?? expected.reasoningEffort)
        return (
          actual !== undefined &&
          actual.frameworkId === expected.frameworkId &&
          actual.providerId === expected.providerId &&
          actual.model === expected.model &&
          effortMatches
        )
      }
      if (!isCurrent()) return Promise.resolve({ injected: false, reason: 'prompt-required' })
      return send(runtime, isCurrent)
    }
    return this.promptDispatchAdmissionGuard
      ? this.promptDispatchAdmissionGuard(request.sessionId, dispatch, true)
      : dispatch()
  }

  hasPendingSideChatInteraction(sessionId: string): boolean {
    return this.runtimeForSession(sessionId).hasPendingSideChatInteraction(sessionId)
  }

  async steerSideChatAdvisory(
    request: AcpSteerFollowUpRequest
  ): ReturnType<AcpRuntime['steerSideChatAdvisory']> {
    this.assertPromptAdmissionOpen()
    await this.waitForInitialization()
    this.assertPromptAdmissionOpen()
    const dispatch = (): ReturnType<AcpRuntime['steerSideChatAdvisory']> =>
      this.runtimeForSession(request.sessionId).steerSideChatAdvisory(request)
    return this.promptDispatchAdmissionGuard
      ? this.promptDispatchAdmissionGuard(request.sessionId, dispatch)
      : dispatch()
  }

  async cancelPrompt(request: RuntimeCancelPromptRequest): Promise<AcpRuntimeState> {
    if (request.scope === 'subagents') {
      await this.delegatedWork?.stopActiveBranch?.(request.sessionId)
      return this.getState()
    }
    const initiatingTurnMessageId = this.activePromptRequests.get(request.sessionId)?.request
      .provenanceContext?.promptMessageId
    const cancelledAdmission = this.activeRootAdmissions.get(request.sessionId)
    // Production delegated-work establishes its admission fence synchronously before this call
    // returns a Promise. Keep the pinned child stops in flight so a cleanup failure cannot prevent
    // the root Attempt from being invalidated and cancelled.
    const delegatedCancellation = initiatingTurnMessageId
      ? (this.delegatedWork?.cancelTurn?.(request.sessionId, initiatingTurnMessageId) ??
        Promise.resolve())
      : Promise.resolve()
    this.invalidateSessionTurn(request.sessionId)
    const [rootCancellation, childCancellation] = await Promise.allSettled([
      Promise.resolve().then(async () => {
        const runtime = this.runtimeForSession(request.sessionId)
        const drainShell =
          request.userInitiated && runtime.isNotebookShellDraining?.(request.sessionId)
        await runtime.cancelPrompt(request)
        if (drainShell) await this.waitForSessionDrain(runtime, request.sessionId)
      }),
      delegatedCancellation
    ])
    cancelledAdmission?.release()
    if (rootCancellation.status === 'rejected') throw rootCancellation.reason
    if (childCancellation.status === 'rejected') throw childCancellation.reason
    return this.getState()
  }

  async stopPromptForHandoff(sessionId: string): Promise<void> {
    // Supersede the old turn exactly like user cancellation, but do not emit the user-generation
    // cancellation callback: that callback marks the approved handoff itself cancelled.
    const cancelledAdmission = this.activeRootAdmissions.get(sessionId)
    this.invalidateSessionTurn(sessionId, false)
    await this.runtimeForSession(sessionId).cancelPrompt({ sessionId })
    cancelledAdmission?.release()
  }

  // Resolves only when the coordinator no longer owns either a pending prompt start or an attached
  // runtime interaction for this app session. This is the explicit ownership-release acknowledgement
  // used by specialist handoff; a cancel request returning is deliberately not sufficient.
  async waitForSessionInteractionRelease(sessionId: string): Promise<void> {
    if (!this.hasSessionInteraction(sessionId)) return
    await new Promise<void>((resolve) => {
      const waiters = this.interactionReleaseWaiters.get(sessionId) ?? new Set<() => void>()
      waiters.add(resolve)
      this.interactionReleaseWaiters.set(sessionId, waiters)
      this.notifyInteractionRelease(sessionId)
    })
  }

  private pendingDeletionRuntime(sessionId: string): AcpRuntime | undefined {
    return Array.from(this.runtimes).find((runtime) =>
      runtime.hasPendingProviderDeletion(sessionId)
    )
  }

  pendingDeletionProjectId(sessionId: string): string | undefined {
    return this.pendingDeletionRuntime(sessionId)?.liveSessionProjectId(sessionId)
  }

  async deleteSession(request: AcpDeleteSessionRequest): Promise<AcpRuntimeState> {
    this.preparedElicitationContinuations.delete(request.sessionId)
    const queuedResume = this.sessionResumeOperations.get(request.sessionId)
    if (queuedResume) queuedResume.invalidated = true
    this.invalidateSessionTurn(request.sessionId)
    this.cancelRootAdmissions(request.sessionId)
    this.teardownCallbacks.onSessionDeleteStarted?.(request.sessionId)
    this.activePromptRequests.delete(request.sessionId)
    this.pendingResumeReconciliations.delete(request.sessionId)
    // A failed archive releases live routing. Only explicit deletion may find that
    // detached owner again, and a newly attached generation always takes precedence.
    const runtime =
      this.findRuntimeForSession(request.sessionId) ??
      this.pendingDeletionRuntime(request.sessionId) ??
      this.getActiveRuntime()
    const ownedBeforeDelete = this.sessionRuntimes.get(request.sessionId) === runtime
    try {
      await this.delegatedWork?.deleteSession(request.sessionId)
      await this.teardownCallbacks.beforeSessionDelete?.(request.sessionId)
      await runtime.deleteSession(request)
      this.sessionWriterTransfers.delete(request.sessionId)
    } catch (error) {
      this.teardownCallbacks.afterSessionDelete?.(request.sessionId, true)
      throw error
    }
    const ownerAfterDelete = this.sessionRuntimes.get(request.sessionId)
    const retained = ownerAfterDelete !== undefined && ownerAfterDelete !== runtime
    // Attached deletes emit a runtime state change, whose reconciliation already notifies exactly once.
    // Detached cleanup deliberately emits no state, so complete its session-scoped teardown here. A
    // concurrent resume may have transferred the same app session to a new generation while the old
    // agent delete was in flight; preserve that new owner and its connection status in full.
    if (ownerAfterDelete === runtime || (!ownerAfterDelete && !ownedBeforeDelete)) {
      this.setSessionRuntime(request.sessionId, undefined)
      this.sessionConnectionStatuses.delete(request.sessionId)
      this.latestPromptRequests.delete(request.sessionId)
      this.clearApplicationSessionEvents(request.sessionId)
      this.onSessionUnavailable?.(request.sessionId)
    }
    this.teardownCallbacks.afterSessionDelete?.(request.sessionId, retained)
    await this.retireUnusedTargetedRuntime(runtime)
    return this.getState()
  }

  getTaskPermissions(
    sessionId: string,
    promptMessageId: string
  ): ReturnType<AcpRuntime['getTaskPermissions']> {
    return this.sessionRuntimes.get(sessionId)?.getTaskPermissions(sessionId, promptMessageId) ?? []
  }

  get delegateInteractions(): RootDelegatedWorkControl['taskInteractions'] {
    return this.delegatedWork?.taskInteractions
  }

  respondTaskPermission(
    ...args: Parameters<AcpRuntime['respondTaskPermission']>
  ): Promise<boolean> {
    return (
      this.sessionRuntimes.get(args[0])?.respondTaskPermission(...args) ?? Promise.resolve(false)
    )
  }

  restoreTaskPermission(
    ...args: Parameters<AcpRuntime['restoreTaskPermission']>
  ): Promise<boolean> {
    return this.runtimeForSession(args[0].sessionId).restoreTaskPermission(...args)
  }

  async respondToPermission(response: AcpPermissionResponse): Promise<AcpRuntimeState> {
    if (this.delegatedWork && (await this.delegatedWork.respondToPermission(response))) {
      return this.getState()
    }
    const runtime =
      this.permissionRuntimes.get(response.requestId) ??
      Array.from(this.runtimes).find((candidate) =>
        candidate
          .getSnapshot()
          .pendingPermissions.some((request) => request.requestId === response.requestId)
      ) ??
      (response.restored ? this.sessionRuntimes.get(response.restored.sessionId) : undefined) ??
      this.getActiveRuntime()
    try {
      await runtime.respondToPermission(response)
    } finally {
      this.permissionRuntimes.delete(response.requestId)
    }
    return this.getState()
  }

  async respondToElicitation(response: ElicitationResponse): Promise<AcpRuntimeState> {
    const sessionId = response.request?.sessionId
    const continuePrepared =
      !!sessionId &&
      !response.prepareContinuation &&
      this.preparedElicitationContinuations.get(sessionId) === response.requestId
    if (continuePrepared) this.preparedElicitationContinuations.delete(sessionId!)
    const runtime =
      Array.from(this.runtimes).find((candidate) =>
        candidate
          .getSnapshot()
          .pendingElicitations?.some((request) => request.requestId === response.requestId)
      ) ??
      (response.request ? this.findRuntimeForSession(response.request.sessionId) : undefined) ??
      this.getActiveRuntime()
    await runtime.respondToElicitation(response, continuePrepared)
    if (response.prepareContinuation && sessionId) {
      this.preparedElicitationContinuations.set(sessionId, response.requestId)
    }
    return this.getState()
  }

  listTaskQuestions(sessionId: string): ReturnType<AcpRuntime['listTaskQuestions']> {
    return this.findRuntimeForSession(sessionId)?.listTaskQuestions(sessionId) ?? []
  }

  respondToTaskQuestion(
    input: Parameters<AcpRuntime['respondToTaskQuestion']>[0]
  ): ReturnType<AcpRuntime['respondToTaskQuestion']> {
    return this.runtimeForSession(input.request.sessionId).respondToTaskQuestion(input)
  }

  getPermissionPrompts(sessionId: string): 'none' | undefined {
    return (
      this.activePromptRequests.get(sessionId)?.request.permissionPrompts ??
      this.findRuntimeForSession(sessionId)?.getPermissionPrompts(sessionId)
    )
  }

  async requestUserInput(input: AgentUserChoiceRequest): Promise<AgentUserChoiceResult> {
    return this.runtimeForSession(input.sessionId).requestUserInput(input)
  }

  // Keeps an app-owned approval on the runtime that owns the conversation, so the existing ACP
  // broker/card can be used across framework generations without a parallel responder path.
  networkApprovalRecordStatus(
    projectId: string,
    sessionId: string,
    recordId: string
  ): Promise<NetworkApprovalRecordStatus | undefined> {
    return this.runtimeForSession(sessionId).networkApprovalRecordStatus(
      projectId,
      sessionId,
      recordId
    )
  }

  async requestAppApproval(input: {
    sessionId: string
    title: string
    rawInput: unknown
    signal?: AbortSignal
  }): Promise<boolean> {
    return this.runtimeForSession(input.sessionId).requestAppApproval(input)
  }

  async requestAppPermission(input: AppPermissionRequest): Promise<string | undefined> {
    const isFolderApproval =
      input.rawInput !== null &&
      typeof input.rawInput === 'object' &&
      !Array.isArray(input.rawInput) &&
      'notebookFolderApproval' in input.rawInput
    if (isFolderApproval) {
      return this.findRuntimeForSession(input.sessionId)?.requestAppPermission(input)
    }
    return this.runtimeForSession(input.sessionId).requestAppPermission(input)
  }

  permissionProfileForApproval(sessionId: string): PermissionProfileId | undefined {
    return this.findRuntimeForSession(sessionId)?.permissionProfileForApproval(sessionId)
  }

  hasFullAccess(sessionId: string): boolean {
    return this.findRuntimeForSession(sessionId)?.hasFullAccess(sessionId) ?? false
  }

  subscribeFullAccess(sessionId: string, listener: (allowed: boolean) => void): () => void {
    let previous = this.hasFullAccess(sessionId)
    let owner: AcpRuntime | undefined
    let unsubscribeRuntime: (() => void) | undefined
    let active = true
    const notify = (): void => {
      if (!active) return
      const allowed = this.sessionRuntimes.get(sessionId)?.hasFullAccess(sessionId) ?? false
      if (allowed === previous) return
      previous = allowed
      listener(allowed)
    }
    const rebind = (): void => {
      const next = this.sessionRuntimes.get(sessionId)
      if (!active || owner === next) return
      unsubscribeRuntime?.()
      owner = next
      unsubscribeRuntime = next?.subscribeFullAccess(sessionId, () => {
        if (owner === next && this.sessionRuntimes.get(sessionId) === next) notify()
      })
      notify()
    }
    const subscriptions = this.fullAccessSubscriptions.get(sessionId) ?? new Set()
    subscriptions.add(rebind)
    this.fullAccessSubscriptions.set(sessionId, subscriptions)
    rebind()
    return () => {
      if (!active) return
      active = false
      unsubscribeRuntime?.()
      subscriptions.delete(rebind)
      if (!subscriptions.size) this.fullAccessSubscriptions.delete(sessionId)
    }
  }

  async setPermissionProfile(request: AcpSetPermissionProfileRequest): Promise<AcpRuntimeState> {
    await this.runtimeForSession(request.sessionId).setPermissionProfile(request)
    // Superseded requests can resolve without committing. Never forward a stale upgrade.
    if (
      this.delegatedWork &&
      this.permissionProfileForApproval(request.sessionId) === request.profile
    ) {
      await this.delegatedWork.setPermissionProfile(request.sessionId, request.profile)
    }
    return this.getState()
  }

  setMemoryEnabled(sessionId: string, enabled: boolean): void {
    this.runtimeForSession(sessionId).setMemoryEnabled(sessionId, enabled)
  }

  async revokePermissionGrant(request: AcpRevokePermissionGrantRequest): Promise<AcpRuntimeState> {
    await this.runtimeForSession(request.sessionId).revokePermissionGrant(request)
    return this.getState()
  }

  notifyPermissionGrantsChanged(): void {
    this.emitState()
  }

  // A framework change takes effect for every future turn and workflow. The old generations stay alive
  // until their active prompts and workflow leases finish; idle sessions resume on demand. Managed
  // runtime removal can scope this invalidation to the removed framework while still rotating the
  // default generation whose selected backend changed.
  async requestAgentFrameworkSwitch(frameworkId?: AgentFrameworkId): Promise<void> {
    if (!frameworkId) {
      await this.retireRuntimeGenerations(this.runtimes, 'global-invalidation')
      return
    }

    const affected = new Set(this.runtimeGenerationsForFramework(frameworkId))
    if (this.activeRuntime) affected.add(this.activeRuntime)
    await this.retireRuntimeGenerations(affected, 'scoped-invalidation')
  }

  // Provider edits reconnect default generations only when the default is affected, plus every
  // live targeted generation pinned to that provider. Retiring generations stay on their old settings
  // while active workflows drain.
  async requestProviderReconnect(
    providerIds?: readonly string[],
    includeDefault = true
  ): Promise<void> {
    const affected = new Set<AcpRuntime>()
    if (includeDefault) {
      // Isolating a default Session consumes activeRuntime, but the owner still uses default settings.
      for (const runtime of this.runtimes) {
        if (!this.runtimeTargets.has(runtime) && !this.retiredRuntimes.has(runtime)) {
          affected.add(runtime)
        }
      }
      if (affected.size === 0) affected.add(this.getActiveRuntime())
    }
    if (providerIds) {
      for (const runtime of this.runtimes) {
        if (
          !this.retiredRuntimes.has(runtime) &&
          providerIds.includes(this.runtimeTargets.get(runtime)?.providerId ?? '')
        ) {
          affected.add(runtime)
        }
      }
    }
    await Promise.all(Array.from(affected, (runtime) => runtime.requestProviderReconnect()))
  }

  async requestSkillsReload(): Promise<void> {
    // Skills and connector tools are captured by every runtime generation, including generations
    // pinned to an explicit Session target.
    await this.retireRuntimeGenerations(this.runtimes, 'skills')
  }

  async requestShellCapabilityRefresh(): Promise<void> {
    // Shell binding, tool documentation, RPC routing and permission qualifiers are captured by every
    // generation, including explicit provider/model targets. Retire them as one global capability
    // epoch so a prompt admitted immediately after this Promise settles cannot use the old backend.
    await this.retireRuntimeGenerations(this.runtimes, 'shell-capabilities')
  }

  async requestImageCapabilityRefresh(): Promise<void> {
    await this.retireRuntimeGenerations(this.runtimes, 'image-capabilities')
  }

  async requestProjectAgentContextReload(projectId: string): Promise<void> {
    // Context is captured during Session setup. Shared generations still retire together,
    // but generations serving only unrelated Projects can keep their Sessions connected.
    const affected = new Set<AcpRuntime>()
    for (const [sessionId, runtime] of this.sessionRuntimes) {
      if (runtime.liveSessionProjectId(sessionId) === projectId) affected.add(runtime)
    }
    // A resume may have captured context before publishing any live Session. Its request's
    // Project identity must participate even while the prior owner remains authoritative.
    for (const pending of this.pendingSessionAdoptions.values()) {
      if (pending.projectId === projectId) affected.add(pending.runtime)
    }
    for (const pending of this.pendingSessionCreations) {
      if (pending.projectId === projectId) affected.add(pending.runtime)
    }
    await this.retireRuntimeGenerations(affected, 'project-context')
  }

  async requestSkillsReloadForFramework(frameworkId: AgentFrameworkId): Promise<void> {
    // A framework-scoped derived asset must not rotate an unrelated backend generation. An empty
    // generation has no session holding stale assets; its first Session will provision from the
    // current source of truth without an explicit reload.
    await this.retireRuntimeGenerations(
      this.runtimeGenerationsForFramework(frameworkId),
      'framework-skills'
    )
  }

  async applyReasoningEffortChange(effort: ResolvedReasoningEffort): Promise<boolean> {
    // The settings layer resolved this value against the currently selected model. Retiring
    // generations stay pinned to their own provider/model and therefore must not receive a value
    // resolved for a different model profile.
    return this.getActiveRuntime().applyReasoningEffortChange(effort)
  }

  async applyModelChange(target: AgentModelChangeTarget): Promise<boolean> {
    return this.getActiveRuntime().applyModelChange(target)
  }

  writeArtifactForCurrentRun(
    sessionId: string,
    input: Parameters<AcpRuntime['writeArtifactForCurrentRun']>[1]
  ): ReturnType<AcpRuntime['writeArtifactForCurrentRun']> {
    return this.runtimeForSession(sessionId).writeArtifactForCurrentRun(sessionId, input)
  }

  async withActivity<T>(
    options: AcpRuntimeActivityOptions,
    work: (runtime: AcpRuntimeActivity) => Promise<T>
  ): Promise<T> {
    this.assertPromptAdmissionOpen()
    const runtime = await this.runtimeForTarget(
      options.session?.agentTarget,
      options.session?.sessionId,
      options.session?.cwd,
      options.session
    )
    const scopedRuntime = this.createScopedActivityRuntime(runtime, options)

    this.runtimeActivityCounts.set(runtime, (this.runtimeActivityCounts.get(runtime) ?? 0) + 1)
    try {
      return await runtime.withActivity(options, async () => {
        const sessionId = options.session?.sessionId
        const owner = sessionId && this.findRuntimeForSession(sessionId)
        if (
          sessionId &&
          owner &&
          owner !== runtime &&
          owner.isSessionUsingFramework(sessionId, 'codebuddy')
        ) {
          // A reviewer can connect the replacement before requesting a lazy primary resume.
          await this.waitForSessionInteractionRelease(sessionId)
          await this.waitForSessionDrain(owner, sessionId)
        }
        this.assertPromptAdmissionOpen()
        return work(scopedRuntime)
      })
    } finally {
      this.runtimeActivityCounts.set(runtime, this.runtimeActivityCounts.get(runtime)! - 1)
      try {
        await scopedRuntime.releaseReviewer()
      } finally {
        if (this.isolatedRuntimes.has(runtime)) await this.retireUnusedTargetedRuntime(runtime)
      }
    }
  }

  async buildReviewerSession(
    request: Parameters<AcpRuntime['buildReviewerSession']>[0]
  ): ReturnType<AcpRuntime['buildReviewerSession']> {
    return this.buildReviewerSessionOnRuntime(
      this.claimRuntimeAdmission(this.getActiveRuntime()),
      request
    )
  }

  disposeReviewerSession(session: ActiveSession): ReturnType<AcpRuntime['disposeReviewerSession']> {
    const runtime = this.reviewerRuntimes.get(session) ?? this.getActiveRuntime()
    this.reviewerRuntimes.delete(session)
    return runtime.disposeReviewerSession(session)
  }

  private createScopedActivityRuntime(
    runtime: AcpRuntime,
    options: AcpRuntimeActivityOptions
  ): AcpRuntimeActivity & { releaseReviewer(): Promise<void> } {
    let resumeInFlight: Promise<boolean> | undefined
    let reviewer = runtime

    const ensureActivitySession = async (sessionId: string): Promise<boolean> => {
      const session = options.session
      if (!session || session.sessionId !== sessionId) return false
      if (runtime.getSnapshot().sessionIds.includes(sessionId)) return false

      if (!resumeInFlight) {
        const resumeRequest: AcpResumeSessionRequest = {
          sessionId: session.sessionId,
          cwd: session.cwd,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          ...(session.permissionProfile ? { permissionProfile: session.permissionProfile } : {}),
          memoryEnabled: session.memoryEnabled !== false,
          ...(session.previousFrameworkId
            ? { previousFrameworkId: session.previousFrameworkId }
            : {}),
          ...(session.previousBackendId ? { previousBackendId: session.previousBackendId } : {}),
          ...(session.specialistId ? { specialistId: session.specialistId } : {}),
          ...(session.specialistBindingPending === true ? { specialistBindingPending: true } : {}),
          ...(session.providerSessionId ? { providerSessionId: session.providerSessionId } : {}),
          ...(session.providerContinuityToken
            ? { providerContinuityToken: session.providerContinuityToken }
            : {}),
          ...(session.agentTarget ? { agentTarget: session.agentTarget } : {})
        }
        // Background work remains pinned to its admitted generation, but writer release,
        // adoption, retry identity, and persistence observation belong to the coordinator.
        resumeInFlight = this.resumeSessionOnRuntime(resumeRequest, runtime).then((response) =>
          Boolean(response.contextReset)
        )
      }

      return resumeInFlight
    }

    return {
      captureBackend: () => reviewer.captureBackend(),
      beginProviderTurnObservation: (input) => reviewer.beginProviderTurnObservation(input),
      buildReviewerSession: async (request) => {
        this.assertPromptAdmissionOpen()
        request.signal?.throwIfAborted()
        const session = options.session
        let target = this.runtimeTargets.get(runtime) ?? session?.agentTarget
        const attached = session && runtime.getSessionFramework(session.sessionId)
        // A restored Session can be reviewed before its first prompt attaches it.
        const framework =
          target?.frameworkId ??
          attached ??
          (session && this.isolatedRuntimes.has(runtime)
            ? runtime.getSnapshot().status === 'connected'
              ? runtime.captureBackend().framework?.id
              : await this.configuredFramework?.()
            : undefined)
        this.assertPromptAdmissionOpen()
        request.signal?.throwIfAborted()
        // A primary prompt can arrive after review starts. CodeBuddy can stall both
        // turns even when the primary was idle at admission, so never borrow it.
        if (reviewer === runtime && session && framework === 'codebuddy') {
          if (!target && attached) {
            const current = runtime.captureSessionModel(session.sessionId)
            const backend = current?.backend ?? runtime.captureBackend()
            if (!backend.providerId) throw new Error('CodeBuddy Reviewer target unavailable.')
            target = {
              frameworkId: 'codebuddy',
              providerId: backend.providerId,
              model: current?.appliedModel ?? backend.context.model ?? backend.session.model,
              reasoningEffort: backend.session.effort
                ? `model:${backend.session.effort}`
                : 'default'
            }
          }
          const profile = {
            projectId: session.projectId?.trim() || DEFAULT_ARTIFACT_PROJECT_ID,
            sessionId: randomUUID()
          }
          reviewer = this.addRuntime(target, profile, true)
          this.unpublishedCodeBuddyProfiles.set(reviewer, profile)
          this.isolatedRuntimes.add(reviewer)
        }
        return this.buildReviewerSessionOnRuntime(reviewer, request)
      },
      releaseReviewer: async () => {
        if (reviewer === runtime) return
        await this.retireUnusedTargetedRuntime(reviewer)
        if (reviewer.cleanupConfirmed) await this.removeReviewerProfile(reviewer)
      },
      disposeReviewerSession: (session) => {
        const owner = this.reviewerRuntimes.get(session) ?? reviewer
        this.reviewerRuntimes.delete(session)
        return owner.disposeReviewerSession(session)
      },
      sendPrompt: async (request) => {
        return this.linearizeRootAdmission(request.sessionId, async (cancellation) => {
          this.assertPromptAdmissionOpen()
          const contextReset = await Promise.race([
            ensureActivitySession(request.sessionId),
            cancellation.promise
          ])
          cancellation.throwIfCancelled()
          await Promise.race([
            this.promptAdmissionGuard?.(request.sessionId) ?? Promise.resolve(),
            cancellation.promise
          ])
          cancellation.throwIfCancelled()
          const historyPreamble = options.session?.historyPreamble
          return this.dispatchPrompt(
            contextReset
              ? {
                  ...request,
                  contextReset: true,
                  ...(historyPreamble && !request.historyPreamble ? { historyPreamble } : {})
                }
              : request,
            undefined,
            'sendPrompt',
            runtime,
            false,
            undefined,
            undefined,
            undefined,
            'renderer',
            undefined,
            cancellation
          )
        })
      },
      sendApplicationPrompt: (request, attribution, admission) =>
        this.linearizeRootAdmission(request.sessionId, async (cancellation) => {
          this.assertPromptAdmissionOpen()
          const contextReset = await Promise.race([
            ensureActivitySession(request.sessionId),
            cancellation.promise
          ])
          cancellation.throwIfCancelled()
          await Promise.race([
            this.promptAdmissionGuard?.(request.sessionId) ?? Promise.resolve(),
            cancellation.promise
          ])
          cancellation.throwIfCancelled()
          const historyPreamble = options.session?.historyPreamble
          return this.dispatchPrompt(
            contextReset
              ? {
                  ...request,
                  contextReset: true,
                  ...(historyPreamble && !request.historyPreamble ? { historyPreamble } : {})
                }
              : request,
            undefined,
            'sendApplicationPrompt',
            runtime,
            false,
            attribution,
            undefined,
            admission?.onPromptAdmitted,
            'renderer',
            undefined,
            cancellation
          )
        })
    }
  }

  private async removeReviewerProfile(runtime: AcpRuntime): Promise<void> {
    // Primary profiles have a routing key and can be published by a pending create.
    if (this.runtimeTargetKeys.has(runtime)) return
    const profile = this.unpublishedCodeBuddyProfiles.get(runtime)
    if (!profile) return
    await this.removeRetiredReviewerProfile(profile)
    this.unpublishedCodeBuddyProfiles.delete(runtime)
  }

  private removeRetiredReviewerProfile(profile: CodeBuddySessionProfile): Promise<void> {
    const pending = this.pendingReviewerRemovals.get(profile)
    if (pending) return pending
    const removal = this.tryRemoveReviewerProfile(profile).then((removed) => {
      if (removed) this.pendingReviewerRemovals.delete(profile)
      else this.pendingReviewerRemovals.set(profile, undefined)
    })
    this.pendingReviewerRemovals.set(profile, removal)
    return removal
  }

  private async tryRemoveReviewerProfile(profile: CodeBuddySessionProfile): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.teardownCallbacks.removeUnpublishedCodeBuddyProfile?.(profile)
        return true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (attempt >= 4 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY')) {
          log.warn('CodeBuddy Reviewer profile cleanup failed', diagnosticErrorFields(error))
          return false
        }
        await delay(100 * (attempt + 1))
      }
    }
  }

  private async buildReviewerSessionOnRuntime(
    runtime: AcpRuntime,
    request: Parameters<AcpRuntime['buildReviewerSession']>[0]
  ): ReturnType<AcpRuntime['buildReviewerSession']> {
    this.assertPromptAdmissionOpen()
    request.signal?.throwIfAborted()
    const built = await runtime.buildReviewerSession(request)
    if (request.signal?.aborted || this.admissionClosedReason()) {
      try {
        runtime.disposeReviewerSession(built.session)
      } finally {
        request.signal?.throwIfAborted()
        this.assertPromptAdmissionOpen()
      }
    }
    this.reviewerRuntimes.set(built.session, runtime)
    return built
  }

  private async waitForInitialization(): Promise<void> {
    const generation = this.initializationGeneration
    await this.initializationBarrier
    if (generation !== this.initializationGeneration) {
      throw new Error('ACP initialization request was superseded.')
    }
  }

  private supersedeInitializationRequests(): void {
    this.initializationGeneration += 1
    for (const queue of this.sessionResumeOperations.values()) queue.invalidated = true
    this.sessionResumeOperations.clear()
  }

  // A committed quit latches admission closed; a live (non-abandoned) teardown only pauses it.
  private admissionClosedReason(): 'quit' | 'settling' | undefined {
    if (this.promptAdmissionClosedForQuit || this.updateAdmissionHolds > 0) return 'quit'
    return hasPendingLifecycleSettlement() ? 'settling' : undefined
  }

  private admissionClosedError(reason: 'quit' | 'settling'): Error {
    return new Error(
      reason === 'quit'
        ? 'Open-Science is quitting, so new messages cannot be sent.'
        : 'Open-Science is finishing a background cleanup. Try sending again in a moment.'
    )
  }

  private assertPromptAdmissionOpen(): void {
    const reason = this.admissionClosedReason()
    if (reason) throw this.admissionClosedError(reason)
  }

  private rejectPromptForQuit(): Promise<never> {
    return Promise.reject(this.admissionClosedError(this.admissionClosedReason() ?? 'quit'))
  }

  private invalidateSessionTurn(sessionId: string, notifyCancellation = true): void {
    for (const pending of this.pendingComposerStarts.get(sessionId) ?? []) pending.abort()
    if (notifyCancellation) this.handoffOutcomeGenerations.delete(sessionId)
    const admission = this.activeRootAdmissions.get(sessionId)
    if (admission?.resumeOperation) {
      admission.cancellation.cancelled = true
      admission.cancellation.reject?.(
        new DelegateMessagePreAcceptanceError('Continuation resume was cancelled before dispatch')
      )
    }
    for (const attempt of this.pendingPromptStarts.get(sessionId) ?? []) {
      attempt.cancelled = true
      attempt.notebookAdmission?.abort()
      attempt.startAdmission?.reject(
        new DelegateMessagePreAcceptanceError(
          'ACP prompt start was cancelled before runtime turn admission'
        )
      )
    }
    this.pendingPromptStarts.delete(sessionId)
    const activePrompt = this.activePromptRequests.get(sessionId)
    if (activePrompt && activePrompt.turnToken === undefined) {
      this.activePromptRequests.delete(sessionId)
    }
    this.notifyInteractionRelease(sessionId)
    if (notifyCancellation) this.teardownCallbacks.onSessionCancellationRequested?.(sessionId)
  }

  private invalidateAllSessionTurns(): void {
    for (const starts of this.pendingComposerStarts.values())
      for (const pending of starts) pending.abort()
    this.globalCancellationGeneration += 1
    for (const attempts of this.pendingPromptStarts.values()) {
      for (const attempt of attempts) {
        attempt.notebookAdmission?.abort()
        attempt.startAdmission?.reject(
          new DelegateMessagePreAcceptanceError(
            'ACP prompt start was superseded before runtime turn admission'
          )
        )
      }
    }
    this.teardownCallbacks.onAllSessionsCancellationRequested?.()
  }

  private takePendingPromptStart(
    sessionId: string,
    runtime: AcpRuntime,
    attemptId: string | undefined
  ): PendingPromptStart | undefined {
    if (!attemptId) return undefined
    const pending = this.pendingPromptStarts.get(sessionId)
    if (!pending) return undefined
    const index = pending.findIndex(
      (attempt) => attempt.runtime === runtime && attempt.id === attemptId
    )
    if (index < 0) return undefined
    const [attempt] = pending.splice(index, 1)
    if (pending.length === 0) this.pendingPromptStarts.delete(sessionId)
    return attempt
  }

  private removePendingPromptStart(sessionId: string, attempt: PendingPromptStart): void {
    const pending = this.pendingPromptStarts.get(sessionId)
    if (!pending) return
    const index = pending.indexOf(attempt)
    if (index >= 0) pending.splice(index, 1)
    if (pending.length === 0) this.pendingPromptStarts.delete(sessionId)
    this.notifyInteractionRelease(sessionId)
  }

  private hasSessionInteraction(sessionId: string): boolean {
    return (
      this.pendingPromptStarts.has(sessionId) || (this.activePromptCounts.get(sessionId) ?? 0) > 0
    )
  }

  private notifyInteractionRelease(sessionId: string): void {
    if (this.hasSessionInteraction(sessionId)) return
    const waiters = this.interactionReleaseWaiters.get(sessionId)
    if (!waiters) return
    this.interactionReleaseWaiters.delete(sessionId)
    for (const resolve of waiters) resolve()
  }

  private getActiveRuntime(): AcpRuntime {
    if (!this.activeRuntime) this.activeRuntime = this.addRuntime()
    this.lastRuntime = this.activeRuntime
    return this.activeRuntime
  }

  private runtimeForSession(sessionId: string): AcpRuntime {
    return this.findRuntimeForSession(sessionId) ?? this.getActiveRuntime()
  }

  private findRuntimeForSession(sessionId: string): AcpRuntime | undefined {
    const owned = this.sessionRuntimes.get(sessionId)
    if (owned) return owned

    const discovered = Array.from(this.runtimes).find(
      (runtime) =>
        runtime !== this.pendingSessionAdoptions.get(sessionId)?.runtime &&
        runtime.getSnapshot().sessionIds.includes(sessionId)
    )
    if (discovered) {
      this.setSessionRuntime(sessionId, discovered)
      return discovered
    }

    return undefined
  }

  private targetRuntimeKey(
    target: AcpSessionAgentTarget | undefined,
    sessionScope?: string
  ): string {
    return JSON.stringify([
      target?.frameworkId ?? null,
      target?.providerId ?? null,
      target?.model ?? null,
      target?.reasoningEffort ?? null,
      sessionScope ?? null
    ])
  }

  // A desktop document can show two conversations. Remember their logical ids
  // even before attachment so a reconnect or model change follows the selection.
  setForegroundSessions(document: AbortSignal, sessionIds: readonly string[]): void {
    if (document.aborted) return
    if (!this.foregroundSessions.has(document)) {
      if (!sessionIds.length) return
      document.addEventListener(
        'abort',
        () => {
          this.updateForeground(() => this.foregroundSessions.delete(document))
        },
        { once: true }
      )
    }
    this.updateForeground(() => this.foregroundSessions.set(document, sessionIds))
  }

  private foregroundRuntimes(): Set<AcpRuntime> {
    const runtimes = new Set<AcpRuntime>()
    for (const sessions of this.foregroundSessions.values()) {
      for (const id of sessions) {
        const runtime = this.sessionRuntimes.get(id)
        if (runtime) runtimes.add(runtime)
      }
    }
    return runtimes
  }

  private updateForeground(change: () => void): void {
    const before = this.foregroundRuntimes()
    change()
    const after = this.foregroundRuntimes()
    // Remove newly visible connections from the idle cache before adding old
    // ones, otherwise the capacity limit could evict the new foreground.
    for (const runtime of after) if (!before.has(runtime)) runtime.setForeground(true)
    for (const runtime of before) if (!after.has(runtime)) runtime.setForeground(false)
  }

  private setSessionRuntime(sessionId: string, runtime: AcpRuntime | undefined): void {
    if (this.sessionRuntimes.get(sessionId) === runtime) return
    this.updateForeground(() => {
      if (runtime) this.sessionRuntimes.set(sessionId, runtime)
      else this.sessionRuntimes.delete(sessionId)
    })
    for (const rebind of this.fullAccessSubscriptions.get(sessionId) ?? []) rebind()
  }

  private bindSessionRuntime(sessionId: string, runtime: AcpRuntime): void {
    // An idle release may have removed active ownership while another runtime still has affinity.
    for (const candidate of this.runtimes) {
      if (candidate !== runtime) candidate.supersedeSessionAffinity(sessionId)
    }
    this.sessionWriterTransfers.delete(sessionId)
    this.setSessionRuntime(sessionId, runtime)
    if (!this.isolatedRuntimes.has(runtime)) return
    // Creation starts before the provider assigns an id. Replace its provisional scope so future
    // resumes and background continuations select this same process, never a sibling's process.
    const previousKey = this.runtimeTargetKeys.get(runtime)
    if (previousKey && this.targetedRuntimes.get(previousKey) === runtime) {
      this.targetedRuntimes.delete(previousKey)
    }
    const key = this.targetRuntimeKey(this.runtimeTargets.get(runtime), sessionId)
    this.runtimeTargetKeys.set(runtime, key)
    this.targetedRuntimes.set(key, runtime)
  }

  private claimRuntimeAdmission(runtime: AcpRuntime): AcpRuntime {
    // A runtime object can reconnect after abandoned teardown. New work owns a new admission
    // even before its Session is published, so an older cleanup cannot release its routing.
    this.runtimeAdmissions.set(runtime, {})
    return runtime
  }

  private async runtimeForTarget(
    target: AcpSessionAgentTarget | undefined,
    sessionId?: string,
    cwd?: string,
    session?: Pick<
      AcpResumeSessionRequest,
      'projectId' | 'providerSessionId' | 'memoryEnabled' | 'specialistId'
    > &
      Pick<AcpCreateSessionRequest, 'literatureContext' | 'setupSessionToken'>
  ): Promise<AcpRuntime> {
    if (!target && sessionId) {
      const owner = this.findRuntimeForSession(sessionId)
      if (owner && !this.retiredRuntimes.has(owner)) return this.claimRuntimeAdmission(owner)
      const scoped = this.targetedRuntimes.get(this.targetRuntimeKey(undefined, sessionId))
      if (scoped && this.runtimes.has(scoped) && !this.retiredRuntimes.has(scoped))
        return this.claimRuntimeAdmission(scoped)
    }
    if (this.desktopOpenCode && target?.frameworkId === 'opencode' && sessionId) {
      const dedicated = this.targetedRuntimes.get(this.targetRuntimeKey(target, sessionId))
      if (dedicated && this.isolatedRuntimes.has(dedicated) && !this.retiredRuntimes.has(dedicated))
        return this.claimRuntimeAdmission(dedicated)
    }
    // Select the default before spawning: CodeBuddy reads its configuration during startup.
    const defaultRuntime = target ? undefined : this.getActiveRuntime()
    const scopedDefault =
      defaultRuntime && session && this.configuredFramework
        ? defaultRuntime.getSnapshot().status === 'connected'
          ? defaultRuntime.captureBackend().framework.id
          : await this.configuredFramework()
        : undefined
    if (defaultRuntime && defaultRuntime !== this.activeRuntime)
      return this.runtimeForTarget(target, sessionId, cwd, session)
    if (this.desktopOpenCode && (target?.frameworkId ?? scopedDefault) === 'opencode' && session) {
      // Managed OpenCode uses a fixed tool policy. The broker applies each Session's
      // current permission profile independently, including while a prompt is running.
      const scope = JSON.stringify([
        session.projectId ?? DEFAULT_ARTIFACT_PROJECT_ID,
        session.memoryEnabled ?? true,
        session.specialistId ?? null,
        session.literatureContext ?? false,
        session.setupSessionToken ?? null
      ])
      const key = this.targetRuntimeKey(target, 'desktop:' + scope)
      const cached = this.targetedRuntimes.get(key)
      const reuse = cached && !this.retiredRuntimes.has(cached) && this.runtimes.has(cached)
      const candidate = reuse ? cached : (defaultRuntime ?? this.addRuntime(target))
      if (!reuse) {
        if (candidate === this.activeRuntime) this.activeRuntime = undefined
        this.runtimeTargetKeys.set(candidate, key)
        this.targetedRuntimes.set(key, candidate)
      }
      this.claimRuntimeAdmission(candidate)
      try {
        if (candidate.getSnapshot().status !== 'connected') await candidate.connect({ cwd })
      } catch (error) {
        await this.retireUnusedTargetedRuntime(candidate)
        throw error
      }
      if (this.retiredRuntimes.has(candidate) || !this.runtimes.has(candidate))
        return this.runtimeForTarget(target, sessionId, cwd, session)
      if (candidate.supportsOpenCodeDesktopSharing()) return candidate
      if (!reuse) {
        this.isolatedRuntimes.add(candidate)
        return candidate
      }
      return this.dedicatedOpenCodeRuntime(target)
    }
    const active = scopedDefault === 'codebuddy' ? undefined : defaultRuntime
    if (active) this.claimRuntimeAdmission(active)
    // Resolve the default framework before allocating a Session: the initial backend can still
    // be the placeholder Claude configuration until the first connection completes.
    if (active && active.getSnapshot().status !== 'connected') await active.connect({ cwd })
    if (active && active !== this.activeRuntime)
      return this.runtimeForTarget(target, sessionId, cwd, session)
    const frameworkId =
      target?.frameworkId ?? active?.captureBackend().framework?.id ?? scopedDefault
    // CodeBuddy 2.185.0 and 2.188.0 can stop forwarding tool approvals for an older
    // Session after a sibling Session is created in the same process.
    const isolate =
      (frameworkId === 'opencode' && !this.sharedSessionRuntime) || frameworkId === 'codebuddy'
    if (!target && !isolate) return active!
    // Native OpenCode registrations belong to a directory. Only the certified desktop route
    // above or the delegate pool can multiplex them across Sessions.
    const scopeId = isolate ? (sessionId ?? randomUUID()) : undefined
    const key = this.targetRuntimeKey(target, scopeId)
    if (defaultRuntime && scopedDefault === 'codebuddy') {
      // The scoped executor becomes the default Session owner even on the first cold start.
      this.activeRuntime = undefined
      this.isolatedRuntimes.add(defaultRuntime)
      await this.retireUnusedTargetedRuntime(defaultRuntime)
    }
    const existing = this.targetedRuntimes.get(key)
    if (existing && this.runtimes.has(existing) && !this.retiredRuntimes.has(existing)) {
      return this.claimRuntimeAdmission(existing)
    }
    const codeBuddySession =
      frameworkId === 'codebuddy' && session && scopeId
        ? {
            projectId: session.projectId?.trim() || DEFAULT_ARTIFACT_PROJECT_ID,
            sessionId: scopeId,
            ...(sessionId ? { providerSessionId: session.providerSessionId ?? sessionId } : {})
          }
        : undefined
    const runtime = active ?? this.addRuntime(target, codeBuddySession)
    if (!active && codeBuddySession && !codeBuddySession.providerSessionId)
      this.unpublishedCodeBuddyProfiles.set(runtime, codeBuddySession)
    // Consume the resolved default process exactly once, including concurrent first Sessions.
    if (active && isolate) this.activeRuntime = undefined
    if (isolate) this.isolatedRuntimes.add(runtime)
    this.runtimeTargetKeys.set(runtime, key)
    this.targetedRuntimes.set(key, runtime)
    return this.claimRuntimeAdmission(runtime)
  }

  private dedicatedOpenCodeRuntime(target?: AcpSessionAgentTarget): AcpRuntime {
    const runtime = this.addRuntime(target, undefined, true)
    this.isolatedRuntimes.add(runtime)
    return this.claimRuntimeAdmission(runtime)
  }

  private addRuntime(
    target?: AcpSessionAgentTarget,
    codeBuddySession?: CodeBuddySessionProfile,
    dedicated?: boolean
  ): AcpRuntime {
    const runtime = this.createRuntime(
      {
        onStateChanged: (snapshot) => this.handleRuntimeState(runtime, snapshot),
        assertHistoryReplayDestination: async (sessionId, projectId, destination) =>
          this.historyReplayDestinationGuard?.(sessionId, projectId, destination),
        ...(this.callbacks.onEvent
          ? {
              onEvent: (event: AcpRuntimeEvent) => {
                if (!this.shouldPublishEvent(runtime, event)) return
                this.callbacks.onEvent?.({ ...event, id: this.eventId(runtime, event.id) })
              }
            }
          : {}),
        onPermissionRequest: (request) => {
          this.permissionRuntimes.set(request.requestId, runtime)
          this.callbacks.onPermissionRequest?.(projectPermissionRequest(request))
        },
        onPermissionSettled: (requestId, state) => {
          this.callbacks.onPermissionSettled?.(requestId, state)
        },
        onPromptStarted: (sessionId, turnToken, promptAttemptId) => {
          const attempt = this.takePendingPromptStart(sessionId, runtime, promptAttemptId)
          this.activePromptCounts.set(sessionId, (this.activePromptCounts.get(sessionId) ?? 0) + 1)
          if (
            attempt &&
            !attempt.cancelled &&
            attempt.globalCancellationGeneration === this.globalCancellationGeneration
          ) {
            const prompt = this.activePromptRequests.get(sessionId)
            const promptId = prompt?.request.provenanceContext?.promptMessageId
            if (prompt?.attemptId === promptAttemptId && promptId) {
              this.delegatedWork?.rootExecutionStarted?.(sessionId, promptId, turnToken)
            }
            if (!prompt || !composerSend(prompt.request)) attempt.startAdmission?.resolve()
            this.teardownCallbacks.onSessionTurnStarted?.(sessionId, turnToken)
          } else {
            attempt?.startAdmission?.reject(
              new DelegateMessagePreAcceptanceError(
                'ACP prompt start was superseded before runtime turn admission'
              )
            )
          }
          const activePrompt = this.activePromptRequests.get(sessionId)
          if (activePrompt && activePrompt.attemptId === promptAttemptId) {
            activePrompt.turnToken = turnToken
          }
          this.callbacks.onPromptStarted?.(sessionId, turnToken)
        },
        onProviderPromptAccepted: (sessionId, promptAttemptId) => {
          const activePrompt = this.activePromptRequests.get(sessionId)
          if (activePrompt && activePrompt.attemptId === promptAttemptId) {
            activePrompt.acceptance?.resolve()
          }
          this.callbacks.onProviderPromptAccepted?.(sessionId, promptAttemptId)
        },
        onCodexWebSocketFallback: (facts) => {
          this.callbacks.onCodexWebSocketFallback?.(facts)
        },
        onPromptEnded: (sessionId, turnToken) => {
          const remaining = (this.activePromptCounts.get(sessionId) ?? 1) - 1
          if (remaining > 0) this.activePromptCounts.set(sessionId, remaining)
          else this.activePromptCounts.delete(sessionId)
          this.activeRootAdmissions.get(sessionId)?.release()
          this.notifyInteractionRelease(sessionId)
          this.teardownCallbacks.onSessionTurnEnded?.(sessionId, turnToken)
          this.callbacks.onPromptEnded?.(sessionId, turnToken)
          // Internal question, permission and Plan continuations bypass coordinator dispatch.
          // Their own activity lease keeps teardown deferred through continuation settlement.
          runtime.requestIdleRelease()
        },
        onSkillImportAttachmentEligible: (sessionId, turnToken, attachmentUri) => {
          this.teardownCallbacks.onSkillImportAttachmentEligible?.(
            sessionId,
            turnToken,
            attachmentUri
          )
          this.callbacks.onSkillImportAttachmentEligible?.(sessionId, turnToken, attachmentUri)
        },
        onRetired: () => this.handleRuntimeRetired(runtime)
      },
      this.permissionGrantStore,
      target,
      codeBuddySession,
      dedicated
    )
    this.runtimeSequence += 1
    this.runtimeIds.set(runtime, `runtime-${this.runtimeSequence}-${this.eventNamespace}`)
    if (target) this.runtimeTargets.set(runtime, target)
    this.runtimes.add(runtime)
    return runtime
  }

  private async retireUnusedTargetedRuntime(runtime: AcpRuntime | undefined): Promise<void> {
    if (
      !runtime ||
      (!this.runtimeTargetKeys.has(runtime) &&
        !this.runtimeTargets.has(runtime) &&
        !this.isolatedRuntimes.has(runtime)) ||
      this.retiredRuntimes.has(runtime) ||
      (this.runtimeActivityCounts.get(runtime) ?? 0) > 0 ||
      Array.from(this.sessionRuntimes.values()).includes(runtime) ||
      Array.from(this.pendingSessionCreations).some((pending) => pending.runtime === runtime) ||
      Array.from(this.pendingSessionAdoptions.values()).some(
        (pending) => pending.runtime === runtime
      )
    ) {
      return
    }
    log.info('unused targeted runtime retiring', {
      runtimeId: this.runtimeIds.get(runtime),
      sessionIds: runtime.getSnapshot().sessionIds
    })
    this.retiredRuntimes.add(runtime)
    await runtime.requestRetirement()
  }

  private runtimeGenerationsForFramework(frameworkId: AgentFrameworkId): AcpRuntime[] {
    return Array.from(this.runtimes).filter(
      (runtime) =>
        !this.retiredRuntimes.has(runtime) &&
        (this.runtimeTargets.get(runtime)?.frameworkId === frameworkId ||
          runtime
            .getSnapshot()
            .sessionIds.some((sessionId) =>
              runtime.isSessionUsingFramework(sessionId, frameworkId)
            ))
    )
  }

  private async retireRuntimeGenerations(
    runtimes: Iterable<AcpRuntime>,
    reason: string
  ): Promise<void> {
    if (reason === 'skills') this.skillsReloadGeneration += 1
    else this.configurationGeneration += 1
    const retiring = [...new Set(runtimes)].filter(
      (runtime) => this.runtimes.has(runtime) && !this.retiredRuntimes.has(runtime)
    )
    if (retiring.length === 0) return

    log.info('runtime generations retiring', {
      reason,
      runtimes: retiring.map((runtime) => ({
        id: this.runtimeIds.get(runtime),
        sessionIds: runtime.getSnapshot().sessionIds
      }))
    })
    for (const runtime of retiring) this.retiredRuntimes.add(runtime)
    if (this.activeRuntime && retiring.includes(this.activeRuntime)) this.rotateActiveRuntime()
    this.emitState()
    await Promise.all(retiring.map((runtime) => runtime.requestRetirement()))
  }

  private handleRuntimeState(runtime: AcpRuntime, state: AcpStateUpdate): void {
    if (state.events) {
      const retainedEventIds = new Set(state.events.map((event) => event.id))
      const publishedEventIds = this.publishedRuntimeEventIds.get(runtime)
      if (publishedEventIds) {
        for (const eventId of publishedEventIds) {
          if (!retainedEventIds.has(eventId)) publishedEventIds.delete(eventId)
        }
      }
    }

    const attached = this.releaseMissingRuntimeSessions(runtime, state)
    for (const sessionId of attached) {
      // resumeSession owns the handoff commit. AcpRuntime emits its attached snapshot just before the
      // resume promise resolves; treating that intermediate state as ownership would again suppress
      // terminal events from the draining generation during the adoption window.
      if (this.pendingSessionAdoptions.get(sessionId)?.runtime === runtime) continue

      const owner = this.sessionRuntimes.get(sessionId)
      // A late state emission from a retiring runtime must not steal back a session already adopted by
      // the current generation.
      if (
        !owner ||
        owner === runtime ||
        (this.retiredRuntimes.has(owner) && !this.retiredRuntimes.has(runtime))
      ) {
        this.setSessionRuntime(sessionId, runtime)
        this.sessionConnectionStatuses.set(sessionId, state.status)
      }
    }
    this.emitState()
    this.resolveSessionDrain(runtime, state)
  }

  private releaseMissingRuntimeSessions(runtime: AcpRuntime, state: AcpRuntimeState): Set<string> {
    const attached = new Set(state.sessionIds)
    for (const [sessionId, owner] of this.sessionRuntimes) {
      if (owner !== runtime || attached.has(sessionId)) continue
      // The old writer is detached before the incoming one resumes. Sibling updates during that
      // interval must retain ownership and terminal events until adoption commits or fails.
      const adoption = this.pendingSessionAdoptions.get(sessionId)
      if (adoption && adoption.runtime !== runtime) continue

      this.setSessionRuntime(sessionId, undefined)
      this.pendingResumeReconciliations.delete(sessionId)
      if (state.status === 'closed' || state.status === 'error') {
        this.sessionConnectionStatuses.set(sessionId, state.status)
      } else {
        this.sessionConnectionStatuses.delete(sessionId)
      }
      this.clearApplicationSessionEvents(sessionId)
      this.onSessionUnavailable?.(sessionId)
    }
    return attached
  }

  private handleRuntimeRetired(runtime: AcpRuntime): void {
    // A global reload can retire a busy Reviewer after its activity has returned.
    // Register cleanup before dropping ownership so shutdown can join it.
    void this.removeReviewerProfile(runtime)
    this.releaseRuntimeOwnership(runtime)
    this.emitState()
  }

  private releaseRuntimeOwnership(runtime: AcpRuntime): void {
    const targetKey = this.runtimeTargetKeys.get(runtime)
    if (targetKey && this.targetedRuntimes.get(targetKey) === runtime) {
      this.targetedRuntimes.delete(targetKey)
    }
    const retiredStatus = runtime.getSnapshot().status
    this.runtimes.delete(runtime)
    this.retiredRuntimes.delete(runtime)
    for (const [sessionId, owner] of this.sessionRuntimes) {
      if (owner !== runtime) continue
      this.setSessionRuntime(sessionId, undefined)
      if (retiredStatus === 'closed' || retiredStatus === 'error') {
        this.sessionConnectionStatuses.set(sessionId, retiredStatus)
      } else {
        this.sessionConnectionStatuses.delete(sessionId)
      }
      this.clearApplicationSessionEvents(sessionId)
      this.onSessionUnavailable?.(sessionId)
    }
    for (const [sessionId, incoming] of this.pendingSessionAdoptions) {
      if (incoming.runtime === runtime) this.pendingSessionAdoptions.delete(sessionId)
    }
    for (const [sessionId, pending] of this.pendingResumeReconciliations) {
      if (pending.runtime === runtime) this.pendingResumeReconciliations.delete(sessionId)
    }
    for (const [sessionId, pending] of this.pendingSessionDrains) {
      if (pending.runtime !== runtime) continue
      this.pendingSessionDrains.delete(sessionId)
      pending.resolve()
    }
    for (const [requestId, owner] of this.permissionRuntimes) {
      if (owner === runtime) this.permissionRuntimes.delete(requestId)
    }
    if (this.activeRuntime === runtime) this.activeRuntime = undefined
    if (this.lastRuntime === runtime) {
      // Partial teardown keeps rejected runtimes for retry. If the runtime that did stop was also the
      // snapshot primary, retain one survivor as lastRuntime so the coordinator does not publish idle
      // while a live generation still owns sessions or permissions. Do not make a retired survivor the
      // active target for new work; getActiveRuntime may create the selected framework generation later.
      this.lastRuntime = this.activeRuntime ?? Array.from(this.runtimes).at(-1)
    }
  }

  private visibleSessionIds(runtime: AcpRuntime, snapshot: AcpRuntimeState): string[] {
    const attached = snapshot.sessionIds.filter((sessionId) => {
      const pending = this.pendingSessionAdoptions.get(sessionId)
      return !pending?.unpublished || pending.runtime !== runtime
    })
    if (!this.retiredRuntimes.has(runtime)) return attached

    // Keep a retiring session visible only while its current turn still needs routing. Once idle it
    // deliberately disappears from coordinator aggregation; the next client turn uses resumeSession,
    // which re-discovers and adopts it under the selected framework.
    const active = new Set([
      ...snapshot.promptInFlightSessionIds,
      ...snapshot.pendingPermissions.map((request) => request.sessionId),
      ...(snapshot.pendingElicitations ?? []).map((request) => request.sessionId)
    ])
    return attached.filter((sessionId) => active.has(sessionId))
  }

  private waitForSessionDrain(runtime: AcpRuntime, sessionId: string): Promise<void> {
    if (!runtime.getSnapshot().promptInFlightSessionIds.includes(sessionId)) {
      return Promise.resolve()
    }

    const existing = this.pendingSessionDrains.get(sessionId)
    if (existing?.runtime === runtime) return existing.promise
    if (existing) existing.resolve()

    let resolve!: () => void
    const promise = new Promise<void>((promiseResolve) => {
      resolve = promiseResolve
    })
    this.pendingSessionDrains.set(sessionId, { runtime, promise, resolve })
    return promise
  }

  private resolveSessionDrain(runtime: AcpRuntime, snapshot: AcpRuntimeState): void {
    const inFlight = new Set(snapshot.promptInFlightSessionIds)
    for (const [sessionId, pending] of this.pendingSessionDrains) {
      if (pending.runtime !== runtime || inFlight.has(sessionId)) continue
      this.pendingSessionDrains.delete(sessionId)
      pending.resolve()
    }
  }

  private shouldPublishEvent(runtime: AcpRuntime, event: AcpRuntimeEvent): boolean {
    const owner = event.sessionId ? this.sessionRuntimes.get(event.sessionId) : undefined
    const belongsToPreviousOwner = owner !== undefined && owner !== runtime
    const publishedEventIds = this.publishedRuntimeEventIds.get(runtime)
    if (publishedEventIds?.has(event.id)) {
      // Chat/tool/stop events admitted during the drain stay visible long enough for the renderer to
      // consume them. Control events must not survive ownership transfer, because a remounted hook has
      // no durable dedup state and would execute the old recovery lifecycle again.
      if (belongsToPreviousOwner && isOwnershipScopedControlEvent(event)) return false
      if (belongsToPreviousOwner && event.kind === 'artifact') return hasArtifactProvenance(event)
      return true
    }

    const shouldPublish =
      !event.sessionId ||
      owner === undefined ||
      owner === runtime ||
      (event.kind === 'artifact' && hasArtifactProvenance(event))

    if (shouldPublish) {
      const remembered = publishedEventIds ?? new Set<string>()
      remembered.add(event.id)
      while (remembered.size > MAX_ACP_RUNTIME_EVENTS) {
        const oldest = remembered.values().next()
        if (oldest.done) break
        remembered.delete(oldest.value)
      }
      if (!publishedEventIds) this.publishedRuntimeEventIds.set(runtime, remembered)
    }

    // Every session-scoped event belongs to the runtime generation that emitted it. Once a fresh
    // generation adopts the same logical session, late tool/message/stop events from the draining
    // generation must not mutate the new Runtime Segment. Artifact claims are the exception above:
    // providers may publish them after stop, and their explicit run/prompt ids finalize the prior turn.
    // Events already admitted while this runtime owned the session remain visible in later snapshots
    // until the runtime's bounded event window drops them, so an ownership broadcast cannot erase a
    // terminal event before the renderer consumes it. Preserve events while ownership is unknown so
    // discovery and pre-adoption behavior stay intact.
    return shouldPublish
  }

  private eventId(runtime: AcpRuntime, eventId: string): string {
    return `${this.runtimeIds.get(runtime) ?? 'runtime'}:${eventId}`
  }

  private rotateActiveRuntime(): void {
    if (this.activeRuntime) this.lastRuntime = this.activeRuntime
    this.activeRuntime = undefined
  }

  private async shutdownAll(
    shutdown: (runtime: AcpRuntime) => Promise<{ reaped: boolean }>,
    stopDelegatedWork: () => Promise<void> | undefined
  ): Promise<{ reaped: boolean }> {
    const runtimes = Array.from(this.runtimes)
    const admissions = runtimes.map((runtime) => this.runtimeAdmissions.get(runtime))
    const removals = Array.from(this.pendingReviewerRemovals.keys(), (profile) =>
      this.removeRetiredReviewerProfile(profile)
    )
    const [delegatedOutcome, ...outcomes] = await Promise.allSettled([
      stopDelegatedWork() ?? Promise.resolve(),
      ...runtimes.map(async (runtime) => {
        const result = await shutdown(runtime)
        if (result.reaped) await this.removeReviewerProfile(runtime)
        return result
      })
    ])
    await Promise.all(removals)
    const failure =
      outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected') ??
      (delegatedOutcome.status === 'rejected' ? delegatedOutcome : undefined)
    if (failure) {
      // Awaitable shutdown paths suppress each runtime's closed-state event. Account for partial
      // success here so only runtimes that really stopped release their routing ownership.
      // Rejected teardowns may nevertheless have cleared their session maps before the failing step.
      outcomes.forEach((outcome, index) => {
        const runtime = runtimes[index]
        if (this.runtimeAdmissions.get(runtime) !== admissions[index]) return
        if (outcome.status === 'fulfilled' && outcome.value.reaped)
          this.releaseRuntimeOwnership(runtime)
        else this.releaseMissingRuntimeSessions(runtime, runtime.getSnapshot())
      })
      this.emitState()
      throw failure.reason
    }
    // A refused quit can reopen admission while this snapshot is still stopping. Never clear
    // runtimes or session routing acquired after teardown began, including on a degraded stop.
    outcomes.forEach((outcome, index) => {
      const runtime = runtimes[index]
      if (this.runtimeAdmissions.get(runtime) !== admissions[index]) return
      if (outcome.status === 'fulfilled' && outcome.value.reaped)
        this.releaseRuntimeOwnership(runtime)
      else this.releaseMissingRuntimeSessions(runtime, runtime.getSnapshot())
    })
    this.emitState()
    if (this.runtimes.size === 0) this.onDisconnected?.()
    return {
      reaped:
        this.runtimes.size === 0 &&
        outcomes.every((outcome) => outcome.status === 'fulfilled' && outcome.value.reaped)
    }
  }

  private clearRuntimeOwnership(): void {
    this.cancelRootAdmissions()
    for (const attempts of this.pendingPromptStarts.values()) {
      for (const attempt of attempts) {
        attempt.startAdmission?.reject(
          new DelegateMessagePreAcceptanceError(
            'ACP prompt start was superseded before runtime turn admission'
          )
        )
      }
    }
    this.runtimes.clear()
    this.sessionWriterTransfers.clear()
    this.retiredRuntimes.clear()
    this.targetedRuntimes.clear()
    for (const sessionId of [...this.sessionRuntimes.keys()]) {
      this.setSessionRuntime(sessionId, undefined)
    }
    this.pendingSessionCreations.clear()
    this.pendingSessionAdoptions.clear()
    this.pendingResumeReconciliations.clear()
    for (const pending of this.pendingSessionDrains.values()) pending.resolve()
    this.pendingSessionDrains.clear()
    this.sessionConnectionStatuses.clear()
    this.permissionRuntimes.clear()
    this.preparedElicitationContinuations.clear()
    this.pendingPromptStarts.clear()
    this.latestPromptRequests.clear()
    this.activePromptRequests.clear()
    this.applicationEvents.length = 0
    this.latestPromptRequests.clear()
    this.activeRuntime = undefined
    this.lastRuntime = undefined
    this.emitState()
  }

  private clearApplicationSessionEvents(sessionId: string): void {
    for (let index = this.applicationEvents.length - 1; index >= 0; index -= 1) {
      if (this.applicationEvents[index].sessionId === sessionId) {
        this.applicationEvents.splice(index, 1)
      }
    }
  }
}

export { AcpRuntimeCoordinator }
