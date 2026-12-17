// Owns one complete Reviewer assessment from scope resolution through durable submission.

import { sharedCodeBuddySiteMatches } from '../settings/codebuddy-profile'
import { homedir } from 'node:os'

import type { ActiveSession } from '@agentclientprotocol/sdk'

import type {
  DelegatedReviewEvidenceScope,
  NewCheck,
  ReviewCheck,
  ReviewerLogEntry,
  ReviewWithChecks,
  TurnScope
} from '../../shared/reviewer'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { SessionAuxiliaryTurnUsageRecord } from '../session-persistence/auxiliary-turn-usage'
import type { AcpProviderTurnProbe } from '../acp/provider-turn-adapter'
import { ReviewerSessionDisposalError } from '../acp/reviewer-session-owner'
import type { ReviewerAcpRuntime } from './acp-runtime'
import { resolveTurnScopeWithArtifactDigests } from './artifact-digest'
import { ReviewerHostServer, type ArtifactVersionEvidenceResolvers } from './host-sdk'
import { ReviewerMcpServer, serializeReviewerEvidenceCoverage } from './mcp-server'
import type { ReviewRepository } from './repository'
import {
  appendFinalReviewerLogEntry,
  driveReviewerToStop,
  initializeReviewerLogBudget,
  type ReviewerLogDriveCallbacks
} from './reviewer-session-driver'
import {
  INITIAL_REVIEW_CHECKABILITY_GUIDANCE,
  REVIEWER_RUBRIC_SYSTEM_PROMPT_APPEND
} from './rubric'
import { buildReviewScopeSnapshot } from './scope-snapshot'
import { assertDelegatedReviewEvidenceScope } from './scope'
import { resolveReviewerTurnEvidence, type ReviewerFileEvidenceResolver } from './turn-evidence'

const log = createLogger('reviewer:orchestrator')

type ReviewMutationRunner = <Result>(mutation: () => Promise<Result>) => Promise<Result>
type ReviewerPromptResponse = Parameters<AcpProviderTurnProbe['finalize']>[0]['response']

type CommonAssessmentOptions = {
  session: PersistedChatSession
  sessionId: string
  scopeTurnMessageId: string
  scopeMessageBranchId?: string
  evidenceScope?: DelegatedReviewEvidenceScope
  turnMessageId: string
  projectId: string
  reviewRepository: ReviewRepository
  runSessionMutation?: ReviewMutationRunner
  acpRuntime: ReviewerAcpRuntime
  artifactStorageRoot: string
  artifactVersionResolvers?: ArtifactVersionEvidenceResolvers
  reviewerFileEvidenceResolver?: ReviewerFileEvidenceResolver
  reviewerMcpEntryPath?: string
  model: string
  onReviewUpdate?: (review: ReviewWithChecks) => void
  reviewerTimeoutMs: number
  reviewerMaxUpdates: number
  abortSignal?: AbortSignal
  recordUsage?: (record: SessionAuxiliaryTurnUsageRecord) => Promise<unknown>
}

type InitialAssessmentOptions = CommonAssessmentOptions & {
  mode: 'initial'
  onStarted?: () => void
  keepFlaggedReviewRunning?: boolean
}

type TrackedAssessmentOptions = CommonAssessmentOptions & {
  mode: 'tracked'
  resumedSourceFindingIds?: string[]
  onStarted?: () => void
  trackedChecks: readonly ReviewCheck[]
}

type ReviewAssessmentOptions = InitialAssessmentOptions | TrackedAssessmentOptions

export type ReviewAssessmentResult = {
  review: ReviewWithChecks
  submittedChecks: NewCheck[]
}

const runReviewMutation = <Result>(
  runner: ReviewMutationRunner | undefined,
  mutation: () => Promise<Result>
): Promise<Result> => (runner ? runner(mutation) : mutation())

const REVIEWER_ABORTED = 'reviewer session was aborted before stopping'
const REVIEWER_TIMEOUT = 'reviewer session timed out before stopping'
const REVIEWER_USAGE_PROBE_TIMEOUT_MS = 250
const CODEBUDDY_TOOL_DISCOVERY_TIMEOUT_MS = 10_000
const CODEBUDDY_CANCEL_TIMEOUT_MS = 1_000

const REVIEWER_BRIDGE_SCOPE_ERROR =
  'Reviewer request was not constrained to the reviewer-only tool scope.'

const REVIEWER_PROTOCOL_RECOVERY_PROMPT =
  'The previous turn ended without an accepted review submission.\n' +
  'Continue reviewing the same turn. Use the evidence already available and read any additional ' +
  'evidence needed to submit your checks through submit_findings.'

const waitForAssessmentStep = async <Result>(
  work: Promise<Result>,
  deadline: number,
  signal?: AbortSignal
): Promise<Result> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const interruption = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error(REVIEWER_ABORTED))
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(
      () => reject(new Error(REVIEWER_TIMEOUT)),
      Math.max(0, deadline - Date.now())
    )
  })

  try {
    return await Promise.race([interruption, work])
  } finally {
    clearTimeout(timer)
    if (abort) signal?.removeEventListener('abort', abort)
  }
}

const REVIEWER_COVERAGE_LOG_RESERVE_BYTES = 8 * 1_024

const buildBoundedCoverageLogEntry = (
  coverage: ReturnType<typeof serializeReviewerEvidenceCoverage>,
  maxEntryBytes: number
): ReviewerLogEntry => {
  const entryFor = (value: typeof coverage): ReviewerLogEntry => ({
    kind: 'tool',
    toolName: 'review_coverage',
    rawOutput: JSON.stringify(value),
    status: 'ok'
  })
  const fits = (entry: ReviewerLogEntry): boolean =>
    Buffer.byteLength(JSON.stringify(entry), 'utf8') <= maxEntryBytes
  const full = entryFor(coverage)
  if (fits(full)) return full

  const bounded: typeof coverage = {
    ...coverage,
    executionLogActivityIds: [...coverage.executionLogActivityIds],
    artifactReads: coverage.artifactReads.map((read) => ({
      ...read,
      requestedTargets: [...read.requestedTargets],
      actualTargets: [...read.actualTargets],
      limitations: [...read.limitations]
    })),
    truncation: {
      kind: 'coverage-truncated',
      omittedArtifactReads: 0,
      omittedExecutionLogActivityIds: 0,
      omittedRequestedTargets: 0,
      omittedActualTargets: 0,
      omittedLimitations: 0
    }
  }
  const truncation = bounded.truncation!
  let entry = entryFor(bounded)
  while (!fits(entry)) {
    const read = bounded.artifactReads.findLast((candidate) => candidate.limitations.length > 0)
    if (read) {
      read.limitations = read.limitations.slice(0, -1)
      truncation.omittedLimitations++
    } else {
      const actualRead = bounded.artifactReads.findLast(
        (candidate) => candidate.actualTargets.length > 0
      )
      if (actualRead) {
        actualRead.actualTargets = actualRead.actualTargets.slice(0, -1)
        truncation.omittedActualTargets++
      } else {
        const requestedRead = bounded.artifactReads.findLast(
          (candidate) => candidate.requestedTargets.length > 0
        )
        if (requestedRead) {
          requestedRead.requestedTargets = requestedRead.requestedTargets.slice(0, -1)
          truncation.omittedRequestedTargets++
        } else if (bounded.artifactReads.length > 0) {
          bounded.artifactReads.pop()
          truncation.omittedArtifactReads++
        } else if (bounded.executionLogActivityIds.length > 0) {
          bounded.executionLogActivityIds.pop()
          truncation.omittedExecutionLogActivityIds++
        } else {
          break
        }
      }
    }
    entry = entryFor(bounded)
  }
  return entry
}

type ReviewerCleanupResult = {
  rejectedToolCalls: number
  reviewerBridgeScoped: boolean | undefined
  runtimeCleanupFailed: boolean
  runtimeCleanupError?: unknown
}

// Disposal and MCP shutdown are independent: a broken ACP adapter must not strand the MCP server.
const cleanupReviewerResources = async (
  acpRuntime: ReviewerAcpRuntime,
  reviewerSession: ActiveSession | undefined,
  mcpServer: ReviewerMcpServer | undefined,
  reviewId: string
): Promise<ReviewerCleanupResult> => {
  let rejectedToolCalls = 0
  let reviewerBridgeScoped: boolean | undefined
  let runtimeCleanupFailed = false
  let runtimeCleanupError: unknown
  let providerClosed: Promise<void> | undefined

  if (reviewerSession) {
    try {
      const disposition = acpRuntime.disposeReviewerSession(reviewerSession)
      rejectedToolCalls = disposition.rejectedToolCalls
      reviewerBridgeScoped = disposition.reviewerBridgeScoped
      providerClosed = disposition.providerClosed
    } catch (error) {
      runtimeCleanupFailed = true
      if (error instanceof ReviewerSessionDisposalError) {
        rejectedToolCalls = error.disposition.rejectedToolCalls
        reviewerBridgeScoped = error.disposition.reviewerBridgeScoped
        providerClosed = error.disposition.providerClosed
        runtimeCleanupError = error.cause
      } else {
        runtimeCleanupError = error
      }
    }
  }
  // Attach immediately so a provider close failure cannot go unhandled during MCP shutdown.
  const providerClosing = providerClosed?.catch((error) => {
    log.error('reviewer provider cleanup failed', {
      reviewId,
      ...errorLogFields(error)
    })
    runtimeCleanupFailed = true
    runtimeCleanupError ??= error
  })

  try {
    await mcpServer?.stop()
  } catch (error) {
    log.error('reviewer MCP server cleanup failed', {
      reviewId,
      ...errorLogFields(error)
    })
  }
  await providerClosing

  return {
    rejectedToolCalls,
    reviewerBridgeScoped,
    runtimeCleanupFailed,
    ...(runtimeCleanupError === undefined ? {} : { runtimeCleanupError })
  }
}

// Runs either an initial assessment or a tracked fix-loop assessment. The discriminant changes only
// the durable grouping/allowlist and publication contract; all remote lifecycle behavior is shared.
export const runReviewAssessment = async (
  options: ReviewAssessmentOptions
): Promise<ReviewAssessmentResult> => {
  const {
    session,
    sessionId,
    scopeTurnMessageId,
    evidenceScope,
    turnMessageId,
    projectId,
    reviewRepository,
    runSessionMutation,
    acpRuntime,
    artifactStorageRoot,
    artifactVersionResolvers,
    reviewerFileEvidenceResolver,
    reviewerMcpEntryPath,
    model,
    onReviewUpdate,
    reviewerTimeoutMs,
    reviewerMaxUpdates,
    abortSignal,
    recordUsage
  } = options
  const trackedChecks = options.mode === 'tracked' ? options.trackedChecks : []

  const scope = await resolveTurnScopeWithArtifactDigests(
    session,
    scopeTurnMessageId,
    artifactStorageRoot,
    artifactVersionResolvers?.content,
    evidenceScope?.messageBranchId ?? options.scopeMessageBranchId
  )
  if (evidenceScope) assertDelegatedReviewEvidenceScope(session, scope, evidenceScope)
  const turnEvidence = await resolveReviewerTurnEvidence(
    session,
    scope,
    reviewerFileEvidenceResolver
  )
  const enrichedScope: TurnScope = {
    ...scope,
    ...(turnEvidence.sourceDocumentVersionIds.length > 0
      ? { sourceDocumentVersionIds: turnEvidence.sourceDocumentVersionIds }
      : {})
  }
  const scopeSnapshot = buildReviewScopeSnapshot(session, enrichedScope, turnEvidence)
  let review = await runReviewMutation(runSessionMutation, () =>
    reviewRepository.createReview({
      projectId,
      sessionId,
      turnMessageId,
      scope: enrichedScope,
      lifecycle: 'running',
      model,
      scopeSnapshot
    })
  )

  const runningReview: ReviewWithChecks = { ...review, checks: [], submittedChecks: [] }
  onReviewUpdate?.(runningReview)
  options.onStarted?.()

  log.info(options.mode === 'tracked' ? 'scoped re-review created' : 'review created', {
    reviewId: review.id,
    blocks: scope.blocks.length
  })

  let reviewerSession: ActiveSession | undefined
  let mcpServer: ReviewerMcpServer | undefined
  let assessmentDeadline: number | undefined
  let stopReason: string | undefined
  let reviewerStage: 'startup' | 'initial' | 'recovery' | 'cleanup' = 'startup'
  let rejectedToolCalls = 0
  let reviewerBridgeScoped: boolean | undefined
  let requiresBridgeScope = false
  let reviewerSessionFailed = false
  let reviewerSessionError: unknown
  const capturedLog: ReviewerLogEntry[] = []
  const reviewerLogDriveCallbacks: ReviewerLogDriveCallbacks = {
    onUpdate: (entry: ReviewerLogEntry): void => {
      capturedLog.push(entry)
    },
    logState: {}
  }
  initializeReviewerLogBudget(reviewerLogDriveCallbacks, {
    finalLogEntryReserveBytes: REVIEWER_COVERAGE_LOG_RESERVE_BYTES
  })
  const waitForPendingSubmission = async (): Promise<void> => {
    const pending = mcpServer?.pendingSubmission
    if (pending && assessmentDeadline !== undefined) {
      await waitForAssessmentStep(pending, assessmentDeadline, abortSignal)
    }
  }

  try {
    abortSignal?.throwIfAborted()
    const evidence = new ReviewerHostServer(
      session,
      enrichedScope,
      artifactStorageRoot,
      artifactVersionResolvers?.content,
      scopeSnapshot,
      {},
      artifactVersionResolvers?.trace,
      artifactVersionResolvers?.pagedContent,
      turnEvidence.sourceDocumentEvidence
    )
    mcpServer = new ReviewerMcpServer(
      enrichedScope,
      async () => {},
      evidence,
      options.mode,
      trackedChecks.map((check) => check.id),
      {
        command: process.execPath,
        entryPath: reviewerMcpEntryPath,
        reviewId: review.id,
        canAcceptSubmission: () =>
          !abortSignal?.aborted &&
          assessmentDeadline !== undefined &&
          Date.now() < assessmentDeadline,
        // The Reviewer backend is captured after its session is built but before it can invoke a
        // tool, so capability is resolved lazily at the content-read boundary.
        supportsImageInput: () => acpRuntime.captureBackend?.()?.context.supportsImageInput === true
      }
    )
    await mcpServer.start()
    abortSignal?.throwIfAborted()

    const reviewerPrompt = buildReviewerPrompt(enrichedScope, options.mode, trackedChecks)
    const reviewerCwd = session.cwd || homedir()
    const built = await acpRuntime.buildReviewerSession({
      cwd: reviewerCwd,
      ...(abortSignal ? { signal: abortSignal } : {}),
      mcpServers: [mcpServer.toAcpMcpServerConfig()],
      systemPromptAppend: REVIEWER_RUBRIC_SYSTEM_PROMPT_APPEND
    })
    reviewerSession = built.session
    abortSignal?.throwIfAborted()
    const backend = acpRuntime.captureBackend?.()
    const discovery = backend?.framework.id === 'codebuddy' ? mcpServer.toolsListed : undefined
    requiresBridgeScope = backend?.modelRoute === 'codex-bridge'
    // Codex bridge Sessions intentionally advertise a catalog-only model so
    // Codex enables classic function tools. The bridge rewrites requests to the configured upstream
    // model, which is retained as the context model. Persisting the catalog alias here makes Review
    // attribution claim GPT ran the audit even when the actual Reviewer was GLM or another provider.
    const runtimeModel =
      backend?.modelRoute === 'codex-bridge'
        ? (backend.context.model ?? model)
        : (backend?.session.model ?? backend?.context.model)
    if (runtimeModel && runtimeModel !== review.model) {
      review = await runReviewMutation(runSessionMutation, () =>
        reviewRepository.updateReview(review.id, { model: runtimeModel })
      )
      onReviewUpdate?.({ ...review, checks: [] })
    }
    if (options.mode === 'initial') {
      log.info('reviewer session started', { sessionId: reviewerSession.sessionId })
    }

    const reviewerPromptText = built.promptPrefix
      ? `${built.promptPrefix}\n\n${reviewerPrompt}`
      : reviewerPrompt
    // OpenCode reports cumulative Session snapshots. Use one baseline for the assessment so a
    // slow read cannot omit the first turn or count the recovery turn twice.
    const combineOpenCodeUsage = backend?.framework.id === 'opencode'
    let openCodeProbe: AcpProviderTurnProbe | undefined
    let lastOpenCodeResponse: ReviewerPromptResponse | undefined
    let recoveryRequestDispatched = false
    const captureUsage = (
      probe: AcpProviderTurnProbe,
      response: ReviewerPromptResponse,
      eventId: string
    ): void => {
      const completedAtMs = Date.now()
      // Provider reads and usage writes do not consume the time budget for Reviewer prompts.
      void (async () => {
        const facts = await probe.finalize({ response })
        if (facts.turnUsage && recordUsage && backend) {
          await recordUsage({
            projectId,
            sessionId,
            eventId,
            source: 'reviewer',
            frameworkId: backend.framework.id,
            ...(backend.providerId ? { providerId: backend.providerId } : {}),
            model: runtimeModel ?? (review.model || undefined),
            completedAtMs,
            usage: {
              ...facts.turnUsage,
              ...(facts.modelTurnCount === undefined ? {} : { turnCount: facts.modelTurnCount })
            }
          })
        }
      })().catch((error) => {
        log.warn('Reviewer usage capture failed', {
          reviewId: review.id,
          eventId,
          ...errorLogFields(error)
        })
      })
    }
    const cancelUsageProbe = async (
      probe: AcpProviderTurnProbe,
      eventId: string
    ): Promise<void> => {
      try {
        await probe.cancel()
      } catch (error) {
        log.warn('Reviewer usage cleanup failed', {
          reviewId: review.id,
          eventId,
          ...errorLogFields(error)
        })
      }
    }
    const runReviewerTurn = async (phase: 'initial' | 'recovery'): Promise<string | undefined> => {
      const eventId = `${review.id}:${phase}`
      let probe: AcpProviderTurnProbe | undefined
      let response: ReviewerPromptResponse | undefined
      try {
        const now = Date.now()
        const remaining =
          assessmentDeadline === undefined ? reviewerTimeoutMs : assessmentDeadline - now
        // Reserve most of the remaining time for review work even if the usage baseline is slow.
        const probeBudget = Math.min(REVIEWER_USAGE_PROBE_TIMEOUT_MS, Math.floor(remaining / 4))
        if (
          probeBudget > 0 &&
          !abortSignal?.aborted &&
          (phase === 'initial' || !combineOpenCodeUsage)
        ) {
          const beginning = acpRuntime.beginProviderTurnObservation?.({
            providerSessionId: built.session.sessionId,
            cwd: built.cwd
          })
          if (beginning) {
            try {
              probe = await waitForAssessmentStep(beginning, now + probeBudget, abortSignal)
              if (combineOpenCodeUsage) {
                openCodeProbe = probe
                probe = undefined
              }
            } catch (error) {
              // Release a probe that opens after its cutoff without letting it observe a later turn.
              void beginning.then(
                (lateProbe) => lateProbe && cancelUsageProbe(lateProbe, eventId),
                () => undefined
              )
              if (!abortSignal?.aborted) {
                log.warn('Reviewer usage baseline unavailable', {
                  reviewId: review.id,
                  eventId,
                  ...errorLogFields(error)
                })
              }
            }
          }
        }
        let prompt = reviewerPromptText
        if (phase === 'recovery') {
          // The provider probe can take time to open. Recheck immediately before dispatch in case
          // a final tool request from the previous turn has arrived in the meantime.
          await waitForPendingSubmission()
          if (mcpServer?.acceptedChecks !== undefined) return 'end_turn'
          const feedback = mcpServer?.submissionFeedback
          prompt = feedback
            ? `${REVIEWER_PROTOCOL_RECOVERY_PROMPT}\n\nSubmission validation feedback:\n${feedback}`
            : REVIEWER_PROTOCOL_RECOVERY_PROMPT
        }
        // CodeBuddy can finish both prompts before its MCP client discovers submit_findings.
        // Require this review's catalog before dispatch, within the same assessment budget.
        const dispatchStart = Date.now()
        if (phase === 'initial' && discovery) {
          await waitForAssessmentStep(
            discovery,
            dispatchStart + Math.min(CODEBUDDY_TOOL_DISCOVERY_TIMEOUT_MS, reviewerTimeoutMs),
            abortSignal
          )
        }
        if (abortSignal?.aborted) throw new Error(REVIEWER_ABORTED)
        const site =
          backend?.modelRoute === 'codebuddy-subscription' && backend.adapter.codeBuddySharedSite
        if (site && !sharedCodeBuddySiteMatches(site))
          throw new Error('Sign in to the selected site in CodeBuddy CLI.')
        assessmentDeadline ??= dispatchStart + reviewerTimeoutMs
        if (Date.now() >= assessmentDeadline) throw new Error(REVIEWER_TIMEOUT)
        if (phase === 'recovery') {
          log.info('reviewer requesting one recovery turn', {
            reviewId: review.id,
            validationRejected: mcpServer?.submissionFeedback !== undefined
          })
          recoveryRequestDispatched = true
        }
        const promptRequest = built.session.prompt([{ type: 'text', text: prompt }])
        const promptSettled = Promise.resolve(promptRequest).catch(() => undefined)
        const turnStopReason = await driveReviewerToStop(
          built.session,
          {
            timeoutMs: assessmentDeadline - Date.now(),
            maxUpdates: reviewerMaxUpdates,
            signal: abortSignal
          },
          {
            ...reviewerLogDriveCallbacks,
            onNotification: (notification) => (probe ?? openCodeProbe)?.observe?.(notification),
            onStop: (value) => {
              response = value
            }
          }
        ).catch(async (error) => {
          // On abort or driver failure, disposing the local handle alone leaves
          // CodeBuddy running. Give the interrupted prompt a bounded time to stop.
          if (built.cancelReviewerPrompt) {
            await waitForAssessmentStep(
              Promise.allSettled([built.cancelReviewerPrompt(), promptSettled]),
              Date.now() + CODEBUDDY_CANCEL_TIMEOUT_MS
            ).catch(() => undefined)
          }
          throw error
        })
        if (response) {
          if (openCodeProbe) lastOpenCodeResponse = response
          if (probe) {
            captureUsage(probe, response, eventId)
            probe = undefined
          }
        }
        if (turnStopReason === 'cancelled') {
          stopReason = turnStopReason
          throw new Error(REVIEWER_ABORTED)
        }
        await waitForPendingSubmission()
        log.info(
          phase === 'recovery' ? 'reviewer recovery session stopped' : 'reviewer session stopped',
          {
            reviewId: review.id,
            stopReason: turnStopReason,
            accepted: mcpServer?.acceptedChecks !== undefined
          }
        )
        return turnStopReason
      } finally {
        if (probe) await cancelUsageProbe(probe, eventId)
      }
    }
    try {
      reviewerStage = 'initial'
      stopReason = await runReviewerTurn('initial')
      if (stopReason === 'end_turn' && mcpServer.acceptedChecks === undefined) {
        const deadline = assessmentDeadline ?? 0
        if (abortSignal?.aborted) throw new Error(REVIEWER_ABORTED)
        if (Date.now() >= deadline) throw new Error(REVIEWER_TIMEOUT)
        let outputTruncated = false
        if (built.initialOutputTruncated) {
          outputTruncated = await waitForAssessmentStep(
            built.initialOutputTruncated(),
            deadline,
            abortSignal
          )
          await waitForPendingSubmission()
        }
        if (outputTruncated) {
          stopReason = 'max_tokens'
        } else if (mcpServer.acceptedChecks === undefined) {
          reviewerStage = 'recovery'
          stopReason = await runReviewerTurn('recovery')
        }
      }
    } finally {
      if (openCodeProbe) {
        const eventId = `${review.id}:${recoveryRequestDispatched ? 'assessment' : 'initial'}`
        if (lastOpenCodeResponse) captureUsage(openCodeProbe, lastOpenCodeResponse, eventId)
        else await cancelUsageProbe(openCodeProbe, eventId)
      }
    }
  } catch (error) {
    reviewerSessionFailed = true
    reviewerSessionError = error
    // A response or provider failure can race a submission already being validated. Stop at the
    // same deadline, and preserve the underlying failure if the submission never completes.
    if (
      !abortSignal?.aborted &&
      stopReason !== 'cancelled' &&
      (assessmentDeadline ?? 0) > Date.now()
    ) {
      await waitForPendingSubmission().catch(() => undefined)
    }
  } finally {
    if (mcpServer) {
      mcpServer.closeSubmissions()
      const coverage = serializeReviewerEvidenceCoverage(mcpServer.evidenceCoverage)
      appendFinalReviewerLogEntry(reviewerLogDriveCallbacks, (maxEntryBytes) =>
        buildBoundedCoverageLogEntry(coverage, maxEntryBytes)
      )
    }
    const cleanup = await cleanupReviewerResources(
      acpRuntime,
      reviewerSession,
      mcpServer,
      review.id
    )
    rejectedToolCalls = cleanup.rejectedToolCalls
    reviewerBridgeScoped = cleanup.reviewerBridgeScoped
    if (cleanup.runtimeCleanupFailed) {
      if (reviewerSessionFailed) {
        log.error(
          options.mode === 'tracked'
            ? 'scoped re-review session cleanup also failed'
            : 'reviewer session cleanup also failed',
          {
            reviewId: review.id,
            stage: 'cleanup',
            ...errorLogFields(cleanup.runtimeCleanupError)
          }
        )
      } else {
        reviewerSessionFailed = true
        reviewerSessionError = cleanup.runtimeCleanupError
        reviewerStage = 'cleanup'
      }
    }
  }

  const fail = async (errorMessage: string): Promise<ReviewAssessmentResult> => {
    try {
      review = await runReviewMutation(runSessionMutation, () =>
        reviewRepository.updateReview(review.id, {
          lifecycle: 'error',
          errorMessage,
          reviewerLog: capturedLog
        })
      )
    } catch (error) {
      log.error('review terminal state persistence failed', {
        reviewId: review.id,
        stage: 'terminal persistence',
        ...errorLogFields(error)
      })
      // The running row was already published. End it for this page even if storage is down.
      review = { ...runningReview, lifecycle: 'error', updatedAt: Date.now() }
    }
    const errorReview: ReviewWithChecks = { ...review, checks: [], submittedChecks: [] }
    onReviewUpdate?.(errorReview)
    return { review: errorReview, submittedChecks: [] }
  }

  const checksReceived = mcpServer?.acceptedChecks
  let sessionErrorMessage: string | undefined
  if (reviewerSessionFailed) {
    const details = (reviewerSessionError as { data?: { details?: unknown } } | null)?.data?.details
    sessionErrorMessage =
      reviewerSessionError instanceof Error &&
      reviewerSessionError.name === 'RequestError' &&
      reviewerSessionError.message === 'Internal error' &&
      typeof details === 'string' &&
      details.trim()
        ? details
        : reviewerSessionError instanceof Error
          ? reviewerSessionError.message
          : String(reviewerSessionError)
    log.error(
      options.mode === 'tracked' ? 'scoped re-review session failed' : 'reviewer session failed',
      {
        reviewId: review.id,
        stage: reviewerStage,
        accepted: checksReceived !== undefined,
        ...errorLogFields(reviewerSessionError),
        error: sessionErrorMessage
      }
    )
  }

  if (abortSignal?.aborted || stopReason === 'cancelled') return fail(REVIEWER_ABORTED)

  if (
    reviewerBridgeScoped === false ||
    (checksReceived !== undefined && requiresBridgeScope && reviewerBridgeScoped !== true)
  ) {
    log.error(
      options.mode === 'tracked'
        ? 'scoped re-review bridge isolation failed'
        : 'reviewer bridge isolation failed',
      { reviewId: review.id, stage: 'scope', rejectedToolCalls }
    )
    return fail(REVIEWER_BRIDGE_SCOPE_ERROR)
  }

  if (checksReceived === undefined) {
    const incompleteMessage =
      stopReason === 'max_tokens'
        ? 'Reviewer reached the model output limit without an accepted submit_findings submission.'
        : 'Reviewer stopped without an accepted submit_findings submission.'
    const errorMessage =
      sessionErrorMessage ??
      incompleteMessage +
        (rejectedToolCalls > 0
          ? ` ${rejectedToolCalls} tool call(s) were also rejected by the permission gate.`
          : '')
    log.error(
      options.mode === 'tracked'
        ? 'scoped re-review protocol incomplete'
        : 'review protocol incomplete',
      {
        reviewId: review.id,
        stage: reviewerStage,
        stopReason,
        validationRejected: mcpServer?.submissionFeedback !== undefined,
        error: errorMessage
      }
    )
    return fail(errorMessage)
  }

  let finalReview: ReviewWithChecks
  try {
    finalReview = await runReviewMutation(runSessionMutation, () => {
      if (abortSignal?.aborted) throw new Error(REVIEWER_ABORTED)
      return reviewRepository.commitScopedSubmission({
        mode: options.mode,
        reviewId: review.id,
        checks: checksReceived,
        expectedSourceFindingIds: trackedChecks.map((check) => check.id),
        ...(options.mode === 'tracked' && options.resumedSourceFindingIds
          ? { resumedSourceFindingIds: options.resumedSourceFindingIds }
          : {}),
        reviewerLog: capturedLog,
        keepFlaggedReviewRunning:
          options.mode === 'initial' && options.keepFlaggedReviewRunning === true
      })
    })
    review = finalReview
    log.info(options.mode === 'tracked' ? 'scoped re-review complete' : 'review complete', {
      reviewId: review.id,
      outcome: finalReview.outcome,
      checkCount: checksReceived.length,
      model: finalReview.model,
      assessmentKind:
        options.mode === 'initial' && checksReceived.length === 0
          ? 'no_checkable_claims'
          : 'assessed'
    })
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log.error(
      options.mode === 'tracked'
        ? 'scoped re-review persistence failed'
        : 'review persistence failed',
      { reviewId: review.id, stage: 'result persistence', ...errorLogFields(error) }
    )
    return fail(errorMessage)
  }

  if (options.mode === 'tracked') {
    const trackedById = new Map(trackedChecks.map((check) => [check.id, check]))
    const mutatedSourceReviewIds = new Set(
      checksReceived.flatMap((check) => {
        const source = check.sourceFindingId ? trackedById.get(check.sourceFindingId) : undefined
        return source ? [source.reviewId] : []
      })
    )
    if (mutatedSourceReviewIds.size > 0) {
      try {
        const allReviews = await reviewRepository.getReviewsForProjectSession(projectId, sessionId)
        for (const sourceReview of allReviews) {
          if (mutatedSourceReviewIds.has(sourceReview.id)) onReviewUpdate?.(sourceReview)
        }
      } catch (error) {
        log.error('review source projection read failed', {
          reviewId: review.id,
          stage: 'result publication',
          ...errorLogFields(error)
        })
      }
    }
    onReviewUpdate?.(finalReview)
  }

  return { review: finalReview, submittedChecks: checksReceived }
}

export const buildReviewerPrompt = (
  scope: TurnScope,
  mode: ReviewAssessmentOptions['mode'],
  trackedChecks: readonly ReviewCheck[] = []
): string => {
  const blockSummary =
    scope.blocks.length === 0
      ? 'This turn has no blocks (it may be empty).'
      : `This turn has ${scope.blocks.length} block(s): ` +
        scope.blocks
          .map((block) => `[${block.blockIndex}] ${block.kind}:${block.sourceId}`)
          .slice(0, 10)
          .join(', ') +
        (scope.blocks.length > 10 ? ', ...' : '')

  const workProductSummary =
    scope.artifactVersionIds.length === 0
      ? 'No work products in this turn.'
      : `Work product version IDs: ${scope.artifactVersionIds.join(', ')}`

  const trackedSummary =
    mode === 'initial'
      ? []
      : [
          '',
          'This is a fix-loop re-review. Disposition every tracked check exactly once by copying',
          '`sourceFindingId` unchanged into its check. Use pass if fixed, warn/fail if it remains:',
          JSON.stringify(
            trackedChecks.map((check) => ({
              sourceFindingId: check.id,
              previousStatus: check.status,
              claim: check.claim,
              evidence: check.evidence
            }))
          ),
          'You may report a newly discovered issue without sourceFindingId, but omission of any',
          'tracked check or reuse of an unknown/duplicate id is rejected.'
        ]

  const submissionInstruction =
    mode === 'tracked'
      ? 'This tracked re-review must submit a non-empty checks array that dispositions every tracked check.'
      : `${INITIAL_REVIEW_CHECKABILITY_GUIDANCE} Do not create a pass check merely because you ` +
        'read the turn or the agent replied.'

  return [
    `You are reviewing turn: ${scope.turnMessageId}`,
    '',
    blockSummary,
    workProductSummary,
    ...trackedSummary,
    '',
    'Use the reviewer tools in the session tool list. If needed, use the session-local tool for',
    'reading previous results when it is available. Do not use Bash, filesystem, network, or other tools.',
    '',
    'Read the audited turn, apply the review rubric, and submit your checks through submit_findings.',
    submissionInstruction
  ].join('\n')
}
