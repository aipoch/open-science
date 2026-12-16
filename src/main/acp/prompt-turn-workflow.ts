import { admitDraftContinuation } from './prompt-intent-admission'
import type { SkillAuthoringScope, SkillDraft } from '../skills/codebuddy-skill-authoring'
import { currentSendAttempt, writeSendAttempt } from '../send-attempt-diagnostics'
import { assertTaskRunTracingReady, requiresTaskRunTracing } from './task-run-tracing'
import { SCHEDULE_TURN_META, scheduleTurnPromptText } from '../../shared/session-schedules'
import { taskPromptOwnerOf } from '../../shared/task-continuation'
import { SessionPromptAdmissionError } from './runtime-activity-port'
import type { AuthorizedDirectoriesDelivery } from '../local-fs/authorized-directories'
import { mergeTeamTurnBilling, type TeamTurnBilling } from '../../shared/team'
import type {
  ActiveSession,
  ClientConnection,
  ContentBlock,
  PromptResponse,
  SessionNotification
} from '@agentclientprotocol/sdk'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { AcpPromptRequest } from '../../shared/acp'
import {
  DEFAULT_PERMISSION_PROFILE,
  type PermissionProfileId
} from '../../shared/permission-profiles'
import type { MessageAttribution } from '../../shared/session-message-contract'
import type {
  ActivePlanProjection,
  PlanProtectedContextSource
} from '../../shared/session-plan/contract'
import { formatPlanProtectedContext } from '../../shared/session-plan/contract'
import type { AgentFramework } from '../agent-framework/types'
import type { RuntimeSessionContinuationAdmission } from '../session-persistence/runtime-session-owner'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import { DelegateMessagePreAcceptanceError } from '../delegation/execution-port'
import { PLAN_FIRST_TURN_PROMPT_REMINDER } from '../session-plan/guidance'
import {
  NotebookWorkingFileObserver,
  type NotebookWorkingFile
} from './artifact-publication-continuation'
import type { ArtifactTurnHandle } from './artifact-turn-owner'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import type {
  ContextUsageTracker,
  ContextWindowTurnHandle,
  SessionEstimateInput
} from './context-usage-tracker'
import type { AcpPermissionContext } from './permission-context'
import { PlanToolWaitObserver } from './plan-review-provider-stop'
import {
  AcpPromptOutcomeFinalizer,
  type AcpPromptFinalizationHandles,
  type AcpPromptFinalizationOutcome
} from './prompt-outcome-finalizer'
import type { AcpPromptPreparationOwner, PreparedPromptHandle } from './prompt-preparation-owner'
import type { AcpProviderPromptExecutor, ProviderPromptOutcome } from './provider-prompt-executor'
import { combineProviderPromptFacts } from './provider-prompt-facts'
import type { AcpProviderPromptSerializationOwner } from './provider-prompt-serialization-owner'
import type { AcpProviderTurnResult } from './provider-turn-adapter'
import type { SessionCapabilityPolicy } from './session-capability-owner'
import type {
  AcpPromptSessionInteractionScope,
  AcpSessionInteractionOwner
} from './session-interaction-owner'
import type { AcpSessionToolingAvailability } from './session-presentation-policy'
import type { AcpSessionRegistry } from './session-registry'
import {
  isSkillAuthoringRoute,
  type AcpTurnSkillOwner,
  type TurnSkillHandle
} from './turn-skill-owner'
import {
  markNotebookExecutionIntent,
  notebookExecutionIntent,
  notebookUserOperation
} from '../notebook/execution-intent'

const log = createLogger('acp-prompt-turn-workflow')

type AcpPromptTurnMode =
  | Readonly<{
      kind: 'user'
      promptAttemptId?: string
      runtimeReviewOwner?: 'task' | 'renderer'
    }>
  | Readonly<{
      kind: 'application'
      attribution: MessageAttribution
      beforeSessionWrite?: () => Promise<void>
      promptAttemptId?: string
    }>
  | Readonly<{
      kind: 'app-continuation'
      promptAttemptId?: string
      planDelivery?: Readonly<{ projectId: string; commandId: string }>
      delegatedMessageId?: string
      onProviderDispatched?: () => void
    }>

type AcpReloadStartupRelease = (reason: 'prompt-activated' | 'cancelled' | 'failed') => void

type AcpPromptRequestState = {
  cancelled: boolean
  releaseReloadStartup?: AcpReloadStartupRelease
}

type AcpReloadResumeRequest = {
  sessionId: string
  providerSessionId?: string
  cwd: string
  projectId: string
  permissionProfile: PermissionProfileId
  memoryEnabled?: boolean
}

type AcpPromptTurnPlanContext = Readonly<{
  active?: ActivePlanProjection
  protectedPending?: ActivePlanProjection
  protectedRejected?: ActivePlanProjection
  source?: PlanProtectedContextSource
}>

type AcpActivatedPromptTurn = Readonly<{
  request: AcpPromptRequest
  connectionGeneration: number
  traceThisRun: boolean
  mode: AcpPromptTurnMode
  session: ActiveSession
  interaction: AcpPromptSessionInteractionScope
  skill: TurnSkillHandle
  plan: AcpPromptTurnPlanContext
}>

type AcpPromptTurnEnvironment = Readonly<{
  authorizedDirectories?: Pick<AuthorizedDirectoriesDelivery, 'prepare'>
  connection?: () => ClientConnection | undefined
  connectionGeneration?: () => number
  backend: () => AcpBackendGenerationView
  tooling: () => AcpSessionToolingAvailability
  role?: () => SessionCapabilityPolicy['role']
  bridgeSkillsAvailable: () => boolean
  skillImportEnabled: () => boolean
  contextEstimateInput: (sessionId: string) => SessionEstimateInput
  selectedContextWindow: (sessionId: string) => number | undefined
  resolveComputeExecutionTargetIds?: (sessionId: string) => readonly string[]
  emitSkillActivities: (
    sessionId: string,
    promptTurn: number,
    inputs: ReadonlyArray<{ name: string }>,
    status: 'in_progress' | 'completed' | 'failed'
  ) => void
  onSkillImportAttachmentEligible?: (sessionId: string, turnToken: string, uri: string) => void
  onProviderPromptAccepted?: (sessionId: string, promptAttemptId?: string) => void
  onRuntimeSessionProviderAccepted?: (sessionId: string, promptMessageId: string) => Promise<void>
  sideChatRelays?: Readonly<{
    claim: (parentSessionId: string) =>
      | Readonly<{
          historyPreamble: string
          commit: (promptMessageId?: string) => void | Promise<void>
          restore: () => void
        }>
      | undefined
  }>
  routeNotification: (notification: SessionNotification, sessionId: string) => void
  artifactPublicationPrompt?: (
    sessionId: string,
    files: readonly NotebookWorkingFile[]
  ) => string | undefined
  diagnosticContext: () => Record<string, unknown>
  pushUserMessage: (input: {
    sessionId: string
    promptMessageId?: string
    text: string
    attribution?: MessageAttribution
  }) => void
  beforePromptDispatch?: (input: {
    appSessionId: string
    framework: AgentFramework
    providerSessionId: string
    cwd: string
    skillRuntimeAllowlist?: readonly string[]
    request?: AcpPromptRequest
    signal?: AbortSignal
    assertCurrent?: () => void
  }) => Promise<void>
  prepareTaskNotebookRuntime?: (
    request: AcpPromptRequest,
    cwd: string,
    signal: AbortSignal
  ) => Promise<void>
  commitNotebookDispatch?: (appSessionId: string) => void
  prepareNotebookIntent?: (
    request: AcpPromptRequest,
    mode: AcpPromptTurnMode,
    signal: AbortSignal
  ) => void | Promise<{ signal: AbortSignal; assertCurrent(): void; commit(): void }>
  observeNotebookExecutionLoop?: (input: {
    appSessionId: string
    providerSessionId: string
    request: AcpPromptRequest
    signal: AbortSignal
    assertCurrent(): void
  }) => () => void
  notebookInterruptionCause?: (
    request: AcpPromptRequest,
    outcome: AcpPromptFinalizationOutcome
  ) => 'notebook-authority-lost' | undefined
}>

type AcpPromptTurnArtifacts = Readonly<{
  open: (
    sessionId: string,
    executionId: string,
    provenance: AcpPromptRequest['provenanceContext']
  ) => Promise<ArtifactTurnHandle | undefined>
  promptMessageIdFor: (artifact: ArtifactTurnHandle | undefined) => string | undefined
  publish: (
    sessionId: string,
    artifact: ArtifactTurnHandle | undefined,
    onPublished: () => void
  ) => Promise<void>
  dispose: (artifact: ArtifactTurnHandle | undefined) => Promise<void>
  isShellDraining?: (artifact: ArtifactTurnHandle) => boolean
  sealForPublication: (artifact: ArtifactTurnHandle) => Promise<'empty' | 'ready'>
}>

type AcpPromptTurnPlanWorkflow = Readonly<{
  preflight: (
    request: AcpPromptRequest,
    mode: AcpPromptTurnMode
  ) => AcpPromptTurnPlanContext | Promise<AcpPromptTurnPlanContext>
  admit: (
    request: AcpPromptRequest,
    interaction: AcpPromptSessionInteractionScope,
    plan: AcpPromptTurnPlanContext
  ) => AcpPromptTurnPlanContext | Promise<AcpPromptTurnPlanContext>
  toolWaitFailed?: (interaction: AcpPromptSessionInteractionScope) => void
  providerStopped?: (interaction: AcpPromptSessionInteractionScope) => void
  isProviderPaused?: (interaction: AcpPromptSessionInteractionScope) => boolean
  resumeAfterProviderStop?: (interaction: AcpPromptSessionInteractionScope) => Promise<
    | {
        content: string
        dispatch?: () => Promise<void>
        notDispatched?: () => Promise<void>
        accepted: () => Promise<void>
      }
    | undefined
  >
  providerAccepted: (sessionId: string, mode: AcpPromptTurnMode) => void | Promise<void>
  beforeRelease: (sessionId: string, interaction: AcpPromptSessionInteractionScope) => void
  afterRelease: (sessionId: string) => Promise<void>
}>

type AcpPromptTurnFinalization = Readonly<{
  errorMessage: AcpPromptFinalizationHandles['errorMessage']
  errorKind: AcpPromptFinalizationHandles['errorKind']
  pushEvent: AcpPromptFinalizationHandles['pushEvent']
  commitTerminal?: AcpPromptFinalizationHandles['commitTerminal']
  interruptionCause?: 'notebook-authority-lost'
  retryTerminalCommits?: (sessionId: string) => void
  onPromptEnded: (sessionId: string, turnToken: string) => void
  generationActivityChanged: () => void
  autoCompact: (
    sessionId: string,
    session: ActiveSession,
    interaction: AcpPromptSessionInteractionScope
  ) => Promise<unknown>
  compactIfIdle: (sessionId: string) => Promise<unknown>
  preemptCompaction: (sessionId: string) => Promise<void> | undefined
}>

type AcpPromptTurnWorkflowOptions = Readonly<{
  schedules?: import('../schedules/mcp').ScheduleMcp
  registry: Pick<AcpSessionRegistry, 'lookup' | 'select'>
  interactions: Pick<
    AcpSessionInteractionOwner,
    | 'activatePrompt'
    | 'cancellationCheckpoint'
    | 'isCancellationAccepted'
    | 'captureTerminal'
    | 'current'
    | 'release'
    | 'reservePrompt'
    | 'settle'
    | 'updatePromptProvenance'
  >
  skills: Pick<AcpTurnSkillOwner, 'authorize'>
  preparation: Pick<AcpPromptPreparationOwner, 'prepare'>
  executor: Pick<AcpProviderPromptExecutor, 'execute'>
  serialization: Pick<AcpProviderPromptSerializationOwner, 'run'>
  contextUsage: Pick<ContextUsageTracker, 'reconcileUsed'>
  providerReconnectPending: () => boolean
  finalizer: Pick<AcpPromptOutcomeFinalizer, 'finalize'>
  permission: Pick<AcpPermissionContext, 'clearCorrelationsForSession'>
  environment: AcpPromptTurnEnvironment
  artifacts: AcpPromptTurnArtifacts
  plan: AcpPromptTurnPlanWorkflow
  finalization: AcpPromptTurnFinalization
  currentCwd: () => string
  resolveProjectId: (sessionId: string) => string
  resolveProjectTracing?: (projectId: string) => Promise<boolean>
  prepareContinuationReplay: (
    request: AcpPromptRequest
  ) => Promise<AcpPromptRequest['resumeFallback']>
  assertHistoryReplayDestination?: (
    sessionId: string,
    projectId: string,
    destination: string | undefined
  ) => Promise<void>
  disconnectForReload: (
    signal: AbortSignal,
    beforeDisconnect: () => AcpReloadResumeRequest
  ) => Promise<AcpReloadResumeRequest>
  resumeAfterReload: (
    input: AcpReloadResumeRequest,
    retainStartup: (release: AcpReloadStartupRelease) => void
  ) => Promise<{ contextReset?: boolean }>
  recordAdmittedPrompt: (request: AcpPromptRequest) => void
  beginRuntimeSessionTurn?: (
    request: AcpPromptRequest,
    executionId: string,
    reviewOwner: 'task' | 'renderer',
    planDeliveryCommandId?: string,
    delegatedMessageId?: string,
    applicationPrompt?: {
      text: string
      attribution: MessageAttribution
      beforeSessionWrite?: () => Promise<void>
    },
    approvedHandoffContinuation?: boolean,
    continuationAdmission?: RuntimeSessionContinuationAdmission
  ) => Promise<void>
  assertRuntimeSessionAdmissionAvailable?: (sessionId: string) => Promise<void>
  waitForRuntimeSessionTerminalWrites?: (sessionId: string, signal: AbortSignal) => Promise<void>
  // Persist the uploads whose image bytes could not be decoded so every client can show the warning.
  markPromptUploadsUnreadable?: (input: {
    projectId: string
    sessionId: string
    promptMessageId: string
    uploads: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  }) => Promise<void>
  onPromptStarted: (sessionId: string, turnToken: string, promptAttemptId?: string) => void
  emitState: () => void
}>

// Carry Schedule context on the reminder or an existing content block.
function attachScheduleTurnContext(
  content: string | ContentBlock[],
  text: string,
  meta: { [key: string]: unknown } | undefined
): string | ContentBlock[] {
  if (!text && !meta) return content

  const blocks: ContentBlock[] = typeof content === 'string' ? [] : content
  if (typeof content === 'string' && content.trim()) {
    blocks.push({ type: 'text', text: content })
  }
  if (text) {
    return [...blocks, { type: 'text', ...(meta ? { _meta: meta } : {}), text }]
  }
  const last = blocks.at(-1)
  if (!last) throw new Error('Cannot send an empty prompt.')
  return [...blocks.slice(0, -1), { ...last, _meta: { ...(last._meta ?? {}), ...meta } }]
}

class AcpPromptTurnWorkflow {
  // A send outlives the provider generation replaced by a forced Skill reload.
  private readonly requests = new Map<string, AcpPromptRequestState>()
  // A branch can retain a private draft without granting any RPC access.
  private readonly draftPrompts = new WeakMap<SkillDraft, string>()
  private readonly authoringTurns = new Map<
    string,
    (promptId: string) => SkillAuthoringScope | undefined
  >()

  skillAuthoringScope(sessionId: string, promptId: string): SkillAuthoringScope | undefined {
    return this.authoringTurns.get(sessionId)?.(promptId)
  }

  captureCancellation(sessionId: string): (() => void) | undefined {
    const request = this.requests.get(sessionId)
    return request
      ? () => {
          request.cancelled = true
        }
      : undefined
  }

  constructor(private readonly options: AcpPromptTurnWorkflowOptions) {}

  async run(
    request: AcpPromptRequest,
    mode: AcpPromptTurnMode,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>
  ): Promise<PromptResponse> {
    if (!this.activeSession(request.sessionId)) {
      throw new Error(`ACP session not found: ${request.sessionId}`)
    }
    this.assertSessionIdle(request.sessionId)
    const cancellation: AcpPromptRequestState = { cancelled: false }
    this.requests.set(request.sessionId, cancellation)
    try {
      return await this.runRequest(request, mode, cancellation, onPromptAdmitted)
    } finally {
      // Cancellation or failure before activation must also unblock the queued reconnect.
      this.releaseReloadStartup(cancellation, cancellation.cancelled ? 'cancelled' : 'failed')
      if (this.requests.get(request.sessionId) === cancellation)
        this.requests.delete(request.sessionId)
    }
  }

  private isDraftContinuation(request: AcpPromptRequest, mode: AcpPromptTurnMode): boolean {
    const provenance = request.provenanceContext
    if (
      mode.kind !== 'app-continuation' ||
      !provenance?.promptMessageId ||
      !provenance.messageBranchId ||
      taskPromptOwnerOf(request)
    )
      return false
    const owner = this.options.registry.lookup(request.sessionId)?.aggregate
    const draft = owner?.skillDrafts.get(provenance.messageBranchId)
    if (
      !draft &&
      request.turnIntent === 'resume-skill' &&
      request.forcedSkillIds?.length === 1 &&
      request.forcedSkillIds[0] === 'customize'
    )
      return admitDraftContinuation(request)
    return Boolean(
      draft &&
      !draft.publishedId &&
      this.draftPrompts.get(draft) === provenance.promptMessageId &&
      admitDraftContinuation(request)
    )
  }

  private async runRequest(
    request: AcpPromptRequest,
    mode: AcpPromptTurnMode,
    cancellation: AcpPromptRequestState,
    onPromptAdmitted?: () => Promise<AcpPromptRequest['provenanceContext']>
  ): Promise<PromptResponse> {
    if (request.permissionPrompts === 'none' && request.turnIntent === 'plan-first') {
      throw new Error('Plan-first requires an available human approver.')
    }
    let activeSession = this.activeSession(request.sessionId)
    if (!activeSession) throw new Error(`ACP session not found: ${request.sessionId}`)
    this.assertSessionIdle(request.sessionId)

    if (
      this.options.assertRuntimeSessionAdmissionAvailable &&
      (mode.kind !== 'app-continuation' || !this.options.waitForRuntimeSessionTerminalWrites)
    ) {
      await this.options.assertRuntimeSessionAdmissionAvailable(request.sessionId)
    }
    let reservation = this.reserve(request)
    if (mode.kind === 'app-continuation' && this.options.waitForRuntimeSessionTerminalWrites) {
      try {
        await this.options.waitForRuntimeSessionTerminalWrites(
          request.sessionId,
          reservation.signal
        )
        reservation.signal.throwIfAborted()
      } catch (error) {
        if (reservation.signal.aborted)
          await this.options.interactions.cancellationCheckpoint(reservation)
        this.options.interactions.release(reservation)
        if (reservation.signal.aborted) return { stopReason: 'cancelled' }
        throw error
      }
    }
    let plan: AcpPromptTurnPlanContext
    let skill: TurnSkillHandle
    try {
      const preemption = this.options.finalization.preemptCompaction(request.sessionId)
      if (preemption) await preemption
      const planPreflight = this.options.plan.preflight(request, mode)
      plan = planPreflight instanceof Promise ? await planPreflight : planPreflight
      const backend = this.options.environment.backend()
      const skillRuntime = backend.session.options?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as
        { nativeAllowedNames?: string[]; mainAllowedNames?: string[] } | undefined
      const authorization = this.options.skills.authorize({
        diagnosticContext: {
          sessionId: request.sessionId,
          frameworkId: backend.framework.id,
          modelRoute: backend.modelRoute
        },
        frameworkId: backend.framework.id,
        nativeSkillScope: skillRuntime?.nativeAllowedNames,
        mainSkillScope: skillRuntime?.mainAllowedNames,
        role: this.options.environment.role?.(),
        specialistId: this.options.registry.lookup(request.sessionId)?.aggregate.snapshot()
          .specialistId,
        // Short answers and control messages need not mention Skills. Restore
        // Customize only for a continuation bound to its authoring prompt.
        selectedSkillIds:
          backend.framework.id === 'codebuddy' && this.isDraftContinuation(request, mode)
            ? ['customize']
            : request.forcedSkillIds,
        signal: reservation.signal
      })
      skill = authorization instanceof Promise ? await authorization : authorization
    } catch (error) {
      this.options.interactions.release(reservation)
      throw error
    }
    const rejectedSkillOutcome =
      skill.reloadDecision.kind === 'reload' ? 'reload-restored' : 'failed'

    if (
      skill.reloadDecision.kind === 'reload' &&
      mode.kind === 'app-continuation' &&
      !request.resumeFallback
    ) {
      try {
        this.assertSessionIdle(request.sessionId)
        request.resumeFallback = await this.options.prepareContinuationReplay(request)
        reservation.signal.throwIfAborted()
        this.assertSessionIdle(request.sessionId)
      } catch (error) {
        // No provider reconnect has begun, so releasing authorization must not schedule one.
        skill.close('failed', { reload: false })
        this.options.interactions.release(reservation)
        throw error
      }
    }

    let reloadStarted = false
    try {
      if (skill.reloadDecision.kind === 'reload') {
        this.assertSessionIdle(request.sessionId)
        if (cancellation.cancelled) {
          skill.close('cancelled', { reload: false })
          this.options.interactions.release(reservation)
          return { stopReason: 'cancelled' }
        }
        const resumeRequest = await this.options.disconnectForReload(reservation.signal, () => {
          this.assertSessionIdle(request.sessionId)
          const entry = this.options.registry.lookup(request.sessionId)
          const snapshot = entry?.aggregate.snapshot()
          // App identity survives replacement. Resume its current provider Session.
          const providerSessionId =
            entry?.attachment?.providerSessionId ?? snapshot?.providerSessionId
          const resumeRequest: AcpReloadResumeRequest = {
            sessionId: request.sessionId,
            ...(providerSessionId ? { providerSessionId } : {}),
            cwd: snapshot?.cwd ?? this.options.currentCwd(),
            projectId: this.options.resolveProjectId(request.sessionId),
            permissionProfile:
              snapshot?.permissionProfile?.selectedProfile ?? DEFAULT_PERMISSION_PROFILE,
            ...(request.memoryEnabled !== undefined ? { memoryEnabled: request.memoryEnabled } : {})
          }
          skill.beginReload()
          reloadStarted = true
          return resumeRequest
        })
        const resumed = await this.options.resumeAfterReload(resumeRequest, (release) => {
          cancellation.releaseReloadStartup = release
        })
        if (cancellation.cancelled) {
          skill.close('reload-restored')
          this.options.interactions.release(reservation)
          return { stopReason: 'cancelled' }
        }
        if (resumed.contextReset) {
          request.historyPreamble = request.resumeFallback?.historyPreamble
          request.historyAttachments = request.resumeFallback?.historyAttachments
          request.historyImages = request.resumeFallback?.historyImages
          request.contextReset = true
        }
        activeSession = this.activeSession(request.sessionId)
        if (!activeSession) {
          throw new Error(`ACP session not found after force-load: ${request.sessionId}`)
        }
        reservation = this.reserve(request)
      }
      // A Skill reload can change the connection and add replay after initial prompt admission.
      if (
        this.options.assertHistoryReplayDestination &&
        (request.contextReset ||
          request.historyPreamble ||
          request.historyAttachments?.length ||
          request.historyImages?.length)
      ) {
        await this.options.assertHistoryReplayDestination(
          request.sessionId,
          this.options.resolveProjectId(request.sessionId),
          this.options.environment.backend().codexHistoryReplayDestination
        )
        reservation.signal.throwIfAborted()
      }
    } catch (error) {
      const failedBeforeReload = skill.reloadDecision.kind === 'reload' && !reloadStarted
      if (failedBeforeReload) {
        if (reservation.signal.aborted)
          await this.options.interactions.cancellationCheckpoint(reservation)
        skill.close(cancellation.cancelled ? 'cancelled' : 'failed', { reload: false })
      } else {
        skill.close(rejectedSkillOutcome)
      }
      this.options.interactions.release(reservation)
      if (failedBeforeReload && cancellation.cancelled) return { stopReason: 'cancelled' }
      throw error
    }

    if (this.options.interactions.current(request.sessionId)) {
      skill.close(rejectedSkillOutcome)
      this.options.interactions.release(reservation)
      throw new Error('An ACP prompt is already running for this session')
    }
    activeSession = this.activeSession(request.sessionId)
    if (!activeSession) {
      skill.close(rejectedSkillOutcome)
      this.options.interactions.release(reservation)
      throw new Error(`ACP session not found: ${request.sessionId}`)
    }

    let interaction: AcpPromptSessionInteractionScope | undefined
    const traceThisRun =
      mode.kind === 'user' && mode.runtimeReviewOwner === 'task' && requiresTaskRunTracing(request)
    let admittedRequest = request
    let preDispatchOutcome: AcpPromptFinalizationOutcome | undefined
    try {
      interaction = this.options.interactions.activatePrompt(reservation)
      // Activate the prompt before releasing startup protection so reconnect never sees an idle gap.
      this.releaseReloadStartup(cancellation, 'prompt-activated')
      if (traceThisRun) {
        // Skill preparation can replace the helper after Task admission.
        await assertTaskRunTracingReady(
          this.options.environment.backend().framework.id,
          this.options.environment.connection?.()
        )
        if ((await this.checkpoint(interaction)) === 'cancelled') {
          notebookExecutionIntent(request)?.abandonUserExecution()
          skill.close('cancelled')
          this.options.interactions.release(interaction)
          return { stopReason: 'cancelled' }
        }
        if (!this.isCurrent({ request, session: activeSession, interaction }))
          throw new Error('ACP prompt interaction is no longer active')
      }
      const admittedPlan = this.options.plan.admit(request, interaction, plan)
      plan = admittedPlan instanceof Promise ? await admittedPlan : admittedPlan
      // Admission-dependent state may commit only while this interaction owns the Session. A
      // rejected commit releases ownership below without publishing prompt start or dispatching.
      const admittedProvenanceContext = await onPromptAdmitted?.()
      if (admittedProvenanceContext) {
        this.options.interactions.updatePromptProvenance(
          interaction,
          this.taskProvenance(request, admittedProvenanceContext)
        )
        admittedRequest = { ...request, provenanceContext: admittedProvenanceContext }
      }
      const notebookPreparation = this.options.environment.prepareNotebookIntent?.(
        admittedRequest,
        mode,
        interaction.signal
      )
      const notebookContinuation = notebookPreparation && (await notebookPreparation)
      const assertInteractionCurrent = (): void => {
        if (this.options.interactions.current(request.sessionId) !== interaction)
          throw new Error('ACP prompt interaction is no longer active')
        notebookContinuation?.assertCurrent()
      }
      // The coordinator retains the original object for automatic Reviewer/settlement work.
      // Copy only Main-owned symbols, never wire metadata, onto that retained request.
      const intent = notebookExecutionIntent(admittedRequest)
      if (intent) markNotebookExecutionIntent(request, intent)
      if (this.options.beginRuntimeSessionTurn) {
        try {
          await this.options.beginRuntimeSessionTurn(
            admittedRequest,
            interaction.turnToken,
            mode.kind === 'user' ? (mode.runtimeReviewOwner ?? 'renderer') : 'renderer',
            mode.kind === 'app-continuation' ? mode.planDelivery?.commandId : undefined,
            mode.kind === 'app-continuation' ? mode.delegatedMessageId : undefined,
            mode.kind === 'application'
              ? {
                  text: admittedRequest.text ?? '',
                  attribution: mode.attribution,
                  ...(mode.beforeSessionWrite
                    ? { beforeSessionWrite: mode.beforeSessionWrite }
                    : {})
                }
              : undefined,
            mode.kind === 'app-continuation',
            mode.kind === 'app-continuation' || notebookContinuation
              ? {
                  signal: notebookContinuation?.signal ?? interaction.signal,
                  assertCurrent: assertInteractionCurrent
                }
              : undefined
          )
        } catch (error) {
          if (mode.kind === 'application' && mode.attribution.feature === 'schedule')
            throw new SessionPromptAdmissionError('The scheduled prompt could not be admitted.', {
              cause: error
            })
          throw error
        }
      }
      if (notebookContinuation) {
        try {
          assertInteractionCurrent()
          notebookContinuation.commit()
          const continuation = notebookExecutionIntent(admittedRequest)
          if (continuation) markNotebookExecutionIntent(request, continuation)
        } catch (error) {
          if (!this.options.beginRuntimeSessionTurn) throw error
          preDispatchOutcome = notebookContinuation.signal.aborted
            ? { kind: 'not-dispatched' }
            : { kind: 'failed', error }
        }
      }
      if (!preDispatchOutcome) {
        // Admit replay from the request before the prompt merges any Side Chat advisory.
        if (
          admittedRequest.contextReset ||
          admittedRequest.historyPreamble ||
          admittedRequest.historyAttachments?.length ||
          admittedRequest.historyImages?.length
        ) {
          const entry = this.options.registry.lookup(admittedRequest.sessionId)
          if (entry?.attachment?.session === activeSession) entry.aggregate.clearFreshMainContext()
        }
        this.options.registry.select(admittedRequest.sessionId)
        this.options.recordAdmittedPrompt(admittedRequest)
      }
    } catch (error) {
      notebookExecutionIntent(admittedRequest)?.abandonUserExecution()
      const scope = interaction ?? reservation
      const cancelled = mode.kind === 'app-continuation' && scope.signal.aborted
      skill.close(cancelled ? 'cancelled' : rejectedSkillOutcome)
      try {
        if (cancelled) await this.options.interactions.cancellationCheckpoint(scope)
      } finally {
        this.options.interactions.release(scope)
      }
      if (cancelled) return { stopReason: 'cancelled' }
      if (mode.kind === 'app-continuation' && mode.delegatedMessageId) {
        throw new DelegateMessagePreAcceptanceError(
          error instanceof Error ? error.message : String(error),
          error
        )
      }
      throw error
    }

    if (!preDispatchOutcome) {
      this.safeCallback('prompt-start callback failed', () =>
        this.options.onPromptStarted(request.sessionId, interaction.turnToken, mode.promptAttemptId)
      )
      this.options.emitState()
      writeSendAttempt({ phase: 'prompt-admission', result: 'completed' })
      log.info('prompt start', {
        ...currentSendAttempt(),
        ...(mode.promptAttemptId ? { promptAttemptId: mode.promptAttemptId } : {}),
        sessionId: request.sessionId,
        textLength: request.text?.length ?? 0
      })
    }
    return this.executeTurn(
      {
        request: admittedRequest,
        traceThisRun,
        connectionGeneration: this.options.environment.connectionGeneration?.() ?? 0,
        mode,
        session: activeSession,
        interaction,
        skill,
        plan
      },
      preDispatchOutcome
    )
  }

  private async executeTurn(
    turn: AcpActivatedPromptTurn,
    preDispatchOutcome?: AcpPromptFinalizationOutcome
  ): Promise<PromptResponse> {
    const { request, session, interaction, skill } = turn
    const {
      artifacts,
      environment: env,
      executor,
      finalization,
      finalizer,
      interactions,
      plan,
      permission,
      preparation,
      registry
    } = this.options
    const sessionId = request.sessionId
    const promptTurn = interaction.sequence
    const turnToken = interaction.turnToken
    const eventIdentity = interaction.promptMessageId
      ? { promptMessageId: interaction.promptMessageId }
      : {}
    let promptBackend: AcpBackendGenerationView | undefined
    let artifact: ArtifactTurnHandle | undefined
    let prepared: PreparedPromptHandle | undefined
    let context: ContextWindowTurnHandle | undefined
    let skillInputs: Array<{ name: string; path: string }> = []
    let skillStarted = false
    let skillFinalized = false
    let userMessageEmitted = false
    let notebookProviderDispatched = false
    let everDispatched = false
    let authoring: { drafts: Map<string, SkillDraft>; branch: string; key: SkillDraft } | undefined
    let sideChatRelay: ReturnType<NonNullable<typeof env.sideChatRelays>['claim']>
    let sideChatRelaySettled = false
    const notebookWorkingFiles = new NotebookWorkingFileObserver()
    const planToolWait = new PlanToolWaitObserver()
    const emitUserMessage = (): void => {
      if (
        (turn.mode.kind !== 'user' && turn.mode.kind !== 'application') ||
        request.continuation ||
        request.suppressUserMessage ||
        userMessageEmitted
      )
        return
      userMessageEmitted = true
      env.pushUserMessage({
        sessionId,
        ...eventIdentity,
        text: request.text,
        ...(turn.mode.kind === 'application' ? { attribution: turn.mode.attribution } : {})
      })
    }
    let scheduleTurn: { ref: string; close: () => void } | undefined
    let teamTurnBilling: TeamTurnBilling | undefined
    const onTeamTurnBilling = (billing: TeamTurnBilling): void => {
      teamTurnBilling = mergeTeamTurnBilling(teamTurnBilling, billing)
    }
    const execute = async (): Promise<ProviderPromptOutcome> => {
      artifact = await artifacts.open(sessionId, turnToken, request.provenanceContext)
      if ((await this.checkpoint(interaction)) === 'cancelled') {
        return Object.freeze({ kind: 'not-dispatched' })
      }
      if (turn.mode.kind === 'user' && !request.continuation && !request.suppressUserMessage) {
        sideChatRelay = env.sideChatRelays?.claim(sessionId)
      }
      const preparationRequest = sideChatRelay
        ? {
            ...request,
            historyPreamble: [request.historyPreamble, sideChatRelay.historyPreamble]
              .filter((value): value is string => Boolean(value))
              .join('\n\n')
          }
        : request
      const aggregate = registry.lookup(sessionId)?.aggregate
      const snapshot = aggregate?.snapshot()
      if (turn.mode.kind === 'user' && turn.mode.runtimeReviewOwner === 'task')
        await env.prepareTaskNotebookRuntime?.(
          request,
          snapshot?.cwd ?? this.options.currentCwd(),
          interaction.signal
        )
      const backend = env.backend()
      promptBackend = backend
      const visibleUserPrompt =
        turn.mode.kind === 'user' &&
        turn.mode.runtimeReviewOwner !== 'task' &&
        !request.continuation &&
        !request.suppressUserMessage
      const planContext =
        turn.plan.active ?? turn.plan.protectedPending ?? turn.plan.protectedRejected
      // Every dispatched prompt carries the block until this provider context has been told the
      // current grant set. A cancelled or failed send leaves it pending for the next prompt.
      const providerContext = aggregate?.providerContextKey(session)
      const localAccessBlock = providerContext
        ? await env.authorizedDirectories?.prepare(
            providerContext,
            snapshot?.cwd ?? this.options.currentCwd()
          )
        : undefined
      const provenance = request.provenanceContext
      const user = notebookUserOperation(request)
      const direct = visibleUserPrompt && user && !user.task
      const previous = provenance?.messageBranchId
        ? aggregate?.skillDrafts.get(provenance.messageBranchId)
        : undefined
      const command = request.text?.trim().toLowerCase()
      // An unrelated turn must not inherit draft access just because routing returned nothing.
      const draftCommand =
        backend.framework.id === 'codebuddy' &&
        direct &&
        !request.permissionPrompts &&
        !request.turnIntent &&
        !request.forcedSkillIds?.length &&
        provenance?.promptMessageId &&
        previous?.name &&
        !previous.publishedId &&
        (command === `publish ${previous.name}` || command === `edit ${previous.name}`)
      prepared = await preparation.prepare({
        request: preparationRequest,
        classificationEnabled: visibleUserPrompt,
        markUserPromptText: visibleUserPrompt,
        connectionGeneration: turn.connectionGeneration,
        backend,
        tooling: env.tooling(),
        role: env.role?.(),
        specialistPrefix: snapshot?.specialistPrefix,
        sessionSetupPromptPrefix: snapshot?.sessionSetupPromptPrefix,
        projectId: this.options.resolveProjectId(sessionId),
        fallbackPromptMessageId: artifacts.promptMessageIdFor(artifact),
        bridgeSkillsAvailable: env.bridgeSkillsAvailable(),
        skillImportEnabled: env.skillImportEnabled(),
        skillImportTurnToken: turnToken,
        turnSkill: draftCommand
          ? {
              prepareProvider: (input) => skill.prepareProvider({ ...input, draftCommand: true })
            }
          : skill,
        omitMainScopeGuidance: () =>
          aggregate?.activeSession() === session && aggregate.isFreshMainContext(),
        selectedComputeHostIds: env.resolveComputeExecutionTargetIds?.(sessionId) ?? [],
        ...(planContext
          ? { protectedContext: formatPlanProtectedContext(planContext, turn.plan.source) }
          : {}),
        turnPromptReminders: [
          ...(request.turnIntent === 'plan-first' ? [PLAN_FIRST_TURN_PROMPT_REMINDER] : []),
          ...(localAccessBlock ? [localAccessBlock.text] : [])
        ],
        signal: interaction.signal,
        isCurrent: () => this.isCurrent(turn),
        cancellationCheckpoint: () => this.checkpoint(interaction),
        onTeamTurnBilling,
        contextEstimateInput: env.contextEstimateInput(sessionId),
        selectedContextWindow: env.selectedContextWindow(sessionId),
        ...(env.onSkillImportAttachmentEligible
          ? {
              onSkillImportAttachmentEligible: (uri: string) =>
                this.safeCallback('skill import attachment callback failed', () =>
                  env.onSkillImportAttachmentEligible?.(sessionId, turnToken, uri)
                )
            }
          : {})
      })
      if (prepared.status === 'cancelled') return Object.freeze({ kind: 'not-dispatched' })
      const readyPrepared = prepared
      skillInputs = [...readyPrepared.skillActivityInputs]
      context = readyPrepared.transferContextTurn()
      emitUserMessage()
      const unreadableUploads = readyPrepared.unreadableUploads
      const unreadablePromptMessageId = request.provenanceContext?.promptMessageId
      if (
        unreadableUploads?.length &&
        unreadablePromptMessageId &&
        this.options.markPromptUploadsUnreadable
      ) {
        try {
          await this.options.markPromptUploadsUnreadable({
            projectId: this.options.resolveProjectId(sessionId),
            sessionId,
            promptMessageId: unreadablePromptMessageId,
            uploads: unreadableUploads
          })
        } catch (error) {
          // The prompt already carries the named notice; a marker write failure is not a turn failure.
          try {
            log.warn('unreadable image marker write failed', {
              sessionId,
              ...errorLogFields(error)
            })
          } catch {
            // Diagnostics must not replace the prompt lifecycle.
          }
        }
      }
      if (skillInputs.length > 0) {
        env.emitSkillActivities(sessionId, promptTurn, skillInputs, 'in_progress')
        skillStarted = true
      }
      const promptSnapshot = registry.lookup(sessionId)?.aggregate.snapshot()
      promptBackend = env.backend()
      const framework = promptBackend.framework
      const cwd = promptSnapshot?.cwd ?? this.options.currentCwd()
      if (framework.id === 'codebuddy' && aggregate) {
        const continuingDraft = this.isDraftContinuation(request, turn.mode)
        if (
          (direct || continuingDraft) &&
          !request.permissionPrompts &&
          provenance?.promptMessageId &&
          provenance.messageBranchId &&
          (env.role?.() ?? 'primary') === 'primary' &&
          !snapshot?.specialistId &&
          !request.continuation &&
          isSkillAuthoringRoute(skillInputs)
        ) {
          const branch = provenance.messageBranchId
          const explicitCustomize =
            skillInputs.length === 1 &&
            skillInputs[0].name === 'customize' &&
            request.forcedSkillIds?.length === 1 &&
            request.forcedSkillIds[0] === 'customize'
          if (direct) user.assertCurrent()
          const pending = previous?.publishedId ? undefined : previous
          let key: SkillDraft | undefined
          if (continuingDraft) {
            key =
              pending ??
              (explicitCustomize && request.turnIntent === 'resume-skill' ? {} : undefined)
          } else if (explicitCustomize && request.turnIntent === 'create-skill') {
            key = {}
          } else if (explicitCustomize && request.turnIntent === 'resume-skill') {
            key = pending ?? {}
          } else if (!request.forcedSkillIds?.length && !request.turnIntent) {
            key = pending
          }
          if (key && !interaction.signal.aborted && this.isCurrent(turn)) {
            const byBranch = aggregate.skillDrafts
            if (previous && previous !== key) void previous.dispose?.()
            byBranch.set(branch, key)
            this.draftPrompts.set(key, provenance.promptMessageId)
            authoring = { drafts: byBranch, branch, key }
            // Only a separate, exact user reply can publish an existing draft.
            // Never infer confirmation from routed documents or model arguments.
            const scope: SkillAuthoringScope = {
              draft: key,
              publish: Boolean(
                direct && key.name && !request.turnIntent && command === `publish ${key.name}`
              )
            }
            this.authoringTurns.set(sessionId, (promptId) =>
              promptId === provenance.promptMessageId &&
              !interaction.signal.aborted &&
              this.isCurrent(turn)
                ? scope
                : undefined
            )
          }
        }
      }
      const scheduled =
        turn.mode.kind === 'application' && turn.mode.attribution.feature === 'schedule'
          ? turn.mode.attribution
          : undefined
      if (
        this.options.schedules &&
        (env.role?.() ?? 'primary') === 'primary' &&
        !snapshot?.specialistId &&
        !request.continuation &&
        !request.suppressUserMessage &&
        (scheduled || (turn.mode.kind === 'user' && turn.mode.runtimeReviewOwner !== 'task')) &&
        provenance?.agentFrameId &&
        provenance.messageBranchId
      ) {
        const origin = scheduled
          ? await this.options.schedules.originForOccurrence(
              scheduled.occurrenceId,
              this.options.resolveProjectId(sessionId),
              sessionId
            )
          : undefined
        scheduleTurn = this.options.schedules.open({
          promptMessageId: provenance.promptMessageId,
          target: {
            projectId: this.options.resolveProjectId(sessionId),
            sessionId,
            agentFrameId: provenance.agentFrameId,
            messageBranchId: provenance.messageBranchId
          },
          isCurrent: () =>
            !interaction.signal.aborted && interactions.current(sessionId) === interaction,
          origin
        })
      }
      let providerContent = readyPrepared.content
      let resumeAccepted: (() => Promise<void>) | undefined
      let resumeDispatch: (() => Promise<void>) | undefined
      let resumeNotDispatched: (() => Promise<void>) | undefined
      let publicationPrompt: string | undefined
      let publicationAttempted = false
      let deliveryClaimed = false
      let providerDispatched = false
      let accumulatedFacts: AcpProviderTurnResult | undefined
      let releaseNotebookBranch: (() => void) | undefined
      const frameworkId = promptSnapshot?.frameworkId ?? framework.id
      const resolveProjectTracing = this.options.resolveProjectTracing
      const executeProviderTurn = (): Promise<ProviderPromptOutcome> =>
        executor.execute({
          session,
          content: scheduleTurn
            ? attachScheduleTurnContext(
                providerContent,
                scheduleTurnPromptText({
                  frameworkId: promptSnapshot?.frameworkId ?? framework.id,
                  turnRef: scheduleTurn.ref,
                  scheduled
                }),
                (promptSnapshot?.frameworkId ?? framework.id) === 'open-science-agent'
                  ? { [SCHEDULE_TURN_META]: scheduleTurn.ref }
                  : undefined
              )
            : providerContent,
          cwd,
          frameworkId,
          onTeamTurnBilling,
          signal: interaction.signal,
          cancellationCheckpoint: () => this.checkpoint(interaction),
          ...(frameworkId === 'open-science-agent' &&
          turn.mode.kind === 'user' &&
          turn.mode.runtimeReviewOwner !== 'task' &&
          !request.continuation &&
          !request.suppressUserMessage &&
          !accumulatedFacts
            ? { harnessSteeringTurnToken: turnToken }
            : {}),
          ...(turn.traceThisRun
            ? { authorizeHarnessTracing: true as const }
            : frameworkId === 'open-science-agent' && resolveProjectTracing
              ? {
                  authorizeHarnessTracing: async (): Promise<boolean> => {
                    const projectId = registry.lookup(sessionId)?.aggregate.snapshot().projectId
                    return projectId ? resolveProjectTracing(projectId) : false
                  }
                }
              : {}),
          ...(!accumulatedFacts && readyPrepared.preDispatchModelCalls
            ? { preDispatchModelCalls: readyPrepared.preDispatchModelCalls }
            : {}),
          isCurrent: () => this.isCurrent(turn),
          isUserStopped: () => interactions.isCancellationAccepted(interaction, 'user'),
          beforeDispatch: async () => {
            if ((await this.checkpoint(interaction)) === 'cancelled') return 'cancelled'
            if (publicationPrompt && artifact) {
              // The provider slot may have been queued. Revalidate the same execution
              // against durable session state before issuing another write capability.
              if (!this.isCurrent(turn)) return 'cancelled'
              await this.options.beginRuntimeSessionTurn?.(
                request,
                turnToken,
                turn.mode.kind === 'user'
                  ? (turn.mode.runtimeReviewOwner ?? 'renderer')
                  : 'renderer'
              )
              const promptMessageId = artifacts.promptMessageIdFor(artifact)
              await artifacts.dispose(artifact)
              artifact = undefined
              if ((await this.checkpoint(interaction)) === 'cancelled' || !this.isCurrent(turn))
                return 'cancelled'
              artifact = await artifacts.open(
                sessionId,
                turnToken,
                request.provenanceContext ?? (promptMessageId ? { promptMessageId } : undefined)
              )
            }
            await env.beforePromptDispatch?.({
              appSessionId: sessionId,
              framework,
              providerSessionId: session.sessionId,
              cwd,
              request,
              signal: interaction.signal,
              assertCurrent: () => {
                interaction.signal.throwIfAborted()
                if (!this.isCurrent(turn))
                  throw new Error('ACP prompt interaction is no longer active')
              },
              ...(readyPrepared.skillRuntimeAllowlist
                ? { skillRuntimeAllowlist: readyPrepared.skillRuntimeAllowlist }
                : {})
            })
            if (!accumulatedFacts && request.historyPreamble) {
              log.info('session transcript replay dispatched', {
                sessionId,
                historyTextLength: request.historyPreamble.length,
                historyAttachmentCount: request.historyAttachments?.length ?? 0,
                historyImageCount: request.historyImages?.length ?? 0,
                ...env.diagnosticContext()
              })
            }
            if (resumeDispatch) {
              await resumeDispatch()
              deliveryClaimed = true
            }
            return this.checkpoint(interaction)
          },
          onDispatchAttempt: () => {
            releaseNotebookBranch = env.observeNotebookExecutionLoop?.({
              appSessionId: sessionId,
              providerSessionId: session.sessionId,
              request,
              signal: interaction.signal,
              assertCurrent: () => {
                interaction.signal.throwIfAborted()
                if (!this.isCurrent(turn)) throw new Error('Notebook Provider dispatch ended.')
              }
            })
            // A synchronous throw from session.prompt cannot prove that no request left.
            everDispatched = true
            if (turn.mode.kind === 'app-continuation') {
              turn.mode.onProviderDispatched?.()
            }
          },
          onDispatched: () => {
            providerDispatched = true
            notebookProviderDispatched = true
            env.commitNotebookDispatch?.(sessionId)
            notebookExecutionIntent(request)?.commitUserExecution()
          },
          captureStop: (response) => {
            if (plan.isProviderPaused?.(interaction)) {
              plan.providerStopped?.(interaction)
              return true
            }
            if (
              response.stopReason === 'end_turn' &&
              artifact &&
              !publicationAttempted &&
              turn.mode.kind !== 'app-continuation' &&
              env.tooling().artifacts
            ) {
              const files = notebookWorkingFiles.snapshot()
              if (files.length)
                publicationPrompt = env.artifactPublicationPrompt?.(sessionId, files)
              if (publicationPrompt) return true
            }
            return interactions.captureTerminal(interaction, 'stop', {
              drainingNotebook: Boolean(artifact && artifacts.isShellDraining?.(artifact))
            })
          },
          onAccepted: async () => {
            // The folder-access block travelled with the prompt this turn accepted. The synthetic
            // artifact-publication follow-up is a second dispatch of the same turn, so it must not
            // gate acknowledgement of a revision the provider already received.
            localAccessBlock?.commit()
            if (publicationPrompt) return
            if (resumeAccepted) {
              const accept = resumeAccepted
              resumeAccepted = undefined
              await accept()
            } else {
              await plan.providerAccepted(sessionId, turn.mode)
            }
            if (sideChatRelay && !sideChatRelaySettled) {
              sideChatRelaySettled = true
              try {
                await sideChatRelay.commit(request.provenanceContext?.promptMessageId)
              } catch (error) {
                log.warn('side chat advisory persistence failed after provider admission', {
                  sessionId,
                  ...errorLogFields(error)
                })
              }
            }
            // Receipts describe provider acceptance and keep their durable notifications. Only
            // the current turn may publish live acceptance and Skill completion after those waits.
            if (!this.isCurrent(turn)) return
            if (request.provenanceContext?.promptMessageId) {
              await env.onRuntimeSessionProviderAccepted?.(
                sessionId,
                request.provenanceContext.promptMessageId
              )
            }
            this.safeCallback('provider-prompt-accepted callback failed', () =>
              env.onProviderPromptAccepted?.(sessionId, turn.mode.promptAttemptId)
            )
            if (skillStarted && !skillFinalized) {
              env.emitSkillActivities(sessionId, promptTurn, skillInputs, 'completed')
              skillFinalized = true
            }
          },
          // Application turns are app-authored prompts, but their provider output is still the
          // Session's authoritative assistant turn. Route it through the normal event projection so
          // the response, tools, stop metadata, and durable transcript all settle. Dropping these
          // notifications left Reviewer Corrections with only the [Auditor] prompt persisted, so the
          // fix loop could never observe the completed correction and refused its scoped re-review.
          routeNotification: (notification) => {
            if (planToolWait.failed(notification)) plan.toolWaitFailed?.(interaction)
            this.safeCallback('Notebook working-file observation failed', () =>
              notebookWorkingFiles.observe(notification)
            )
            env.routeNotification(notification, sessionId)
          },
          reportBestEffortFailure: (stage, error) =>
            log.warn('provider prompt observation failed', {
              sessionId,
              stage,
              ...errorLogFields(error)
            })
        })

      for (;;) {
        // Release the shared Provider slot before waiting for human review.
        let outcome: ProviderPromptOutcome
        deliveryClaimed = false
        providerDispatched = false
        try {
          outcome = await this.options.serialization.run(framework, executeProviderTurn)
        } finally {
          releaseNotebookBranch?.()
          releaseNotebookBranch = undefined
          if (deliveryClaimed && !providerDispatched) await resumeNotDispatched?.()
        }
        if (outcome.kind !== 'stopped') {
          if (outcome.kind === 'not-dispatched' && accumulatedFacts) {
            interactions.captureTerminal(interaction, 'cancelled')
            return {
              kind: 'stopped',
              response: { stopReason: 'cancelled' },
              facts: accumulatedFacts
            }
          }
          return outcome
        }
        accumulatedFacts = accumulatedFacts
          ? combineProviderPromptFacts(accumulatedFacts, outcome.facts)
          : outcome.facts
        if (publicationPrompt && !publicationAttempted && artifact) {
          publicationAttempted = true
          // Drain outstanding writes before deciding whether this run is empty. A sealed
          // run with files is reused by the finalizer, including its existing claim.
          const sealed = await artifacts.sealForPublication(artifact).catch((error: unknown) => {
            // Leave publication failures to the normal finalizer and its bounded retry.
            log.warn('could not check Notebook artifact publication', {
              sessionId,
              ...errorLogFields(error)
            })
          })
          if (sealed === 'empty') {
            providerContent = publicationPrompt
            resumeDispatch = undefined
            resumeNotDispatched = undefined
            continue
          }
          if (!interactions.captureTerminal(interaction, 'stop'))
            return { kind: 'superseded', response: outcome.response }
        }
        if (!plan.isProviderPaused?.(interaction)) {
          return { ...outcome, facts: accumulatedFacts }
        }
        let resumed: Awaited<ReturnType<NonNullable<typeof plan.resumeAfterProviderStop>>>
        try {
          resumed = await plan.resumeAfterProviderStop?.(interaction)
        } catch (error) {
          if (!interaction.signal.aborted) throw error
        }
        if (!resumed || (await this.checkpoint(interaction)) === 'cancelled') {
          interactions.captureTerminal(interaction, 'cancelled')
          return { kind: 'stopped', response: { stopReason: 'cancelled' }, facts: accumulatedFacts }
        }
        publicationPrompt = undefined
        providerContent = resumed.content
        resumeAccepted = resumed.accepted
        resumeDispatch = resumed.dispatch
        resumeNotDispatched = resumed.notDispatched
      }
    }
    let outcome: AcpPromptFinalizationOutcome
    try {
      if (preDispatchOutcome?.kind === 'not-dispatched') await this.checkpoint(interaction)
      outcome = preDispatchOutcome ?? (await execute())
    } catch (error) {
      outcome = Object.freeze({
        kind: 'failed',
        error,
        ...(!everDispatched ? { execution: 'not-started' as const } : {})
      })
    } finally {
      this.authoringTurns.delete(sessionId)
      scheduleTurn?.close()
    }
    // The branch owns the creation flow even before the first edit. A detour,
    // cancellation or failed tool call ends only the per-turn grant.
    if (authoring?.key.publishedId && authoring.drafts.get(authoring.branch) === authoring.key) {
      authoring.drafts.delete(authoring.branch)
      await authoring.key.dispose?.()
    }
    if (!notebookProviderDispatched) notebookExecutionIntent(request)?.abandonUserExecution()
    if (sideChatRelay && !sideChatRelaySettled) {
      sideChatRelaySettled = true
      sideChatRelay.restore()
    }
    const model = promptBackend?.context.model ?? promptBackend?.session.model
    return finalizer.finalize(
      {
        sessionId,
        ...eventIdentity,
        interaction,
        interactions,
        permission,
        ...(prepared ? { prepared } : {}),
        ...(context ? { context } : {}),
        skill,
        ...(model ? { model } : {}),
        ...(teamTurnBilling ? { teamTurnBilling } : {}),
        providerName: promptBackend?.providerName,
        emitUserMessage,
        emitArtifact: (onPublished) => artifacts.publish(sessionId, artifact, onPublished),
        disposeArtifact: () => artifacts.dispose(artifact),
        drainNotebookOnStop: Boolean(artifact && artifacts.isShellDraining?.(artifact)),
        failPendingSkillActivities: () => {
          if (!skillStarted || skillFinalized) return
          env.emitSkillActivities(sessionId, promptTurn, skillInputs, 'failed')
          skillFinalized = true
        },
        recordContextUsed: (used) => {
          if (
            this.options.providerReconnectPending() ||
            interactions.current(sessionId) !== interaction
          ) {
            return false
          }
          const reconciled = this.options.contextUsage.reconcileUsed(sessionId, used)
          if (reconciled) this.options.emitState()
          return reconciled
        },
        errorMessage: finalization.errorMessage,
        errorKind: finalization.errorKind,
        pushEvent: finalization.pushEvent,
        ...(finalization.commitTerminal ? { commitTerminal: finalization.commitTerminal } : {}),
        interruptionCause: env.notebookInterruptionCause?.(request, outcome),
        retryTerminalCommits: () => finalization.retryTerminalCommits?.(sessionId),
        emitState: this.options.emitState,
        onPromptEnded: () => finalization.onPromptEnded(sessionId, turnToken),
        generationActivityChanged: finalization.generationActivityChanged,
        autoCompactIfNeeded: () => finalization.autoCompact(sessionId, session, interaction),
        beforeInteractionRelease: () => plan.beforeRelease(sessionId, interaction),
        afterInteractionRelease: async () => {
          await plan.afterRelease(sessionId)
          void finalization.compactIfIdle(sessionId)
        }
      },
      outcome
    )
  }

  private releaseReloadStartup(
    request: AcpPromptRequestState,
    reason: Parameters<AcpReloadStartupRelease>[0]
  ): void {
    const release = request.releaseReloadStartup
    request.releaseReloadStartup = undefined
    release?.(reason)
  }

  private activeSession(sessionId: string): ActiveSession | undefined {
    return this.options.registry.lookup(sessionId)?.attachment?.session
  }

  private assertSessionIdle(sessionId: string): void {
    const current = this.options.interactions.current(sessionId)
    if (!current) return
    if (current.kind === 'prompt') {
      throw new Error('An ACP prompt is already running for this session')
    }
  }

  private reserve(request: AcpPromptRequest): AcpPromptSessionInteractionScope {
    return this.options.interactions.reservePrompt({
      sessionId: request.sessionId,
      kind: 'prompt',
      ...(request.permissionPrompts ? { permissionPrompts: request.permissionPrompts } : {}),
      promptMessageId: request.provenanceContext?.promptMessageId,
      provenanceContext: this.taskProvenance(request, request.provenanceContext),
      ...(request.memoryEnabled !== undefined ? { memoryEnabled: request.memoryEnabled } : {}),
      turnToken: request.continuation?.originatingTurnToken,
      ...(request.referencedSessions?.length
        ? {
            referencedSessionIds: request.referencedSessions.map((reference) => reference.sessionId)
          }
        : {})
    })
  }

  private taskProvenance(
    request: AcpPromptRequest,
    provenance: AcpPromptRequest['provenanceContext']
  ): AcpPromptRequest['provenanceContext'] {
    if (!provenance) return undefined
    const { taskRunId: _untrusted, ...context } = provenance
    void _untrusted
    const taskRunId = taskPromptOwnerOf(request)
    return taskRunId ? { ...context, taskRunId } : context
  }

  private checkpoint(
    interaction: AcpPromptSessionInteractionScope
  ): Promise<'active' | 'cancelled'> {
    return this.options.interactions.cancellationCheckpoint(interaction)
  }

  private isCurrent(
    turn: Pick<AcpActivatedPromptTurn, 'request' | 'session' | 'interaction'>
  ): boolean {
    return (
      this.options.interactions.current(turn.request.sessionId) === turn.interaction &&
      this.activeSession(turn.request.sessionId) === turn.session
    )
  }

  private safeCallback(message: string, action: () => void): void {
    try {
      action()
    } catch (error) {
      try {
        log.error(message, errorLogFields(error))
      } catch {
        // Diagnostics must not replace the prompt lifecycle.
      }
    }
  }
}

export { AcpPromptTurnWorkflow, attachScheduleTurnContext }
export type {
  AcpPromptTurnMode,
  AcpPromptTurnPlanContext,
  AcpPromptTurnPlanWorkflow,
  AcpPromptTurnWorkflowOptions
}
