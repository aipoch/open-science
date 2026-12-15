import { providerErrorExcerpt } from '@aipoch/providers/errors'
import type { PromptResponse } from '@agentclientprotocol/sdk'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  ACP_ARTIFACT_CLEANUP_FAILED_EVENT_TITLE,
  ACP_PROMPT_FAILED_EVENT_TITLE,
  type AcpRuntimeEventInput
} from '../../shared/acp'
import { mergeTeamTurnBilling, type TeamTurnBilling } from '../../shared/team'
import type {
  AcpModelCallUsage,
  AcpTerminalContextWindow,
  AcpTurnTokenUsage
} from '../../shared/acp-usage-contract'
import { NotebookExecutionStopError } from '../../shared/notebook-execution-error'
import { readHarnessErrorDiagnostics } from '../../shared/failure/contract'
import { classifyFailure } from '../../shared/failure/classify'
import type { ContextWindowTurnHandle } from './context-usage-tracker'
import type { AcpPermissionContext } from './permission-context'
import { describePromptError, collectPromptFailureFacts } from './prompt-error'
import type { PreparedPromptHandle } from './prompt-preparation-owner'
import type { ProviderPromptOutcome } from './provider-prompt-executor'
import type { AcpProviderModelCallUsage } from './provider-turn-adapter'
import type {
  AcpPromptSessionInteractionScope,
  AcpSessionInteractionOwner as InteractionOwner
} from './session-interaction-owner'
import type { TurnSkillHandle, TurnSkillOutcome } from './turn-skill-owner'
const log = createLogger('acp')
type LogFields = Record<string, unknown>
type LogLevel = 'error' | 'info' | 'warn'
type RuntimeEventInput = AcpRuntimeEventInput
export type AcpPromptFinalizationOutcome =
  ProviderPromptOutcome | Readonly<{ kind: 'failed'; error: unknown; execution?: 'not-started' }>
export type AcpPromptFinalizationHandles = Readonly<{
  sessionId: string
  promptMessageId?: string
  interaction: AcpPromptSessionInteractionScope
  interactions: Pick<
    InteractionOwner,
    'captureTerminal' | 'current' | 'isCancellationAccepted' | 'release' | 'settle'
  >
  permission: Pick<AcpPermissionContext, 'clearCorrelationsForSession'>
  prepared?: Pick<PreparedPromptHandle, 'close'>
  context?: ContextWindowTurnHandle
  skill: Pick<TurnSkillHandle, 'close' | 'reloadDecision'>
  model?: string
  providerName?: string
  teamTurnBilling?: TeamTurnBilling
  emitUserMessage: () => void
  emitArtifact: (onPublished: () => void) => Promise<void>
  disposeArtifact: () => Promise<void>
  drainNotebookOnStop?: boolean
  failPendingSkillActivities: () => void
  recordContextUsed: (used: number) => boolean
  errorMessage: (error: unknown) => string
  errorKind: (error: unknown) => string | undefined
  pushEvent: (event: RuntimeEventInput) => void
  commitTerminal?: (event: RuntimeEventInput) => Promise<void>
  interruptionCause?: 'notebook-authority-lost'
  retryTerminalCommits?: () => void
  emitState: () => void
  beforeInteractionRelease: () => void
  afterInteractionRelease: () => Promise<void>
  onPromptEnded: () => void
  generationActivityChanged: () => void
  autoCompactIfNeeded: () => Promise<unknown>
}>
type ObservedPromptStop = Readonly<{
  response: PromptResponse
  turnUsage?: Extract<ProviderPromptOutcome, { kind: 'stopped' }>['facts']['turnUsage']
  modelTurnCount?: number
  modelCalls?: ReadonlyArray<AcpProviderModelCallUsage>
  terminalContextWindow?: AcpTerminalContextWindow
}>

type LogicalTurnUsage = Readonly<{
  turnUsage?: AcpTurnTokenUsage
  modelCalls?: ReadonlyArray<AcpProviderModelCallUsage>
  teamTurnBilling?: TeamTurnBilling
  unavailable?: true
  modelCallsUnavailable?: true
}>

const MAX_LOGICAL_TURN_USAGE_ENTRIES = 500

const inferredCallContextUsedTokens = (call: AcpProviderModelCallUsage): number | undefined => {
  if (call.contextUsedTokens !== undefined) return call.contextUsedTokens
  const used = call.inputTokens + call.cacheTokens
  return Number.isSafeInteger(used) ? used : undefined
}

const sumTurnUsage = (
  left: AcpTurnTokenUsage,
  right: AcpTurnTokenUsage
): AcpTurnTokenUsage | undefined => {
  const inputTokens = left.inputTokens + right.inputTokens
  const cacheTokens = left.cacheTokens + right.cacheTokens
  const outputTokens = left.outputTokens + right.outputTokens
  const hasCacheBreakdown =
    left.cachedReadTokens !== undefined &&
    left.cachedWriteTokens !== undefined &&
    right.cachedReadTokens !== undefined &&
    right.cachedWriteTokens !== undefined
  const cachedReadTokens = (left.cachedReadTokens ?? 0) + (right.cachedReadTokens ?? 0)
  const cachedWriteTokens = (left.cachedWriteTokens ?? 0) + (right.cachedWriteTokens ?? 0)
  const hasTurnCount = left.turnCount !== undefined && right.turnCount !== undefined
  const turnCount = (left.turnCount ?? 0) + (right.turnCount ?? 0)

  if (
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(cacheTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    !Number.isSafeInteger(cachedReadTokens) ||
    !Number.isSafeInteger(cachedWriteTokens) ||
    !Number.isSafeInteger(turnCount)
  ) {
    return undefined
  }

  return {
    inputTokens,
    cacheTokens,
    ...(hasCacheBreakdown ? { cachedReadTokens, cachedWriteTokens } : {}),
    outputTokens,
    ...(hasTurnCount ? { turnCount } : {})
  }
}

export class AcpPromptOutcomeFinalizer {
  // Detached ask-user replies resume as new provider prompts but keep the original Message identity.
  // Retain a bounded running total so every later stop describes that complete visible user turn.
  private readonly logicalTurnUsage = new Map<string, LogicalTurnUsage>()

  private accumulateTurnUsage(
    sessionId: string,
    promptMessageId: string | undefined,
    turnUsage: AcpTurnTokenUsage | undefined,
    modelCalls: ReadonlyArray<AcpProviderModelCallUsage> | undefined,
    teamTurnBilling: TeamTurnBilling | undefined
  ): LogicalTurnUsage {
    if (!promptMessageId)
      return { ...(turnUsage ? { turnUsage } : { unavailable: true }), teamTurnBilling }

    const key = `${sessionId.length}:${sessionId}${promptMessageId}`
    const previous = this.logicalTurnUsage.get(key)
    const billing = mergeTeamTurnBilling(previous?.teamTurnBilling, teamTurnBilling)
    const accumulated =
      !turnUsage || previous?.unavailable
        ? undefined
        : previous?.turnUsage
          ? sumTurnUsage(previous.turnUsage, turnUsage)
          : turnUsage
    const accumulatedModelCalls =
      !accumulated || !modelCalls || previous?.modelCallsUnavailable
        ? undefined
        : previous?.modelCalls
          ? [...previous.modelCalls, ...modelCalls]
          : [...modelCalls]
    const next: LogicalTurnUsage = accumulated
      ? {
          turnUsage: accumulated,
          ...(accumulatedModelCalls
            ? { modelCalls: accumulatedModelCalls }
            : { modelCallsUnavailable: true as const })
        }
      : { unavailable: true, modelCallsUnavailable: true }

    // Refresh insertion order so an active continuation is never the oldest retained entry.
    this.logicalTurnUsage.delete(key)
    const usage = billing ? { ...next, teamTurnBilling: billing } : next
    this.logicalTurnUsage.set(key, usage)
    if (this.logicalTurnUsage.size > MAX_LOGICAL_TURN_USAGE_ENTRIES) {
      const oldestKey = this.logicalTurnUsage.keys().next().value
      if (oldestKey) this.logicalTurnUsage.delete(oldestKey)
    }
    return usage
  }

  async finalize(
    handles: AcpPromptFinalizationHandles,
    outcome: AcpPromptFinalizationOutcome
  ): Promise<PromptResponse> {
    let artifactPublished = false
    let artifactRetryAttempted = false
    let userStopDisposal: Promise<void> | undefined
    let skillOutcome: TurnSkillOutcome = 'failed'
    let observedStop: ObservedPromptStop | undefined
    const sessionId = handles.sessionId
    const { context, interaction, interactions, permission } = handles
    const userStopped = interactions.isCancellationAccepted(interaction, 'user')
    const eventIdentity = handles.promptMessageId
      ? { promptMessageId: handles.promptMessageId, promptExecutionId: interaction.turnToken }
      : {}
    const interactionCurrent = (): boolean => interactions.current(sessionId) === interaction
    const logFields = (data: LogFields): LogFields => ({ sessionId, ...data })
    const clearPermission = (): void => permission.clearCorrelationsForSession(sessionId)
    const safeLog = (level: LogLevel, message: string, data: LogFields): void => {
      try {
        log[level](message, logFields(data))
      } catch {
        // Logging must not replace the outcome being handled.
      }
    }
    const safeCleanup = (message: string, action: () => void): void => {
      try {
        action()
      } catch (error) {
        safeLog('error', message, errorLogFields(error))
      }
    }
    const emitArtifact = async (): Promise<void> => {
      await handles.emitArtifact(() => (artifactPublished = true))
      artifactPublished = true
    }
    const retryArtifact = async (): Promise<boolean> => {
      artifactRetryAttempted = true
      try {
        await emitArtifact()
        return true
      } catch (error) {
        safeLog('error', 'artifact emit after prompt failure failed', errorLogFields(error))
        return false
      }
    }
    const publishObservedStop = async (failure?: unknown): Promise<boolean> => {
      if (!observedStop) return false
      if (
        userStopped &&
        (observedStop.response.stopReason === 'cancelled' || handles.drainNotebookOnStop)
      ) {
        // Disposal drains foreground Notebook work. Commit one terminal after its outcome.
        userStopDisposal ??= Promise.resolve().then(handles.disposeArtifact)
        try {
          await userStopDisposal
        } catch (error) {
          failure ??= error ?? new Error('Artifact cleanup failed')
        }
      }
      const terminal = interactions.settle(interaction, {
        ...(observedStop.turnUsage ? { turnUsage: observedStop.turnUsage } : {}),
        ...(observedStop.modelTurnCount === undefined
          ? {}
          : { modelTurnCount: observedStop.modelTurnCount })
      })
      if (!terminal) return false
      const logicalUsage = this.accumulateTurnUsage(
        sessionId,
        handles.promptMessageId,
        terminal.turnUsage,
        observedStop.modelCalls,
        handles.teamTurnBilling
      )
      const modelCallUsage: AcpModelCallUsage[] | undefined =
        handles.promptMessageId && logicalUsage.modelCalls
          ? logicalUsage.modelCalls.map((call, index) => ({
              id: `${handles.promptMessageId}:model-call:${index}`,
              index,
              ...call
            }))
          : undefined
      const event: RuntimeEventInput = {
        kind: failure === undefined ? 'stop' : 'error',
        level: failure === undefined ? 'info' : 'error',
        sessionId,
        ...eventIdentity,
        timestamp: terminal.timestamp,
        title: failure === undefined ? 'Prompt stopped' : ACP_PROMPT_FAILED_EVENT_TITLE,
        interruptionCause: failure === undefined ? handles.interruptionCause : undefined,
        text:
          failure === undefined
            ? observedStop.response.stopReason
            : describePromptError(failure, { model: handles.model }),
        turnUsage: logicalUsage.turnUsage,
        ...(modelCallUsage ? { modelCallUsage } : {}),
        ...(logicalUsage.teamTurnBilling ? { teamTurnBilling: logicalUsage.teamTurnBilling } : {}),
        ...(observedStop.terminalContextWindow
          ? {
              terminalContextWindow:
                failure === undefined
                  ? observedStop.terminalContextWindow
                  : { ...observedStop.terminalContextWindow, termination: { kind: 'error' } }
            }
          : {}),
        ...(failure === undefined ? { raw: observedStop.response } : {}),
        ...(failure === undefined
          ? {}
          : {
              ...(failure instanceof NotebookExecutionStopError && failure.stop
                ? {}
                : { artifactFailure: true }),
              failure: classifyFailure(collectPromptFailureFacts(failure, handles))
            })
      } as RuntimeEventInput
      if (handles.commitTerminal) await handles.commitTerminal(event)
      else handles.pushEvent(event)
      return true
    }
    try {
      if (outcome.kind === 'failed') throw outcome.error
      if (outcome.kind === 'superseded') return outcome.response
      if (outcome.kind === 'not-dispatched') {
        skillOutcome = 'cancelled'
        const response: PromptResponse = { stopReason: 'cancelled' }
        const capturedContext = context?.captureTerminal()
        observedStop = {
          response,
          ...(capturedContext
            ? {
                terminalContextWindow: {
                  termination: { kind: 'stop', stopReason: response.stopReason },
                  ...capturedContext
                }
              }
            : {})
        }
        if (!interactions.captureTerminal(interaction, 'cancelled')) return response
        handles.emitUserMessage()
        await emitArtifact()
        safeLog('info', 'prompt stopped', { stopReason: response.stopReason })
        context?.fail()
        await publishObservedStop()
        return response
      }
      const { response, facts } = outcome
      skillOutcome = response.stopReason === 'cancelled' ? 'cancelled' : 'completed'
      const providerContextReconciled =
        facts.contextUsedTokens !== undefined && handles.recordContextUsed(facts.contextUsedTokens)
      const capturedContext = context?.captureTerminal(providerContextReconciled)
      observedStop = {
        response,
        ...(facts.turnUsage ? { turnUsage: facts.turnUsage } : {}),
        ...(facts.modelTurnCount === undefined ? {} : { modelTurnCount: facts.modelTurnCount }),
        ...(facts.modelCalls
          ? {
              modelCalls: facts.modelCalls.map((call) => ({
                ...call,
                ...(inferredCallContextUsedTokens(call) === undefined
                  ? {}
                  : { contextUsedTokens: inferredCallContextUsedTokens(call) }),
                ...(capturedContext?.contextWindow.size === undefined
                  ? {}
                  : { contextWindowSize: capturedContext.contextWindow.size })
              }))
            }
          : {}),
        ...(capturedContext
          ? {
              terminalContextWindow: {
                termination: { kind: 'stop', stopReason: response.stopReason },
                ...capturedContext,
                ...(facts.lastModelStepUsage ? { modelStepUsage: facts.lastModelStepUsage } : {})
              }
            }
          : {})
      }
      if (context?.complete()) handles.emitState()
      await emitArtifact()
      safeLog('info', 'prompt stopped', { stopReason: response.stopReason })
      await publishObservedStop()
      // Automatic compact is a follow-on provider prompt. Awaiting it here keeps the current
      // sendPrompt admission lease and `promptInFlight` until compact finishes, so a queued
      // follow-up `acp:send-prompt` never replies. Compact after the prompt interaction releases.
      return response
    } catch (error) {
      if (observedStop) {
        context?.complete()
        if (!artifactPublished && (await retryArtifact()) && handles.commitTerminal) {
          await publishObservedStop()
          return observedStop.response
        }
        if (await publishObservedStop(handles.commitTerminal ? error : undefined)) {
          safeLog('warn', 'prompt terminal finalization failed', errorLogFields(error))
        }
        throw error
      }
      if (!interactionCurrent()) {
        context?.supersede()
        throw error
      }
      if (!interactions.captureTerminal(interaction, 'error')) throw error
      const capturedContext = context?.captureTerminal()
      context?.fail()
      safeCleanup('skill activity cleanup failed', handles.failPendingSkillActivities)
      const facts = collectPromptFailureFacts(error, handles)
      const failure = classifyFailure(facts)
      const excerpt = facts.providerExcerpt ?? providerErrorExcerpt(facts.responseMessage)
      safeLog('error', 'prompt failed', {
        ...(facts.origin === 'provider'
          ? {
              error: { ...(excerpt ? { message: excerpt } : {}), status: facts.status },
              ...readHarnessErrorDiagnostics({ code: facts.code, requestId: facts.requestId }),
              model: facts.model
            }
          : errorLogFields(error)),
        ...eventIdentity,
        phase: 'prompt',
        reason: failure.reason
      })
      if (failure.diagnostics.protocol && failure.contextOverflowSource !== 'local')
        safeLog('error', 'model request failed', { reason: failure.reason, ...failure.diagnostics })
      const text =
        (failure.reason === 'internal/model-request-stack-overflow'
          ? failure.diagnostics.raw
          : (failure.responseMessage ?? excerpt)) ?? describePromptError(error, handles, facts)
      const recoverable =
        failure.category === 'session'
          ? 'session-lost'
          : failure.reason === 'input/context-overflow'
            ? 'context-overflow'
            : undefined
      const terminal = interactions.settle(interaction, {})
      if (!terminal) throw error
      const hasPreviousBilling =
        handles.promptMessageId !== undefined &&
        this.logicalTurnUsage.get(`${sessionId.length}:${sessionId}${handles.promptMessageId}`)
          ?.teamTurnBilling !== undefined
      const billing =
        handles.teamTurnBilling || hasPreviousBilling
          ? this.accumulateTurnUsage(
              sessionId,
              handles.promptMessageId,
              undefined,
              undefined,
              handles.teamTurnBilling
            ).teamTurnBilling
          : undefined
      const failureEvent: RuntimeEventInput = {
        kind: 'error',
        level: 'error',
        ...(outcome.kind === 'failed' && outcome.execution ? { execution: outcome.execution } : {}),
        recoverable,
        failure,
        sessionId,
        ...eventIdentity,
        timestamp: terminal.timestamp,
        title: ACP_PROMPT_FAILED_EVENT_TITLE,
        text,
        ...(billing ? { teamTurnBilling: billing } : {}),
        ...(capturedContext
          ? {
              terminalContextWindow: {
                termination: { kind: 'error' },
                ...capturedContext
              }
            }
          : {})
      }
      if (handles.commitTerminal) await handles.commitTerminal(failureEvent)
      else handles.pushEvent(failureEvent)
      throw error
    } finally {
      let stopFailure: unknown
      safeCleanup('prompt preparation cleanup failed', () => handles.prepared?.close())
      if (!artifactPublished && !artifactRetryAttempted) await retryArtifact()
      try {
        await (userStopDisposal ?? handles.disposeArtifact())
      } catch (error) {
        if (userStopDisposal || error instanceof NotebookExecutionStopError) {
          stopFailure = error ?? new Error('Artifact cleanup failed')
          skillOutcome = 'failed'
        }
        // Outside a user Stop the terminal was already committed before cleanup.
        if (!userStopDisposal)
          safeCleanup('Artifact cleanup event failed', () =>
            handles.pushEvent({
              kind: 'system',
              level: 'warning',
              sessionId,
              ...eventIdentity,
              title: ACP_ARTIFACT_CLEANUP_FAILED_EVENT_TITLE,
              ...(error instanceof NotebookExecutionStopError && error.stop
                ? { failure: classifyFailure(collectPromptFailureFacts(error, handles)) }
                : {}),
              text: handles.errorMessage(error)
            })
          )
      }
      const ownsInteraction = interactionCurrent()
      if (ownsInteraction) {
        safeCleanup('interaction pre-release failed', handles.beforeInteractionRelease)
        safeCleanup('permission cleanup failed', clearPermission)
      }
      safeCleanup('context cleanup failed', () => context?.supersede())
      safeCleanup('interaction cleanup failed', () => interactions.release(interaction))
      if (ownsInteraction) {
        safeCleanup('prompt-end callback failed', handles.onPromptEnded)
        safeCleanup('terminal retry scheduling failed', () => handles.retryTerminalCommits?.())
        try {
          await handles.afterInteractionRelease()
        } catch (error) {
          safeLog('error', 'interaction post-release failed', errorLogFields(error))
        }
      } else if (!interactions.current(sessionId)) {
        // A connection close already released this interaction and its admission while the turn's
        // terminal commit was retained. A newer interaction schedules retries when it releases.
        safeCleanup('terminal retry scheduling failed', () => handles.retryTerminalCommits?.())
      }
      safeCleanup('emitState after prompt turn failed', handles.emitState)
      safeCleanup('prompt skill cleanup failed', () => handles.skill.close(skillOutcome))
      if (handles.skill.reloadDecision.kind === 'continue')
        safeCleanup('activity callback failed', handles.generationActivityChanged)
      // A failed process stop must override provider cancellation, after every owner is released.
      // eslint-disable-next-line no-unsafe-finally
      if (stopFailure !== undefined) throw stopFailure
    }
  }
}
