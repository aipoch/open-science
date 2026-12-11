// Owns the bounded Reviewer correction loop and its durable re-review lifecycle.

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  REVIEW_CORRECTION_CONTEXT_CHANGED,
  type TurnScope,
  type ReviewCheck,
  type ReviewWithChecks
} from '../../shared/reviewer'
import type { PersistedChatSession } from '../../shared/session-persistence'
import {
  ReviewerCorrectionContext,
  ReviewerCorrectionContextChangedError
} from './correction-context'
import type { ReviewerAcpRuntime } from './acp-runtime'
import { ReviewerCorrectionOwner } from './correction'
import type { SessionAuxiliaryTurnUsageRecord } from '../session-persistence/auxiliary-turn-usage'
import type { ArtifactVersionEvidenceResolvers } from './host-sdk'
import { runReviewAssessment } from './review-assessment-owner'
import type { ReviewRepository } from './repository'
import { resolveTurnScope } from './scope'
import { toErrorMessage } from '../error-message'
import type { ReviewerFileEvidenceResolver } from './turn-evidence'

const log = createLogger('reviewer:orchestrator')

type SessionProvider = (
  sessionId: string
) => PersistedChatSession | undefined | Promise<PersistedChatSession | undefined>

type ReviewMutationRunner = <Result>(mutation: () => Promise<Result>) => Promise<Result>

const runReviewMutation = <Result>(
  runner: ReviewMutationRunner | undefined,
  mutation: () => Promise<Result>
): Promise<Result> => (runner ? runner(mutation) : mutation())

const SESSION_REFRESH_POLL_MS = 50

type FixLoopTerminalTrigger = NonNullable<ReviewCheck['unaddressedTrigger']>

class FixLoopDispositionWriteError extends Error {
  constructor(
    cause: unknown,
    readonly trigger: FixLoopTerminalTrigger,
    readonly note: string
  ) {
    super(toErrorMessage(cause), { cause })
  }
}

const terminalDispositions = (
  checks: ReviewCheck[],
  trigger: FixLoopTerminalTrigger,
  note: string
): Parameters<ReviewRepository['commitFindingDispositions']>[0] =>
  checks.map((check) => ({
    reviewId: check.reviewId,
    sourceFindingId: check.id,
    trigger,
    outcome: 'unaddressed',
    note,
    assessedArtifactVersionId: check.artifactVersionId
  }))

export const settleFailedReviewerFixLoop = async (options: {
  review: ReviewWithChecks
  knownReviews: ReadonlyMap<string, ReviewWithChecks>
  initialChecks: readonly ReviewCheck[]
  reviewRepository: ReviewRepository
  runSessionMutation?: ReviewMutationRunner
  abortSignal?: AbortSignal
  error: unknown
}): Promise<{ persisted: boolean; updates: ReviewWithChecks[] }> => {
  const { review, knownReviews, initialChecks, reviewRepository, runSessionMutation, error } =
    options
  const { id, projectId, sessionId, turnMessageId } = review
  const trigger = options.abortSignal?.aborted
    ? 'aborted'
    : error instanceof FixLoopDispositionWriteError
      ? error.trigger
      : 'correction_failed'
  const note = options.abortSignal?.aborted
    ? 'The fix loop was aborted by the user.'
    : error instanceof FixLoopDispositionWriteError
      ? error.note
      : 'The fix loop was interrupted.'
  let history: ReviewWithChecks[]
  let historyLoaded = false
  try {
    history = await reviewRepository.getReviewsForProjectSession(projectId, sessionId)
    historyLoaded = true
  } catch (readError) {
    log.error('fix loop failure history read failed', {
      reviewId: id,
      ...errorLogFields(readError)
    })
    history = [...knownReviews.values()]
  }

  const scopedReviews = history.filter(
    (candidate) =>
      candidate.projectId === projectId &&
      candidate.sessionId === sessionId &&
      candidate.turnMessageId === turnMessageId
  )
  const chainIds = new Set([id, ...initialChecks.map((check) => check.reviewId)])
  // Follow durable assessments of this chain's findings, including a commit that completed just
  // before its response was interrupted. A separate Review of the same turn has no such link.
  let previousSize: number
  do {
    previousSize = chainIds.size
    for (const candidate of scopedReviews) {
      if (
        candidate.submittedChecks?.some(
          (item) => item.kind === 'tracked' && chainIds.has(item.sourceCheck.reviewId)
        )
      )
        chainIds.add(candidate.id)
    }
  } while (chainIds.size > previousSize)

  const chain = scopedReviews.filter((candidate) => chainIds.has(candidate.id))
  const open = chain.flatMap((candidate) =>
    candidate.checks.filter(
      (check) => check.resolution === 'open' && (check.status === 'warn' || check.status === 'fail')
    )
  )
  let projectedIds = new Set(open.map((check) => check.id))
  let persisted = false
  if (historyLoaded) {
    try {
      const dispositions = await runReviewMutation(runSessionMutation, () =>
        reviewRepository.commitFindingDispositions(
          terminalDispositions(open, trigger, note).map((input) => ({ ...input, onlyIfOpen: true }))
        )
      )
      projectedIds = new Set(dispositions.map((disposition) => disposition.sourceFindingId))
      persisted = true
    } catch (writeError) {
      log.error('fix loop failure disposition persistence failed', {
        reviewId: id,
        ...errorLogFields(writeError)
      })
    }
  }

  if (persisted) {
    try {
      const latest = await reviewRepository.getReviewsForProjectSession(projectId, sessionId)
      return { persisted, updates: latest.filter((candidate) => chainIds.has(candidate.id)) }
    } catch (readError) {
      log.error('fix loop terminal projection read failed', {
        reviewId: id,
        ...errorLogFields(readError)
      })
    }
  }

  const applyDisposition = (check: ReviewCheck): ReviewCheck =>
    projectedIds.has(check.id) && check.resolution === 'open'
      ? { ...check, resolution: 'unaddressed', unaddressedTrigger: trigger, unaddressedNote: note }
      : check
  return {
    persisted,
    updates: chain.map((candidate) => ({
      ...candidate,
      updatedAt: Math.max(candidate.updatedAt + 1, Date.now()),
      checks: candidate.checks.map(applyDisposition),
      submittedChecks: candidate.submittedChecks?.map((item) =>
        item.kind === 'new'
          ? { ...item, check: applyDisposition(item.check) }
          : { ...item, sourceCheck: applyDisposition(item.sourceCheck) }
      )
    }))
  }
}

// Options for the Phase 3 fix loop.
type ReviewerFixLoopOptions = {
  resumeCorrection?: { promptMessageId: string; turnMessageId: string; round: number }
  onAssessmentStarted?: () => void
  sessionId: string
  // The original turn's message id (shared across all Review rows in this closure).
  originalTurnMessageId: string
  correctionScope?: TurnScope
  // The snapshot read by the assessment, never the fresh Session loaded after it finishes.
  reviewedSession: PersistedChatSession
  // The currently-open warn/fail checks to carry forward into each re-review.
  openChecks: ReviewCheck[]
  projectId: string
  mainSessionId: string
  getSession: SessionProvider
  reviewRepository: ReviewRepository
  runSessionMutation?: ReviewMutationRunner
  // Main Agent runtime used for [Auditor] correction turns.
  acpRuntime: ReviewerAcpRuntime
  // Runtime pinned for every scoped Reviewer re-assessment in this chain.
  reviewerAcpRuntime?: ReviewerAcpRuntime
  artifactStorageRoot: string
  artifactVersionResolvers?: ArtifactVersionEvidenceResolvers
  reviewerFileEvidenceResolver?: ReviewerFileEvidenceResolver
  reviewerMcpEntryPath?: string
  model: string
  onReviewUpdate?: (review: ReviewWithChecks) => void
  onCorrectionPrompt?: (text: string) => void
  onCorrectionFailed?: () => void
  reviewerTimeoutMs: number
  reviewerMaxUpdates: number
  maxRounds: number
  sessionRefreshTimeoutMs: number
  // Cancels loads, correction admission, and active tracked assessments.
  abortSignal?: AbortSignal
  recordUsage?: (record: SessionAuxiliaryTurnUsageRecord) => Promise<unknown>
}

const waitForCorrectionAgentMessage = async (options: {
  sessionId: string
  correctionPromptMessageId: string
  messageIdsBefore: ReadonlySet<string>
  getSession: SessionProvider
  timeoutMs: number
  abortSignal?: AbortSignal
}): Promise<
  | {
      session: PersistedChatSession
      message: PersistedChatSession['messages'][number]
    }
  | undefined
> => {
  const deadline = Date.now() + options.timeoutMs

  for (;;) {
    if (options.abortSignal?.aborted) return undefined

    const latest = await options.getSession(options.sessionId)
    if (options.abortSignal?.aborted) return undefined
    const correction = latest?.messages.find(
      (message) =>
        !options.messageIdsBefore.has(message.id) &&
        message.role === 'agent' &&
        message.status === 'complete' &&
        message.responseToMessageId === options.correctionPromptMessageId
    )
    if (latest && correction) return { session: latest, message: correction }

    if (Date.now() >= deadline) return undefined
    await new Promise<void>((resolve) => setTimeout(resolve, SESSION_REFRESH_POLL_MS))
  }
}

// Runs the Phase 3 bounded re-review loop. For each round (up to maxRounds):
// 1. Injects [Auditor] with the still-open warn/fail checks.
// 2. The main agent produces a correction turn.
// 3. Re-reviews the correction turn's new blocks.
// 4. Updates each original finding by its stable sourceFindingId:
//    - pass → resolved
//    - warn/fail → incrementReflagCount; stays open
//    - missing/unknown/duplicate id → submission rejected, original stays open
// 5. If all resolved or cap reached, stops.
// Cap termination marks remaining open warn/fail checks as 'unaddressed'.
export const runReviewerFixLoop = async (options: ReviewerFixLoopOptions): Promise<void> => {
  const {
    sessionId,
    originalTurnMessageId,
    projectId,
    mainSessionId,
    getSession,
    reviewRepository,
    runSessionMutation,
    acpRuntime,
    reviewerAcpRuntime = acpRuntime,
    artifactStorageRoot,
    artifactVersionResolvers,
    reviewerFileEvidenceResolver,
    reviewerMcpEntryPath,
    model,
    onReviewUpdate,
    onCorrectionPrompt,
    onCorrectionFailed,
    reviewerTimeoutMs,
    reviewerMaxUpdates,
    maxRounds,
    sessionRefreshTimeoutMs,
    abortSignal,
    recordUsage
  } = options

  let openChecks = [...options.openChecks]
  const correctionScope =
    options.correctionScope ?? resolveTurnScope(options.reviewedSession, originalTurnMessageId)
  let correctionContext: ReviewerCorrectionContext | undefined
  let causeReviewId = openChecks[0]?.reviewId
  const correctionOwner = new ReviewerCorrectionOwner({ acpRuntime, onCorrectionPrompt })
  const commitDispositionBatch = async (
    inputs: Parameters<ReviewRepository['commitFindingDispositions']>[0]
  ): Promise<void> => {
    if (inputs.length === 0) return
    await runReviewMutation(runSessionMutation, () =>
      reviewRepository.commitFindingDispositions(inputs)
    )

    // Finding/disposition writes change the original Review card without creating a new Review row.
    // Push each mutated row after commit so open Reviewer and Provenance surfaces reload immediately.
    const mutatedReviewIds = new Set(inputs.map((input) => input.reviewId))
    const reviews = await reviewRepository.getReviewsForProjectSession(projectId, sessionId)
    for (const review of reviews) {
      if (mutatedReviewIds.has(review.id)) onReviewUpdate?.(review)
    }
  }
  const markOpenChecksUnaddressed = async (
    trigger: FixLoopTerminalTrigger,
    note: string
  ): Promise<void> => {
    try {
      await commitDispositionBatch(terminalDispositions(openChecks, trigger, note))
    } catch (error) {
      throw new FixLoopDispositionWriteError(error, trigger, note)
    }
  }

  for (let round = options.resumeCorrection?.round ?? 0; round < maxRounds; round++) {
    if (openChecks.length === 0) break

    // Abort check: if the user cancelled during the loop, exit without further [Auditor] injections.
    if (abortSignal?.aborted) {
      log.info('fix loop: aborted by user', { sessionId, round, openCount: openChecks.length })
      await markOpenChecksUnaddressed('aborted', 'The fix loop was aborted by the user.')
      return
    }

    // Step A: record every known message id before the correction prompt. The provider is awaited on
    // every use; production reloads durable storage rather than returning the initial review snapshot.
    let sessionBefore: PersistedChatSession | undefined
    try {
      sessionBefore = await getSession(sessionId)
    } catch (error) {
      log.warn('fix loop: failed to load durable session before correction', {
        sessionId,
        round,
        error: toErrorMessage(error)
      })
      await markOpenChecksUnaddressed(
        abortSignal?.aborted ? 'aborted' : 'correction_failed',
        abortSignal?.aborted
          ? 'The fix loop was aborted by the user.'
          : 'Could not load the durable session.'
      )
      return
    }
    if (abortSignal?.aborted) {
      await markOpenChecksUnaddressed('aborted', 'The fix loop was aborted by the user.')
      return
    }
    if (!sessionBefore) {
      log.warn('fix loop: durable session disappeared before correction', { sessionId, round })
      await markOpenChecksUnaddressed('correction_failed', 'The durable session disappeared.')
      return
    }
    const messagesBefore = sessionBefore.messages
    const messageIdsBefore = new Set(messagesBefore.map((message) => message.id))

    // Step B: inject [Auditor] with the currently-open warn/fail checks.
    let correctionFailed = false
    let correctionPromptMessageId: string | undefined
    try {
      correctionContext ??= new ReviewerCorrectionContext(options.reviewedSession, correctionScope)
      const resuming = options.resumeCorrection?.round === round
      if (resuming) {
        const resumed = options.resumeCorrection!
        const answer = sessionBefore.messages.find(
          (message) => message.id === resumed.turnMessageId
        )
        if (
          sessionBefore.activeRun ||
          sessionBefore.resumeRecovery ||
          sessionBefore.autoReviewEnabled === false ||
          !answer ||
          answer.status !== 'complete' ||
          answer.responseToMessageId !== resumed.promptMessageId
        ) {
          throw new ReviewerCorrectionContextChangedError('unexpected-correction-turn')
        }
        // Validate the resumed tail before any assessment, including the all-pass exit path.
        const witness = new ReviewerCorrectionContext(options.reviewedSession, correctionScope)
        witness.advance(
          sessionBefore,
          resolveTurnScope(
            sessionBefore,
            resumed.turnMessageId,
            new Map(),
            correctionScope.messageBranchId
          ),
          resumed.promptMessageId
        )
      }
      const provenanceContext = resuming ? undefined : correctionContext.resolve(sessionBefore)
      const correctionResult = resuming
        ? {
            status: 'completed' as const,
            promptMessageId: options.resumeCorrection!.promptMessageId
          }
        : await correctionOwner.request({
            projectId,
            sessionId: mainSessionId,
            causeReviewId: causeReviewId ?? openChecks[0].reviewId,
            checks: openChecks,
            continuation: { round, maxRounds, findingIds: openChecks.map((check) => check.id) },
            abortSignal,
            provenanceContext: provenanceContext!,
            onPromptAdmitted: async () => {
              abortSignal?.throwIfAborted()
              const latest = await getSession(sessionId)
              abortSignal?.throwIfAborted()
              if (!latest)
                throw new Error('The durable session disappeared before correction admission.')
              return correctionContext!.resolve(latest)
            }
          })
      if (correctionResult.status === 'context_changed') {
        // Admission rejected before dispatch, so no stop event will consume the suppression.
        onCorrectionFailed?.()
        throw new ReviewerCorrectionContextChangedError(correctionResult.reason)
      }
      if (correctionResult.status === 'failed') {
        correctionFailed = true
        onCorrectionFailed?.()
      } else if (correctionResult.status === 'completed') {
        correctionPromptMessageId = correctionResult.promptMessageId
      }
    } catch (error) {
      if (error instanceof ReviewerCorrectionContextChangedError) {
        log.info('fix loop: correction context changed before dispatch', {
          sessionId,
          round,
          causeReviewId,
          reviewedTurnMessageId: originalTurnMessageId,
          reviewedFrameId: correctionScope.agentFrameId,
          reviewedBranchId: correctionScope.messageBranchId,
          reason: error.reason
        })
        await markOpenChecksUnaddressed('aborted', REVIEW_CORRECTION_CONTEXT_CHANGED)
        return
      }
      correctionFailed = true
      log.warn('fix loop: failed to derive correction provenance', {
        sessionId,
        round,
        error: toErrorMessage(error)
      })
    }

    if (abortSignal?.aborted) {
      await markOpenChecksUnaddressed('aborted', 'The fix loop was aborted by the user.')
      return
    }

    // Error handling: a failed correction counts as a round (prevents infinite loop) but we
    // cannot re-review (there's no correction turn). Mark remaining as unaddressed and stop.
    if (correctionFailed || !correctionPromptMessageId) {
      log.warn('correction failed in fix loop — marking remaining checks unaddressed', {
        sessionId,
        round,
        openCount: openChecks.length
      })
      await markOpenChecksUnaddressed('correction_failed', 'The correction prompt failed.')
      return
    }

    // Step C: wait for the new agent message to reach durable storage. sendPrompt completion and the
    // renderer persistence queue are independent, so an immediate one-shot reload is still racy.
    let correctionState:
      | { session: PersistedChatSession; message: PersistedChatSession['messages'][number] }
      | undefined
    try {
      correctionState =
        options.resumeCorrection?.round === round
          ? {
              session: sessionBefore,
              message: sessionBefore.messages.find(
                (message) => message.id === options.resumeCorrection!.turnMessageId
              )!
            }
          : await waitForCorrectionAgentMessage({
              sessionId,
              correctionPromptMessageId,
              messageIdsBefore,
              getSession,
              timeoutMs: sessionRefreshTimeoutMs,
              abortSignal
            })
    } catch (error) {
      log.warn('fix loop: failed while refreshing durable correction turn', {
        sessionId,
        round,
        error: toErrorMessage(error)
      })
      await markOpenChecksUnaddressed(
        abortSignal?.aborted ? 'aborted' : 'correction_failed',
        abortSignal?.aborted
          ? 'The fix loop was aborted by the user.'
          : 'Could not reload the durable correction turn.'
      )
      return
    }
    if (!correctionState) {
      if (abortSignal?.aborted) {
        log.info('fix loop: aborted while waiting for durable correction turn', {
          sessionId,
          round
        })
        await markOpenChecksUnaddressed('aborted', 'The fix loop was aborted by the user.')
        return
      }
      log.warn('correction turn did not reach durable session storage; refusing stale re-review', {
        sessionId,
        round,
        timeoutMs: sessionRefreshTimeoutMs
      })
      await markOpenChecksUnaddressed(
        'correction_failed',
        'The correction turn did not reach durable storage.'
      )
      return
    }

    const correctionTurnMessageId = correctionState.message.id

    // Step D: run a re-review scoped to the correction turn's new blocks.
    // This creates a new Review row sharing the original turnMessageId.
    log.info('fix loop: running re-review', { sessionId, round, correctionTurnMessageId })

    const scopedResult = await runReviewAssessment({
      mode: 'tracked',
      ...(options.resumeCorrection?.round === round
        ? { resumedSourceFindingIds: openChecks.map((check) => check.id) }
        : {}),
      onStarted: options.onAssessmentStarted,
      abortSignal,
      session: correctionState.session,
      sessionId,
      scopeTurnMessageId: correctionTurnMessageId,
      scopeMessageBranchId: correctionScope?.messageBranchId,
      turnMessageId: originalTurnMessageId,
      projectId,
      reviewRepository,
      runSessionMutation,
      acpRuntime: reviewerAcpRuntime,
      artifactStorageRoot,
      artifactVersionResolvers,
      reviewerFileEvidenceResolver,
      reviewerMcpEntryPath,
      model,
      onReviewUpdate,
      reviewerTimeoutMs,
      reviewerMaxUpdates,
      trackedChecks: openChecks,
      recordUsage
    })
    if (abortSignal?.aborted && scopedResult.review.lifecycle === 'error') {
      await markOpenChecksUnaddressed('aborted', 'The fix loop was aborted by the user.')
      return
    }
    const reReviewResult = scopedResult.review

    // Step E: compute resolution transitions for the original review's open checks.
    // - If the re-review errored: count as a round but mark remaining unaddressed and stop.
    // - Each original finding is matched only by sourceFindingId, never by model-generated prose.
    // - A pass disposition resolves it; warn/fail increments reflagCount and keeps it open.
    // - Missing dispositions are rejected by MCP and stay open defensively if one slips through.

    if (reReviewResult.lifecycle === 'error') {
      log.warn('fix loop: re-review errored — marking remaining checks unaddressed', {
        sessionId,
        round,
        openCount: openChecks.length
      })
      await markOpenChecksUnaddressed('correction_failed', 'The scoped re-review failed.')
      return
    }
    causeReviewId = reReviewResult.id

    const dispositionsByFindingId = new Map(
      scopedResult.submittedChecks.flatMap((check) =>
        check.sourceFindingId ? [[check.sourceFindingId, check] as const] : []
      )
    )

    const stillOpenChecks: ReviewCheck[] = []

    for (const openCheck of openChecks) {
      const disposition = dispositionsByFindingId.get(openCheck.id)
      if (!disposition) {
        // The MCP server rejects incomplete submissions, so this is defensive fail-closed behavior.
        log.error('fix loop: scoped re-review omitted a tracked finding disposition', {
          sessionId,
          round,
          findingId: openCheck.id
        })
        stillOpenChecks.push(openCheck)
      } else if (disposition.status === 'warn' || disposition.status === 'fail') {
        log.info('fix loop: finding re-flagged', {
          sessionId,
          round,
          findingId: openCheck.id
        })
        stillOpenChecks.push(openCheck)
      } else {
        log.info('fix loop: finding resolved', { sessionId, round, findingId: openCheck.id })
      }
    }

    const newIssueSortIndexes = new Set(
      scopedResult.submittedChecks
        .filter(
          (check) => !check.sourceFindingId && (check.status === 'warn' || check.status === 'fail')
        )
        .map((check) => check.sortIndex)
    )
    const newlyOpenChecks = reReviewResult.checks.filter(
      (check) =>
        newIssueSortIndexes.has(check.sortIndex) &&
        (check.status === 'warn' || check.status === 'fail')
    )
    if (newlyOpenChecks.length > 0) {
      log.info('fix loop: carrying newly discovered findings into the next round', {
        sessionId,
        round,
        count: newlyOpenChecks.length
      })
    }

    openChecks = [...stillOpenChecks, ...newlyOpenChecks]

    if (openChecks.length === 0) {
      log.info('fix loop: all checks resolved', { sessionId, rounds: round + 1 })
      return
    }

    try {
      correctionContext!.advance(
        correctionState.session,
        reReviewResult.scope,
        correctionPromptMessageId
      )
    } catch (error) {
      if (!(error instanceof ReviewerCorrectionContextChangedError)) throw error
      log.info('fix loop: correction context changed during re-review', {
        sessionId,
        round,
        reason: error.reason
      })
      await markOpenChecksUnaddressed('aborted', REVIEW_CORRECTION_CONTEXT_CHANGED)
      return
    }

    log.info('fix loop: still-open checks remain', {
      sessionId,
      round,
      stillOpen: openChecks.length
    })
  }

  // Cap reached: mark remaining open warn/fail checks as unaddressed.
  if (openChecks.length > 0) {
    log.info('fix loop: cap reached — marking remaining checks unaddressed', {
      sessionId,
      maxRounds,
      remaining: openChecks.length
    })
    await markOpenChecksUnaddressed(
      abortSignal?.aborted ? 'aborted' : 'loop_terminated',
      abortSignal?.aborted
        ? 'The fix loop was aborted by the user.'
        : `Fix loop reached its ${maxRounds}-round cap.`
    )
  }
}
