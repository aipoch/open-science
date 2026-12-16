import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestError } from '@agentclientprotocol/sdk'

import type { PrismaClient } from '@prisma/client'

import type { AcpRuntime } from '../acp/runtime'
import type { AcpBackendGenerationView } from '../acp/backend-generation-owner'
import { AcpOpenCodeTurnAdapter } from '../acp/opencode-turn-adapter'
import type { OpenCodeUsageSnapshot } from '../acp/opencode-turn-usage'
import { ReviewerSessionDisposalError } from '../acp/reviewer-session-owner'
import { getAgentFramework } from '../agent-framework'
import type {
  NewCheck,
  Review,
  ReviewCheck,
  ReviewWithChecks,
  TurnScope
} from '../../shared/reviewer'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { ReviewRepository } from './repository'

const harness = vi.hoisted(() => ({
  events: [] as string[],
  prompts: [] as string[],
  inMutation: false,
  submission: undefined as NewCheck[] | undefined,
  pendingSubmission: undefined as Promise<void> | undefined,
  toolsListed: Promise.withResolvers<void>(),
  canAcceptSubmission: undefined as (() => boolean) | undefined,
  cancelReviewerPrompt: undefined as (() => Promise<void>) | undefined,
  submissionFeedback: undefined as string | undefined,
  submit: undefined as ((checks: NewCheck[]) => Promise<void>) | undefined,
  promptError: undefined as Error | undefined,
  nextUpdate: undefined as
    | (() => Promise<{
        kind: string
        stopReason?: string
        response?: { stopReason: 'end_turn' | 'cancelled' }
        notification?: {
          sessionId: string
          update: { sessionUpdate: string; [key: string]: unknown }
        }
        update?: { sessionUpdate?: string; [key: string]: unknown }
      }>)
    | undefined,
  disposeError: undefined as Error | undefined,
  stopError: undefined as Error | undefined,
  bridgeScoped: undefined as boolean | undefined,
  coverage: undefined as object | undefined,
  scopeBranch: undefined as string | undefined
}))
const logSpies = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}))

vi.mock('@aipoch/diagnostics/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aipoch/diagnostics/node')>()
  return { ...actual, createLogger: () => logSpies }
})

const outsideMutation = (event: string): void => {
  if (harness.inMutation) throw new Error(`${event} ran inside the Session mutation`)
  harness.events.push(event)
}

const insideMutation = (event: string): void => {
  if (!harness.inMutation) throw new Error(`${event} ran outside the Session mutation`)
  harness.events.push(event)
}

const scope: TurnScope = { turnMessageId: 'turn-scope', blocks: [], artifactVersionIds: [] }

vi.mock('./artifact-digest', () => ({
  resolveTurnScopeWithArtifactDigests: async (
    _session: unknown,
    _turn: unknown,
    _root: unknown,
    _resolver: unknown,
    branch: string | undefined
  ) => {
    harness.scopeBranch = branch
    outsideMutation('scope')
    return scope
  }
}))

vi.mock('./scope-snapshot', () => ({
  buildReviewScopeSnapshot: () => {
    outsideMutation('snapshot')
    return []
  }
}))

vi.mock('./host-sdk', () => ({
  ReviewerHostServer: class {
    constructor() {
      outsideMutation('host')
    }
  }
}))

vi.mock('./mcp-server', () => ({
  serializeReviewerEvidenceCoverage: (coverage: unknown) => coverage,
  ReviewerMcpServer: class {
    acceptedChecks: NewCheck[] | undefined

    constructor(
      _scope: TurnScope,
      submit: (checks: NewCheck[]) => Promise<void>,
      _host: unknown,
      _mode: 'initial' | 'tracked',
      trackedIds: string[],
      options: { canAcceptSubmission: () => boolean }
    ) {
      harness.canAcceptSubmission = options.canAcceptSubmission
      outsideMutation(`mcp:create:${trackedIds.join(',')}`)
      harness.submit = (checks) => {
        this.acceptedChecks ??= checks
        return submit(checks)
      }
    }

    async start(): Promise<void> {
      outsideMutation('mcp:start')
    }

    async stop(): Promise<void> {
      outsideMutation('mcp:stop')
      if (harness.stopError) throw harness.stopError
    }

    closeSubmissions = vi.fn()

    get toolsListed(): Promise<void> {
      outsideMutation('mcp:discovery')
      return harness.toolsListed.promise
    }

    get pendingSubmission(): Promise<void> | undefined {
      return harness.pendingSubmission
    }

    get submissionFeedback(): string | undefined {
      return harness.submissionFeedback
    }

    get evidenceCoverage(): object {
      return (
        harness.coverage ?? {
          turnRead: true,
          allExecutionLogsRead: false,
          executionLogActivityIds: [],
          artifactReads: [
            {
              versionId: 'source-v1',
              role: 'source_document',
              traceRead: false,
              contentRead: true,
              mediaRead: false,
              partial: false,
              requestedTargets: [{ pages: [4] }],
              actualTargets: [{ pages: [4] }],
              limitations: []
            }
          ]
        }
      )
    }

    toAcpMcpServerConfig(): Record<string, never> {
      outsideMutation('mcp:config')
      return {}
    }
  }
}))

const { runReviewAssessment } = await import('./review-assessment-owner')

type InitialAssessmentOptions = Extract<
  Parameters<typeof runReviewAssessment>[0],
  { mode: 'initial' }
>

const session: PersistedChatSession = {
  id: 'session-1',
  projectId: 'project-1',
  title: 'Reviewer owner test',
  cwd: join(tmpdir(), 'reviewer-owner-workspace'),
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1
}

const review = (id: string, lifecycle: Review['lifecycle'] = 'running'): Review => ({
  id,
  projectId: 'project-1',
  sessionId: 'session-1',
  turnMessageId: 'turn-group',
  scope,
  lifecycle,
  outcome: lifecycle === 'complete' ? 'pass' : null,
  model: 'reviewer-model',
  reviewerLog: [],
  createdAt: 1,
  updatedAt: 1
})

const trackedCheck: ReviewCheck = {
  id: 'finding-1',
  reviewId: 'source-review',
  status: 'warn',
  resolution: 'open',
  claim: 'Source claim',
  evidence: 'Source evidence',
  sortIndex: 0,
  reflagCount: 0,
  artifactBindingState: 'legacy_unverified'
}

const committedAssessmentReview = (): ReviewWithChecks => ({
  ...review('assessment-review', 'complete'),
  checks: [],
  submittedChecks: [
    {
      kind: 'tracked',
      submissionIndex: 0,
      sourceFindingId: trackedCheck.id,
      dispositionOutcome: 'resolved',
      assessment: {
        status: 'pass',
        claim: 'Fixed',
        evidence: 'Verified',
        sortIndex: 0
      },
      sourceCheck: trackedCheck
    }
  ]
})

const makeRepository = (): ReviewRepository =>
  ({
    createReview: vi.fn(async () => {
      insideMutation('write:create')
      return review('assessment-review')
    }),
    updateReview: vi.fn(async (_id: string, patch: Partial<Review>) => {
      insideMutation(`write:error:${patch.errorMessage}`)
      return { ...review('assessment-review'), ...patch }
    }),
    commitScopedSubmission: vi.fn(async () => {
      insideMutation('write:commit')
      return committedAssessmentReview()
    }),
    getReviewsForProjectSession: vi.fn(async () => {
      outsideMutation('query:reviews')
      return [
        { ...review('source-review', 'complete'), checks: [trackedCheck], submittedChecks: [] },
        committedAssessmentReview()
      ]
    })
  }) as unknown as ReviewRepository

const runtime = (
  contextModel?: string,
  sessionModel?: string,
  modelRoute?: AcpBackendGenerationView['modelRoute']
): AcpRuntime =>
  ({
    ...(contextModel || sessionModel || modelRoute
      ? {
          captureBackend: () => ({
            framework: getAgentFramework('codex'),
            providerId: 'reviewer-provider',
            ...(modelRoute ? { modelRoute } : {}),
            context: {
              ...(contextModel ? { model: contextModel } : {}),
              supportsImageInput: false
            },
            session: {
              ...(sessionModel ? { model: sessionModel } : {}),
              modelRequired: false
            }
          })
        }
      : {}),
    buildReviewerSession: async () => {
      outsideMutation('acp:build')
      return {
        cwd: '/tmp/reviewer-session',
        cancelReviewerPrompt: harness.cancelReviewerPrompt,
        session: {
          sessionId: 'reviewer-session',
          prompt: (blocks: Array<{ text: string }>) => {
            outsideMutation('acp:prompt')
            harness.prompts.push(blocks.map((block) => block.text).join(''))
            if (harness.promptError) throw harness.promptError
            return harness.submission && harness.submit?.(harness.submission)
          },
          nextUpdate: harness.nextUpdate ?? (async () => ({ kind: 'stop', stopReason: 'end_turn' }))
        }
      }
    },
    disposeReviewerSession: () => {
      outsideMutation('acp:dispose')
      if (harness.disposeError) throw harness.disposeError
      return { rejectedToolCalls: 0, reviewerBridgeScoped: harness.bridgeScoped }
    }
  }) as unknown as AcpRuntime

const codeBuddyRuntime = (): AcpRuntime => {
  const acpRuntime = runtime('reviewer-model')
  const backend = acpRuntime.captureBackend()
  acpRuntime.captureBackend = () => ({ ...backend, framework: getAgentFramework('codebuddy') })
  return acpRuntime
}

const mutationRunner = async <Result>(mutation: () => Promise<Result>): Promise<Result> => {
  harness.events.push('mutation:start')
  harness.inMutation = true
  try {
    return await mutation()
  } finally {
    harness.inMutation = false
    harness.events.push('mutation:end')
  }
}

const commonOptions = (
  reviewRepository: ReviewRepository
): Omit<InitialAssessmentOptions, 'mode' | 'onStarted'> => ({
  session,
  sessionId: 'session-1',
  scopeTurnMessageId: 'turn-scope',
  turnMessageId: 'turn-group',
  projectId: 'project-1',
  reviewRepository,
  runSessionMutation: mutationRunner,
  acpRuntime: runtime(),
  artifactStorageRoot: join(tmpdir(), 'reviewer-owner-artifacts'),
  model: 'reviewer-model',
  reviewerTimeoutMs: 1000,
  reviewerMaxUpdates: 100
})

describe('review assessment owner', () => {
  beforeEach(() => {
    harness.events = []
    harness.prompts = []
    harness.inMutation = false
    harness.submission = [{ status: 'pass', claim: 'Pass', evidence: 'Verified' }]
    harness.pendingSubmission = undefined
    harness.toolsListed = Promise.withResolvers<void>()
    harness.canAcceptSubmission = undefined
    harness.cancelReviewerPrompt = undefined
    harness.submissionFeedback = undefined
    harness.submit = undefined
    harness.promptError = undefined
    harness.nextUpdate = undefined
    harness.disposeError = undefined
    harness.stopError = undefined
    harness.bridgeScoped = undefined
    harness.coverage = undefined
    harness.scopeBranch = undefined
    vi.clearAllMocks()
  })

  it.each(['initial', 'tracked'] as const)(
    'resolves %s assessment evidence on the requested historical branch',
    async (mode) => {
      await runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode,
        trackedChecks: [],
        scopeMessageBranchId: 'historical-branch'
      })
      expect(harness.scopeBranch).toBe('historical-branch')
    }
  )

  it('publishes initial running before onStarted and keeps remote work outside mutations', async () => {
    const reviewRepository = makeRepository()
    const result = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'initial',
      onReviewUpdate: (value: ReviewWithChecks) => outsideMutation(`publish:${value.lifecycle}`),
      onStarted: () => outsideMutation('started')
    })

    expect(result.review.lifecycle).toBe('complete')
    expect(harness.events).toEqual([
      'scope',
      'snapshot',
      'mutation:start',
      'write:create',
      'mutation:end',
      'publish:running',
      'started',
      'host',
      'mcp:create:',
      'mcp:start',
      'mcp:config',
      'acp:build',
      'acp:prompt',
      'acp:dispose',
      'mcp:stop',
      'mutation:start',
      'write:commit',
      'mutation:end'
    ])
  })

  it('records normalized Reviewer usage for the owning Session', async () => {
    const reviewRepository = makeRepository()
    const acpRuntime = runtime('reviewer-runtime-model')
    const observe = vi.fn()
    const finalize = vi.fn(async () => ({
      turnUsage: { inputTokens: 13, cacheTokens: 2, outputTokens: 5 },
      modelTurnCount: 2
    }))
    vi.mocked(acpRuntime).beginProviderTurnObservation = vi.fn(async () => ({
      observe,
      finalize,
      cancel: vi.fn()
    }))
    const usageNotification = {
      sessionId: 'reviewer-session',
      update: { sessionUpdate: 'usage_update', used: 10, size: 128_000 }
    }
    const updates = [
      {
        kind: 'session_update',
        notification: usageNotification,
        update: usageNotification.update
      },
      {
        kind: 'stop',
        stopReason: 'end_turn',
        response: { stopReason: 'end_turn' as const }
      }
    ]
    harness.nextUpdate = async () => updates.shift()!
    const recordUsage = vi.fn(async () => undefined)

    await runReviewAssessment({
      ...commonOptions(reviewRepository),
      acpRuntime,
      mode: 'initial',
      recordUsage
    })

    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project-1',
        sessionId: 'session-1',
        eventId: 'assessment-review:initial',
        source: 'reviewer',
        frameworkId: 'codex',
        providerId: 'reviewer-provider',
        model: 'reviewer-runtime-model',
        usage: { inputTokens: 13, cacheTokens: 2, outputTokens: 5, turnCount: 2 }
      })
    )
    expect(acpRuntime.beginProviderTurnObservation).toHaveBeenCalledWith({
      providerSessionId: 'reviewer-session',
      cwd: '/tmp/reviewer-session'
    })
    expect(observe).toHaveBeenCalledWith(usageNotification)
  })

  it('completes an explicit empty initial assessment and classifies its completion log', async () => {
    harness.submission = []
    const reviewRepository = makeRepository()

    const result = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'initial'
    })

    expect(result.submittedChecks).toEqual([])
    expect(reviewRepository.commitScopedSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'initial', checks: [], expectedSourceFindingIds: [] })
    )
    expect(logSpies.info).toHaveBeenCalledWith('review complete', {
      reviewId: 'assessment-review',
      outcome: 'pass',
      checkCount: 0,
      model: 'reviewer-model',
      assessmentKind: 'no_checkable_claims'
    })
  })

  it('classifies non-empty initial and tracked assessment completion as assessed', async () => {
    await runReviewAssessment({
      ...commonOptions(makeRepository()),
      mode: 'initial'
    })
    expect(logSpies.info).toHaveBeenCalledWith(
      'review complete',
      expect.objectContaining({ assessmentKind: 'assessed', checkCount: 1 })
    )

    vi.clearAllMocks()
    harness.submission = [
      {
        status: 'pass',
        claim: 'Fixed',
        evidence: 'Verified',
        sourceFindingId: trackedCheck.id
      }
    ]
    await runReviewAssessment({
      ...commonOptions(makeRepository()),
      mode: 'tracked',
      trackedChecks: [trackedCheck]
    })
    expect(logSpies.info).toHaveBeenCalledWith(
      'scoped re-review complete',
      expect.objectContaining({ assessmentKind: 'assessed', checkCount: 1 })
    )
  })

  it('reconciles the Review model with the backend pinned by the runtime', async () => {
    const reviewRepository = makeRepository()
    vi.mocked(reviewRepository.commitScopedSubmission).mockImplementation(async () => ({
      ...committedAssessmentReview(),
      model: 'actual-runtime-model'
    }))
    const updates: ReviewWithChecks[] = []

    await runReviewAssessment({
      ...commonOptions(reviewRepository),
      acpRuntime: runtime('actual-runtime-model'),
      mode: 'initial',
      onReviewUpdate: (value) => updates.push(value)
    })

    expect(reviewRepository.updateReview).toHaveBeenCalledWith('assessment-review', {
      model: 'actual-runtime-model'
    })
    expect(updates).toContainEqual(
      expect.objectContaining({ lifecycle: 'running', model: 'actual-runtime-model' })
    )
    expect(logSpies.info).toHaveBeenCalledWith(
      'review complete',
      expect.objectContaining({ model: 'actual-runtime-model' })
    )
  })

  it.each(['initial', 'tracked'] as const)(
    'aborts an active %s Reviewer session and cleans up its resources',
    async (mode) => {
      harness.submission = undefined
      harness.nextUpdate = () => new Promise(() => {})
      const reviewRepository = makeRepository()
      const controller = new AbortController()

      const assessment = runReviewAssessment({
        ...commonOptions(reviewRepository),
        mode,
        trackedChecks: [],
        abortSignal: controller.signal
      })
      await vi.waitFor(() => expect(harness.events).toContain('acp:prompt'))
      controller.abort()

      const result = await assessment
      expect(result.review).toMatchObject({
        lifecycle: 'error',
        errorMessage: 'reviewer session was aborted before stopping'
      })
      expect(harness.events).toContain('acp:dispose')
      expect(harness.events).toContain('mcp:stop')
      const errorPatch = vi
        .mocked(reviewRepository.updateReview)
        .mock.calls.map(([, patch]) => patch)
        .find((patch) => patch.lifecycle === 'error')
      expect(
        Buffer.byteLength(JSON.stringify(errorPatch?.reviewerLog), 'utf8')
      ).toBeLessThanOrEqual(1_024 * 1_024)
      expect(errorPatch?.reviewerLog).toContainEqual(
        expect.objectContaining({ kind: 'tool', toolName: 'review_coverage' })
      )
    }
  )

  it('records the selected session model instead of the context tokenization model', async () => {
    const reviewRepository = makeRepository()

    await runReviewAssessment({
      ...commonOptions(reviewRepository),
      acpRuntime: runtime('tokenization-model', 'selected-runtime-model'),
      mode: 'initial'
    })

    expect(reviewRepository.updateReview).toHaveBeenCalledWith('assessment-review', {
      model: 'selected-runtime-model'
    })
  })

  it('records the upstream model instead of the Codex bridge catalog alias', async () => {
    const reviewRepository = makeRepository()
    const upstreamModel = 'upstream-reviewer-model'
    const bridgeCatalogAlias = 'bridge-catalog-alias'
    harness.bridgeScoped = true

    await runReviewAssessment({
      ...commonOptions(reviewRepository),
      acpRuntime: runtime(upstreamModel, bridgeCatalogAlias, 'codex-bridge'),
      mode: 'initial'
    })

    expect(reviewRepository.updateReview).toHaveBeenCalledWith('assessment-review', {
      model: upstreamModel
    })
  })

  it('continues one rejected assessment in the same session with verified feedback', async () => {
    harness.submission = undefined
    harness.submissionFeedback =
      'checks[1] cites activity activity-local. Use query_execution_log to read that activity, then submit the corrected checks.'
    harness.nextUpdate = async () => {
      if (harness.prompts.length === 2) await harness.submit?.([])
      return { kind: 'stop', stopReason: 'end_turn' }
    }
    const repository = makeRepository()
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('complete')
    expect(harness.prompts).toHaveLength(2)
    expect(harness.prompts[1]).toBe(
      'The previous turn ended without an accepted review submission.\n' +
        'Continue reviewing the same turn. Use the evidence already available and read any additional ' +
        'evidence needed to submit your checks through submit_findings.\n\n' +
        `Submission validation feedback:\n${harness.submissionFeedback}`
    )
    expect(harness.events.filter((event) => event === 'acp:build')).toHaveLength(1)
    expect(repository.commitScopedSubmission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ checks: [] })
    )
  })

  it.each(['truncated', 'time exhausted', 'already accepted', 'late submission'] as const)(
    'does not start recovery after the initial turn (%s)',
    async (reason) => {
      vi.useFakeTimers()
      try {
        if (reason !== 'already accepted') {
          harness.submission = undefined
          harness.submissionFeedback = 'Read the frozen turn with read_turn.'
        }
        const acpRuntime = runtime()
        const buildReviewerSession = acpRuntime.buildReviewerSession
        const initialOutputTruncated = vi.fn(() => {
          if (reason === 'time exhausted') return new Promise<boolean>(() => {})
          if (reason === 'late submission') {
            harness.pendingSubmission = new Promise<void>((resolve) =>
              setTimeout(resolve, 50)
            ).then(() => harness.submit?.([]))
          }
          return Promise.resolve(true)
        })
        acpRuntime.buildReviewerSession = async (request) => ({
          ...(await buildReviewerSession(request)),
          initialOutputTruncated
        })
        const repository = makeRepository()
        const assessment = runReviewAssessment({
          ...commonOptions(repository),
          mode: 'initial',
          acpRuntime,
          reviewerTimeoutMs: 100
        })

        await vi.advanceTimersByTimeAsync(100)
        const accepted = reason === 'already accepted' || reason === 'late submission'
        await expect(assessment).resolves.toMatchObject({
          review: { lifecycle: accepted ? 'complete' : 'error' }
        })
        expect(harness.prompts).toHaveLength(1)
        expect(initialOutputTruncated).toHaveBeenCalledTimes(reason === 'already accepted' ? 0 : 1)
        expect(repository.commitScopedSubmission).toHaveBeenCalledTimes(accepted ? 1 : 0)
        if (reason === 'truncated') {
          expect(logSpies.error).toHaveBeenCalledWith(
            'review protocol incomplete',
            expect.objectContaining({ stopReason: 'max_tokens' })
          )
        } else if (reason === 'time exhausted') {
          expect(repository.updateReview).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ errorMessage: 'reviewer session timed out before stopping' })
          )
        }
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('waits for a pending submission at the end of the turn before prompting again', async () => {
    harness.submission = undefined
    const submission = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    harness.pendingSubmission = submission.promise.then(() => harness.submit?.([]))
    harness.nextUpdate = async () => {
      stopped.resolve()
      return { kind: 'stop', stopReason: 'end_turn' }
    }
    const repository = makeRepository()
    const assessment = runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial'
    })

    await stopped.promise
    expect(harness.prompts).toHaveLength(1)
    expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
    submission.resolve()

    await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
    expect(harness.prompts).toHaveLength(1)
    expect(repository.commitScopedSubmission).toHaveBeenCalledOnce()
  })

  it('rechecks for an accepted submission after preparing the recovery request', async () => {
    harness.submission = undefined
    const recoveryProbeOpened = Promise.withResolvers<void>()
    const releaseRecoveryProbe = Promise.withResolvers<void>()
    const probe = { finalize: () => ({}), cancel: vi.fn() }
    const acpRuntime = runtime()
    acpRuntime.beginProviderTurnObservation = vi
      .fn()
      .mockResolvedValueOnce(probe)
      .mockImplementationOnce(async () => {
        recoveryProbeOpened.resolve()
        await releaseRecoveryProbe.promise
        return probe
      })
    const repository = makeRepository()
    const assessment = runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial',
      acpRuntime
    })

    await recoveryProbeOpened.promise
    await harness.submit?.([])
    releaseRecoveryProbe.resolve()

    await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
    expect(harness.prompts).toHaveLength(1)
    expect(repository.commitScopedSubmission).toHaveBeenCalledOnce()
  })

  it.each(['observe', 'write'] as const)(
    'can dispatch recovery while initial usage work is still pending (%s)',
    async (blockedStep) => {
      vi.useFakeTimers()
      const releaseUsage = Promise.withResolvers<void>()
      try {
        harness.submission = undefined
        harness.nextUpdate = async () => {
          if (harness.prompts.length === 2) await harness.submit?.([])
          return { kind: 'stop', stopReason: 'end_turn', response: { stopReason: 'end_turn' } }
        }
        const facts = { turnUsage: { inputTokens: 1, cacheTokens: 0, outputTokens: 2 } }
        const initialProbe = {
          finalize: vi.fn(async () => {
            if (blockedStep === 'observe') await releaseUsage.promise
            return facts
          }),
          cancel: vi.fn()
        }
        const recoveryProbe = { finalize: vi.fn(() => facts), cancel: vi.fn() }
        const acpRuntime = runtime('reviewer-model')
        acpRuntime.beginProviderTurnObservation = vi
          .fn()
          .mockResolvedValueOnce(initialProbe)
          .mockResolvedValueOnce(recoveryProbe)
        const recordUsage = vi.fn(async (record: { eventId: string }) => {
          if (blockedStep === 'write' && record.eventId.endsWith(':initial')) {
            await releaseUsage.promise
          }
        })

        const assessment = runReviewAssessment({
          ...commonOptions(makeRepository()),
          mode: 'initial',
          acpRuntime,
          recordUsage,
          reviewerTimeoutMs: 100
        })
        await vi.advanceTimersByTimeAsync(0)

        expect(harness.prompts).toHaveLength(2)
        await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
        expect(initialProbe.finalize).toHaveBeenCalledOnce()
        expect(recoveryProbe.finalize).toHaveBeenCalledOnce()
        expect(recordUsage).toHaveBeenCalledWith(
          expect.objectContaining({ eventId: 'assessment-review:recovery' })
        )
      } finally {
        releaseUsage.resolve()
        vi.useRealTimers()
      }
    }
  )

  it.each([false, true])(
    'records OpenCode usage from one baseline even when the final read is slow (recovery: %s)',
    async (recover) => {
      harness.submission = undefined
      harness.nextUpdate = async () => {
        if (!recover || harness.prompts.length === 2) await harness.submit?.([])
        return { kind: 'stop', stopReason: 'end_turn', response: { stopReason: 'end_turn' } }
      }
      const measurement = Promise.withResolvers<OpenCodeUsageSnapshot>()
      const usageByMessageId = new Map([
        ['first', { inputTokens: 10, cacheTokens: 0, outputTokens: 2 }]
      ])
      if (recover)
        usageByMessageId.set('second', { inputTokens: 20, cacheTokens: 4, outputTokens: 3 })
      const readSnapshot = vi
        .fn()
        .mockResolvedValueOnce({ assistantMessageIds: new Set(), usageByMessageId: new Map() })
        .mockReturnValue(measurement.promise)
      const adapter = new AcpOpenCodeTurnAdapter(readSnapshot)
      const acpRuntime = runtime('reviewer-model')
      const backend = acpRuntime.captureBackend()
      acpRuntime.captureBackend = () => ({ ...backend, framework: getAgentFramework('opencode') })
      acpRuntime.beginProviderTurnObservation = (input) => adapter.begin(input)
      const recordUsage = vi.fn(async () => {})

      try {
        await expect(
          runReviewAssessment({
            ...commonOptions(makeRepository()),
            mode: 'initial',
            acpRuntime,
            recordUsage
          })
        ).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
        expect(harness.prompts).toHaveLength(recover ? 2 : 1)
        expect(readSnapshot).toHaveBeenCalledTimes(2)
        expect(recordUsage).not.toHaveBeenCalled()

        measurement.resolve({
          assistantMessageIds: new Set(usageByMessageId.keys()),
          usageByMessageId
        })
        await vi.waitFor(() => expect(recordUsage).toHaveBeenCalledOnce())
        expect(recordUsage).toHaveBeenCalledWith(
          expect.objectContaining({
            eventId: recover ? 'assessment-review:assessment' : 'assessment-review:initial',
            frameworkId: 'opencode',
            usage: recover
              ? { inputTokens: 30, cacheTokens: 4, outputTokens: 5, turnCount: 2 }
              : { inputTokens: 10, cacheTokens: 0, outputTokens: 2, turnCount: 1 }
          })
        )
      } finally {
        measurement.resolve({ assistantMessageIds: new Set(), usageByMessageId: new Map() })
      }
    }
  )

  it('dispatches recovery when a slow usage baseline would exhaust its remaining time', async () => {
    vi.useFakeTimers()
    const lateProbe = { finalize: vi.fn(() => ({})), cancel: vi.fn() }
    const releaseProbe = Promise.withResolvers<typeof lateProbe>()
    try {
      harness.submission = undefined
      harness.nextUpdate = async () => {
        if (harness.prompts.length === 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 96))
        } else {
          await harness.submit?.([])
        }
        return { kind: 'stop', stopReason: 'end_turn' }
      }
      const acpRuntime = runtime('reviewer-model')
      acpRuntime.beginProviderTurnObservation = vi
        .fn()
        .mockResolvedValueOnce({ finalize: vi.fn(() => ({})), cancel: vi.fn() })
        .mockReturnValueOnce(releaseProbe.promise)
      const assessment = runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode: 'initial',
        acpRuntime,
        reviewerTimeoutMs: 100
      })

      await vi.advanceTimersByTimeAsync(96)
      expect(harness.prompts).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.prompts).toHaveLength(2)
      await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })

      releaseProbe.resolve(lateProbe)
      await vi.advanceTimersByTimeAsync(0)
      expect(lateProbe.cancel).toHaveBeenCalledOnce()
      expect(lateProbe.finalize).not.toHaveBeenCalled()
    } finally {
      releaseProbe.resolve(lateProbe)
      vi.useRealTimers()
    }
  })

  it('uses the remaining assessment budget on the recovery turn', async () => {
    vi.useFakeTimers()
    try {
      harness.submission = undefined
      harness.nextUpdate = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
        return { kind: 'stop', stopReason: 'end_turn' }
      }
      const repository = makeRepository()
      const assessment = runReviewAssessment({
        ...commonOptions(repository),
        mode: 'initial',
        reviewerTimeoutMs: 100
      })

      await vi.advanceTimersByTimeAsync(60)
      expect(harness.prompts).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(39)
      expect(repository.updateReview).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(assessment).resolves.toMatchObject({
        review: {
          lifecycle: 'error',
          errorMessage: 'reviewer session timed out before stopping'
        }
      })
      expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not prompt again when a pending submission exhausts the budget', async () => {
    vi.useFakeTimers()
    try {
      harness.submission = undefined
      harness.pendingSubmission = new Promise(() => undefined)
      const repository = makeRepository()
      const assessment = runReviewAssessment({
        ...commonOptions(repository),
        mode: 'initial',
        reviewerTimeoutMs: 100
      })

      await vi.advanceTimersByTimeAsync(100)
      await expect(assessment).resolves.toMatchObject({
        review: {
          lifecycle: 'error',
          errorMessage: 'reviewer session timed out before stopping'
        }
      })
      expect(harness.prompts).toHaveLength(1)
      expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shares the reviewer log budget with the protocol recovery turn', async () => {
    harness.submission = undefined
    harness.coverage = {
      turnRead: true,
      allExecutionLogsRead: false,
      executionLogActivityIds: [],
      artifactReads: [
        {
          versionId: 'source-large',
          role: 'source_document',
          traceRead: false,
          contentRead: true,
          mediaRead: false,
          partial: true,
          requestedTargets: Array.from({ length: 80 }, (_, index) => ({
            sheet: `Requested-${index}-${'r'.repeat(120)}`,
            rowStart: index + 1,
            rowEnd: index + 2
          })),
          actualTargets: Array.from({ length: 80 }, (_, index) => ({
            sheet: `Actual-${index}-${'a'.repeat(120)}`,
            rowStart: index + 1,
            rowEnd: index + 1
          })),
          limitations: Array.from({ length: 80 }, (_, index) => ({
            kind: 'truncated',
            subjectId: `source-${index}`,
            detail: `distinct-${index}-${'x'.repeat(1_024)}`
          }))
        }
      ]
    }
    const contentUpdates = (
      prefix: string
    ): Array<{
      kind: string
      update: { sessionUpdate: string; content: { type: string; text: string } }
    }> =>
      Array.from({ length: 10 }, (_, index) => ({
        kind: 'session_update',
        update: {
          sessionUpdate: index % 2 === 0 ? 'agent_message_chunk' : 'agent_thought_chunk',
          content: {
            type: 'text',
            text: `${prefix}${String(index).padStart(2, '0')}${'x'.repeat(65_536)}`
          }
        }
      }))
    const updates = [
      ...contentUpdates('initial-'),
      { kind: 'stop', stopReason: 'end_turn' },
      ...contentUpdates('recovery-'),
      { kind: 'stop', stopReason: 'end_turn' }
    ]
    let index = 0
    harness.nextUpdate = async () => {
      const update = updates[index++]!
      if (index === updates.length) await harness.submit?.([])
      return update
    }
    const reviewRepository = makeRepository()

    const result = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('complete')
    const commit = vi.mocked(reviewRepository.commitScopedSubmission).mock.calls[0]?.[0]
    expect(commit?.reviewerLog).toBeDefined()
    const persistedLog = commit?.reviewerLog ?? []
    expect(Buffer.byteLength(JSON.stringify(persistedLog), 'utf8')).toBeLessThanOrEqual(
      1_024 * 1_024
    )
    expect(Buffer.byteLength(JSON.stringify(persistedLog), 'utf8')).toBeGreaterThan(900_000)
    expect(persistedLog).toContainEqual(expect.objectContaining({ reviewLogTruncated: true }))
    const coverage = persistedLog.find(
      (entry) => entry.kind === 'tool' && entry.toolName === 'review_coverage'
    )
    expect(() =>
      JSON.parse(coverage?.kind === 'tool' ? (coverage.rawOutput ?? '') : '')
    ).not.toThrow()
    expect(
      JSON.parse(coverage?.kind === 'tool' ? (coverage.rawOutput ?? '{}') : '{}')
    ).toMatchObject({
      truncation: { kind: 'coverage-truncated' }
    })
  })

  it('persists structured Reviewer Coverage in the durable reviewer log', async () => {
    const reviewRepository = makeRepository()

    await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'initial'
    })

    const commit = vi.mocked(reviewRepository.commitScopedSubmission).mock.calls[0]?.[0]
    const coverage = commit?.reviewerLog?.find(
      (entry) => entry.kind === 'tool' && entry.toolName === 'review_coverage'
    )
    expect(coverage).toMatchObject({ kind: 'tool', status: 'ok' })
    expect(
      JSON.parse(coverage?.kind === 'tool' ? (coverage.rawOutput ?? '{}') : '{}')
    ).toMatchObject({
      artifactReads: [
        {
          versionId: 'source-v1',
          role: 'source_document',
          contentRead: true,
          mediaRead: false,
          requestedTargets: [{ pages: [4] }],
          actualTargets: [{ pages: [4] }]
        }
      ]
    })
  })

  it('keeps the final CodeBuddy message after submission without cancelling the turn', async () => {
    const repository = makeRepository()
    const cancel = vi.fn(async () => undefined)
    harness.cancelReviewerPrompt = cancel
    harness.toolsListed.resolve()
    const updates = [
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Review complete.' }
        }
      },
      { kind: 'stop', stopReason: 'end_turn' }
    ]
    harness.nextUpdate = async () => updates.shift()!
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      acpRuntime: codeBuddyRuntime(),
      mode: 'initial'
    })
    expect(result.review.lifecycle).toBe('complete')
    expect(repository.commitScopedSubmission).toHaveBeenCalledOnce()
    expect(repository.commitScopedSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewerLog: expect.arrayContaining([
          expect.objectContaining({ kind: 'message', text: 'Review complete.' })
        ])
      })
    )
    expect(cancel).not.toHaveBeenCalled()
  })

  it('keeps terminal usage but discards an accepted submission if the provider cancels', async () => {
    const repository = makeRepository()
    const acpRuntime = runtime('reviewer-model')
    const probe = {
      finalize: vi.fn(async () => ({
        turnUsage: { inputTokens: 13, cacheTokens: 0, outputTokens: 5 }
      })),
      cancel: vi.fn()
    }
    acpRuntime.beginProviderTurnObservation = async () => probe
    const recordUsage = vi.fn(async () => undefined)
    harness.nextUpdate = async () => ({
      kind: 'stop',
      stopReason: 'cancelled',
      response: { stopReason: 'cancelled' as const }
    })
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial',
      acpRuntime,
      recordUsage
    })
    expect(result.review.lifecycle).toBe('error')
    expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
    expect(probe.cancel).not.toHaveBeenCalled()
    expect(recordUsage).toHaveBeenCalledOnce()
  })

  it('drains a cancelled CodeBuddy prompt before disposing the reviewer handle', async () => {
    const controller = new AbortController()
    const stopped = Promise.withResolvers<{ kind: string; stopReason: string }>()
    const prompt = Promise.withResolvers<void>()
    const cancelling = Promise.withResolvers<void>()
    harness.toolsListed.resolve()
    harness.submission = undefined
    harness.nextUpdate = async () => {
      controller.abort()
      return stopped.promise
    }
    harness.cancelReviewerPrompt = async () => {
      outsideMutation('acp:cancel')
      stopped.resolve({ kind: 'stop', stopReason: 'cancelled' })
      cancelling.resolve()
    }
    const acpRuntime = codeBuddyRuntime()
    const build = acpRuntime.buildReviewerSession
    acpRuntime.buildReviewerSession = async (request) => {
      const built = await build(request)
      vi.spyOn(built.session, 'prompt').mockImplementation(() => {
        outsideMutation('acp:prompt')
        return prompt.promise.then(() => ({ stopReason: 'cancelled' as const }))
      })
      return built
    }
    const assessment = runReviewAssessment({
      ...commonOptions(makeRepository()),
      acpRuntime,
      mode: 'initial',
      abortSignal: controller.signal
    })
    await cancelling.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(harness.events).not.toContain('acp:dispose')
    prompt.resolve()
    const result = await assessment
    expect(result.review.lifecycle).toBe('error')
    expect(harness.events.filter((event) => event.startsWith('acp:'))).toEqual([
      'acp:build',
      'acp:prompt',
      'acp:cancel',
      'acp:dispose'
    ])
  })

  it('does not retry a cancelled reviewer turn', async () => {
    harness.submission = undefined
    harness.nextUpdate = async () => ({ kind: 'stop', stopReason: 'cancelled' })
    const result = await runReviewAssessment({
      ...commonOptions(makeRepository()),
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('error')
    expect(harness.events.filter((event) => event === 'acp:prompt')).toHaveLength(1)
  })

  it('disposes a built session when the pinned model cannot be persisted', async () => {
    const reviewRepository = makeRepository()
    const updateReview = vi.mocked(reviewRepository.updateReview)
    const persistUpdate = updateReview.getMockImplementation()
    updateReview.mockImplementation(async (id, patch) => {
      if (patch.model) {
        insideMutation('write:model-error')
        throw new Error('model persistence failed')
      }
      if (!persistUpdate) throw new Error('missing repository test implementation')
      return persistUpdate(id, patch)
    })

    const result = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      acpRuntime: runtime('actual-runtime-model'),
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('error')
    expect(result.review.errorMessage).toBe('model persistence failed')
    expect(harness.events).toContain('acp:dispose')
  })

  it('holds the first CodeBuddy prompt until this review serves its tools', async () => {
    vi.useFakeTimers()
    try {
      const assessment = runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode: 'initial',
        acpRuntime: codeBuddyRuntime()
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(harness.events).toContain('acp:build')
      expect(harness.prompts).toHaveLength(0)
      expect(harness.canAcceptSubmission?.()).toBe(false)
      harness.toolsListed.resolve()
      await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
      expect(harness.prompts).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts CodeBuddy discovery against the assessment deadline without opening submission early', async () => {
    vi.useFakeTimers()
    try {
      harness.submission = undefined
      harness.nextUpdate = () => new Promise(() => {})
      const assessment = runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode: 'initial',
        acpRuntime: codeBuddyRuntime(),
        reviewerTimeoutMs: 100
      })
      await vi.advanceTimersByTimeAsync(20)
      expect(harness.canAcceptSubmission?.()).toBe(false)
      harness.toolsListed.resolve()
      await vi.advanceTimersByTimeAsync(79)
      expect(harness.prompts).toHaveLength(1)
      expect(harness.canAcceptSubmission?.()).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.canAcceptSubmission?.()).toBe(false)
      await expect(assessment).resolves.toMatchObject({
        review: { lifecycle: 'error', errorMessage: 'reviewer session timed out before stopping' }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips discovery delays for other agents and already discovered CodeBuddy tools', async () => {
    vi.useFakeTimers()
    try {
      const run = (acpRuntime: AcpRuntime): ReturnType<typeof runReviewAssessment> =>
        runReviewAssessment({ ...commonOptions(makeRepository()), mode: 'initial', acpRuntime })
      await run(runtime('reviewer-model'))
      expect(harness.events).not.toContain('mcp:discovery')
      harness.toolsListed.resolve()
      await run(codeBuddyRuntime())
      expect(harness.prompts).toHaveLength(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for delayed CodeBuddy re-review tools without consuming the recovery turn', async () => {
    vi.useFakeTimers()
    try {
      harness.submission = undefined
      harness.nextUpdate = async () => {
        if (harness.prompts.length === 2) {
          await harness.submit?.([
            {
              status: 'pass',
              claim: 'Fixed',
              evidence: 'Verified',
              sourceFindingId: trackedCheck.id
            }
          ])
        }
        return { kind: 'stop', stopReason: 'end_turn' }
      }
      const assessment = runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode: 'tracked',
        trackedChecks: [trackedCheck],
        acpRuntime: codeBuddyRuntime(),
        reviewerTimeoutMs: 20_000
      })
      await vi.advanceTimersByTimeAsync(2_200)
      expect(harness.prompts).toHaveLength(0)
      expect(harness.canAcceptSubmission?.()).toBe(false)
      harness.toolsListed.resolve()
      await expect(assessment).resolves.toMatchObject({ review: { lifecycle: 'complete' } })
      expect(harness.prompts).toHaveLength(2)
      expect(harness.prompts[1]).toContain(
        'The previous turn ended without an accepted review submission'
      )
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [100, 100],
    [30_000, 10_000]
  ])(
    'times out missing CodeBuddy tools without dispatching with a %i ms budget',
    async (reviewerTimeoutMs, waitMs) => {
      vi.useFakeTimers()
      try {
        const assessment = runReviewAssessment({
          ...commonOptions(makeRepository()),
          mode: 'initial',
          acpRuntime: codeBuddyRuntime(),
          reviewerTimeoutMs
        })
        await vi.advanceTimersByTimeAsync(waitMs - 1)
        expect(harness.prompts).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1)
        await expect(assessment).resolves.toMatchObject({
          review: { lifecycle: 'error', errorMessage: 'reviewer session timed out before stopping' }
        })
        harness.toolsListed.resolve()
        await vi.advanceTimersByTimeAsync(0)
        expect(harness.prompts).toHaveLength(0)
        expect(harness.events).toContain('acp:dispose')
        expect(harness.events).toContain('mcp:stop')
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('cancels CodeBuddy discovery without dispatching or retaining a timer', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const assessment = runReviewAssessment({
        ...commonOptions(makeRepository()),
        mode: 'initial',
        acpRuntime: codeBuddyRuntime(),
        abortSignal: controller.signal
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.events).toContain('mcp:discovery')
      controller.abort()
      const result = await assessment
      expect(result.review.errorMessage).toBe('reviewer session was aborted before stopping')
      harness.toolsListed.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(harness.prompts).toHaveLength(0)
      expect(harness.events).toContain('acp:dispose')
      expect(harness.events).toContain('mcp:stop')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start a Reviewer when cancellation precedes admission', async () => {
    const result = await runReviewAssessment({
      ...commonOptions(makeRepository()),
      mode: 'initial',
      abortSignal: AbortSignal.abort()
    })
    expect(result.review.errorMessage).toBe('reviewer session was aborted before stopping')
    expect(harness.events).not.toContain('acp:build')
    expect(harness.events).not.toContain('acp:prompt')
  })

  it('does not prompt after cancellation while required MCP startup is pending', async () => {
    harness.submission = undefined
    const controller = new AbortController()
    const acpRuntime = runtime()
    const build = acpRuntime.buildReviewerSession.bind(acpRuntime)
    const startup = Promise.withResolvers<void>()
    acpRuntime.buildReviewerSession = vi.fn(async (request) => {
      await startup.promise
      return build(request)
    })
    const assessment = runReviewAssessment({
      ...commonOptions(makeRepository()),
      acpRuntime,
      mode: 'initial',
      abortSignal: controller.signal
    })
    await vi.waitFor(() => expect(acpRuntime.buildReviewerSession).toHaveBeenCalledOnce())
    expect(acpRuntime.buildReviewerSession).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal })
    )
    controller.abort()
    startup.resolve()
    const result = await assessment
    expect(result.review.errorMessage).toBe('reviewer session was aborted before stopping')
    expect(harness.events).not.toContain('acp:prompt')
    expect(harness.events).toContain('acp:dispose')
    expect(harness.events).toContain('mcp:stop')
  })

  it('preserves required Reviewer MCP startup diagnostics in the review error', async () => {
    harness.submission = undefined
    const details =
      'error creating thread: Fatal error: Failed to initialize session: required MCP servers failed to initialize: open-science-reviewer: Mcp error: -32603: reviewer tools/list failed'
    const acpRuntime = runtime()
    acpRuntime.buildReviewerSession = vi
      .fn()
      .mockRejectedValue(RequestError.internalError({ details }))

    const result = await runReviewAssessment({
      ...commonOptions(makeRepository()),
      acpRuntime,
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('error')
    expect(result.review.errorMessage).toContain('open-science-reviewer')
    expect(result.review.errorMessage).toContain('reviewer tools/list failed')
    expect(harness.events).not.toContain('acp:prompt')
    expect(harness.events).toContain('mcp:stop')
  })

  it.each([
    [RequestError.internalError({ details: '' }), 'Internal error'],
    [RequestError.internalError({ details: '   ' }), 'Internal error'],
    [RequestError.internalError({ details: { message: 'nested' } }), 'Internal error'],
    [
      RequestError.internalError({ details: 'secondary' }, 'specific failure'),
      'Internal error: specific failure'
    ],
    [
      Object.assign(new Error('ordinary failure'), { data: { details: 'secondary' } }),
      'ordinary failure'
    ],
    ['connection closed', 'connection closed'],
    [null, 'null']
  ])('retains the existing error fallback for %s', async (error, expected) => {
    harness.submission = undefined
    const acpRuntime = runtime()
    acpRuntime.buildReviewerSession = vi.fn().mockRejectedValue(error)
    const result = await runReviewAssessment({
      ...commonOptions(makeRepository()),
      acpRuntime,
      mode: 'initial'
    })
    expect(result.review.errorMessage).toBe(expected)
    expect(harness.events).not.toContain('acp:prompt')
    expect(harness.events).toContain('mcp:stop')
  })

  it('stops MCP independently and preserves session then bridge error precedence', async () => {
    const reviewRepository = makeRepository()
    harness.promptError = new Error('prompt failed')
    harness.disposeError = new Error('dispose failed')
    harness.stopError = new Error('stop failed')

    const sessionFailure = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'initial'
    })
    expect(sessionFailure.review.errorMessage).toBe('prompt failed')
    expect(harness.events).toContain('acp:dispose')
    expect(harness.events).toContain('mcp:stop')

    harness.events = []
    harness.submission = undefined
    harness.promptError = undefined
    harness.disposeError = undefined
    harness.stopError = undefined
    harness.bridgeScoped = false
    const bridgeFailure = await runReviewAssessment({
      ...commonOptions(makeRepository()),
      mode: 'initial'
    })
    expect(bridgeFailure.review.errorMessage).toBe(
      'Reviewer request was not constrained to the reviewer-only tool scope.'
    )
  })

  it('saves the accepted submission once after an ordinary provider and cleanup failure', async () => {
    harness.nextUpdate = async () => {
      await harness.submit?.([{ status: 'pass', claim: 'Second', evidence: 'Ignored' }])
      throw new Error('runtime stream closed unexpectedly')
    }
    harness.disposeError = new ReviewerSessionDisposalError(new Error('session disposal failed'), {
      rejectedToolCalls: 0,
      reviewerBridgeScoped: true,
      providerClosed: Promise.reject(new Error('provider cleanup failed'))
    })
    const repository = makeRepository()
    const accepted = harness.submission
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial'
    })
    expect(result.review.lifecycle).toBe('complete')
    expect(result.submittedChecks).toEqual(accepted)
    expect(repository.commitScopedSubmission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ checks: accepted })
    )
    expect(harness.prompts).toHaveLength(1)
    expect(logSpies.error).toHaveBeenCalledWith(
      'reviewer session failed',
      expect.objectContaining({ error: 'runtime stream closed unexpectedly', stage: 'initial' })
    )
    expect(logSpies.error).toHaveBeenCalledWith(
      'reviewer provider cleanup failed',
      expect.objectContaining({ reviewId: 'assessment-review' })
    )
  })

  it('still rejects an accepted submission when disposal reveals an unscoped bridge request', async () => {
    harness.disposeError = new ReviewerSessionDisposalError(new Error('session disposal failed'), {
      rejectedToolCalls: 0,
      reviewerBridgeScoped: false
    })
    const repository = makeRepository()
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial'
    })

    expect(result.review).toMatchObject({
      lifecycle: 'error',
      errorMessage: 'Reviewer request was not constrained to the reviewer-only tool scope.'
    })
    expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
  })

  it('does not persist bridge submissions when the scope attestation is unavailable', async () => {
    const repository = makeRepository()
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      acpRuntime: runtime('upstream-model', 'bridge-alias', 'codex-bridge'),
      mode: 'initial'
    })

    expect(result.review.lifecycle).toBe('error')
    expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
  })

  it('stops the accepted submission when user cancellation wins before persistence', async () => {
    const controller = new AbortController()
    harness.nextUpdate = async () => {
      controller.abort()
      return { kind: 'stop', stopReason: 'end_turn' }
    }
    const repository = makeRepository()
    const result = await runReviewAssessment({
      ...commonOptions(repository),
      mode: 'initial',
      abortSignal: controller.signal
    })
    expect(result.review).toMatchObject({
      lifecycle: 'error',
      errorMessage: 'reviewer session was aborted before stopping'
    })
    expect(harness.prompts).toHaveLength(1)
    expect(repository.commitScopedSubmission).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'publishes the exact review terminal state when result persistence fails (error write succeeds: %s)',
    async (persistsError) => {
      const repository = makeRepository()
      vi.mocked(repository.commitScopedSubmission).mockRejectedValueOnce(
        new Error('could not store the submitted checks')
      )
      if (!persistsError) {
        vi.mocked(repository.updateReview).mockRejectedValueOnce(
          new Error('could not store the review error')
        )
      }
      const publish = vi.fn()
      const result = await runReviewAssessment({
        ...commonOptions(repository),
        mode: 'initial',
        onReviewUpdate: publish
      })

      expect(repository.commitScopedSubmission).toHaveBeenCalledOnce()
      expect(repository.updateReview).toHaveBeenCalledExactlyOnceWith(
        'assessment-review',
        expect.objectContaining({
          lifecycle: 'error',
          errorMessage: 'could not store the submitted checks'
        })
      )
      expect(publish).toHaveBeenCalledTimes(2)
      expect(publish).toHaveBeenLastCalledWith(result.review)
      expect(result.review).toMatchObject({
        id: 'assessment-review',
        projectId: 'project-1',
        sessionId: 'session-1',
        lifecycle: 'error',
        outcome: null,
        checks: [],
        submittedChecks: []
      })
      expect(logSpies.error).toHaveBeenCalledWith(
        'review persistence failed',
        expect.objectContaining({ reviewId: 'assessment-review', stage: 'result persistence' })
      )
      if (!persistsError) {
        expect(result.review.errorMessage).toBeUndefined()
        expect(logSpies.error).toHaveBeenCalledWith(
          'review terminal state persistence failed',
          expect.objectContaining({ reviewId: 'assessment-review', stage: 'terminal persistence' })
        )
      }
    }
  )

  it('commits tracked Review Checks atomically before publishing source then assessment', async () => {
    harness.submission = [
      {
        status: 'pass',
        claim: 'Fixed',
        evidence: 'Verified',
        sourceFindingId: trackedCheck.id
      }
    ]
    const reviewRepository = makeRepository()
    const published: ReviewWithChecks[] = []
    const result = await runReviewAssessment({
      ...commonOptions(reviewRepository),
      mode: 'tracked',
      trackedChecks: [trackedCheck],
      onReviewUpdate: (value: ReviewWithChecks) => {
        published.push(value)
        outsideMutation(`publish:${value.id}`)
      }
    })

    expect(result.submittedChecks).toEqual(harness.submission)
    expect(reviewRepository.commitScopedSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'tracked', expectedSourceFindingIds: [trackedCheck.id] })
    )
    expect(harness.events).toEqual(
      expect.arrayContaining([
        'mcp:create:finding-1',
        'mutation:start',
        'write:commit',
        'mutation:end',
        'query:reviews'
      ])
    )
    expect(harness.events.indexOf('publish:source-review')).toBeLessThan(
      harness.events.lastIndexOf('publish:assessment-review')
    )
    const commandRead = await reviewRepository.getReviewsForProjectSession('project-1', 'session-1')
    expect(published.findLast((candidate) => candidate.id === 'assessment-review')).toEqual(
      commandRead.find((candidate) => candidate.id === 'assessment-review')
    )
  })

  it('keeps a committed Review complete when the post-commit projection read is unavailable', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'open-science-reviewer-owner-'))
    const realClient = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(realClient)
    let submissionCommitted = false
    let projectionReadFailed = false
    const failingClient = {
      review: {
        ...realClient.review,
        findMany: (...args: Parameters<typeof realClient.review.findMany>) => {
          if (submissionCommitted && !projectionReadFailed) {
            projectionReadFailed = true
            return Promise.reject(new Error('temporary Review projection failure'))
          }
          return realClient.review.findMany(...args)
        }
      },
      finding: realClient.finding,
      reviewFindingDisposition: realClient.reviewFindingDisposition,
      reviewScopeSnapshot: realClient.reviewScopeSnapshot,
      $executeRaw: realClient.$executeRaw.bind(realClient),
      $transaction: ((callback: (tx: Record<string, unknown>) => Promise<unknown>) =>
        realClient
          .$transaction((tx) => callback(tx as unknown as Record<string, unknown>))
          .then((result) => {
            submissionCommitted = true
            return result
          })) as PrismaClient['$transaction']
    } as unknown as PrismaClient
    const reviewRepository = new ReviewRepository(() => Promise.resolve(failingClient))

    try {
      const result = await runReviewAssessment({
        ...commonOptions(reviewRepository),
        mode: 'initial'
      })
      const stableRepository = new ReviewRepository(() => Promise.resolve(realClient))
      const [stored] = await stableRepository.getReviewsForProjectSession('project-1', 'session-1')

      expect(result.review).toMatchObject({ lifecycle: 'complete', outcome: 'pass' })
      expect(stored).toMatchObject({ lifecycle: 'complete', outcome: 'pass' })
      expect(stored.checks).toHaveLength(1)
    } finally {
      await realClient.$disconnect()
      await rm(storageRoot, { recursive: true, force: true })
    }
  })
})
