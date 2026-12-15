// Integration tests for the Phase 3 locked re-review fix loop.
//
// Asserts the loop/persistence contract (no LLM judgement):
// - Exactly N [Auditor] injections for N rounds.
// - Resolution transitions: resolved / open / unaddressed.
// - reflagCount increment on over-correction (same claim fails again).
// - Cap termination at 3 rounds (remaining warn/fail set to unaddressed).
// - All-pass on re-review ends the loop cleanly (resolved).
// - Each iteration writes a distinct Review row sharing the original turnMessageId.
// - correction.ts no longer hardcodes unaddressed; resolutions come from re-review.
//
// Pattern: stubbed ACP session per orchestrator.test.ts / correction.test.ts (issue 02/05 pattern).

import * as acp from '@agentclientprotocol/sdk'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AcpRuntime } from '../acp/runtime.test-utils'
import { ReviewRepository } from './repository'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { runReview } from './orchestrator'
import { runReviewerFixLoop } from './reviewer-fix-loop-owner'
import { resolveTurnScope } from './scope'
import type { ReviewerAcpRuntime } from './acp-runtime'
import type { ReviewCheck } from '../../shared/reviewer'
import { callSubmitFindingsAfterReadingEvidence as callSubmitFindings } from './reviewer-mcp-test-client'
import type { PersistedChatSession, PersistedChatMessage } from '../../shared/session-persistence'

// ---------------------------------------------------------------------------
// FakeAgentProcess
// ---------------------------------------------------------------------------

class FakeAgentProcess extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    this.emit('exit', 0, null)
    return true
  }
}

const asAgentProcess = (p: FakeAgentProcess): ChildProcessWithoutNullStreams =>
  p as unknown as ChildProcessWithoutNullStreams

// ---------------------------------------------------------------------------
// Fake ACP agent — handles both reviewer sessions and main-session prompts.
//
// The agent maintains a round counter. On the first call it submits the initial
// warn/fail findings. On each subsequent correction prompt, it records that call.
// On each re-review session spawned after the correction, the providedReReviewChecks
// array (indexed by round) supplies what the re-reviewer submits.
// ---------------------------------------------------------------------------

type ReReviewChecks = Array<{
  status: 'pass' | 'warn' | 'fail'
  claim: string
  evidence: string
  sourceFindingId?: string
  locator?: {
    blockRef: { messageId?: string; activityId?: string; blockIndex: number }
    contentHash: string
  }
}>

type FixLoopFakeAgentOptions = {
  reviewerSessionIdPrefix?: string // defaults to 'reviewer-session'
  mainSessionId: string
  // Checks submitted by the initial review
  initialChecks: Array<{
    status: 'warn' | 'fail'
    claim: string
    evidence: string
    locator: { blockRef: { blockIndex: number }; contentHash: string }
  }>
  // Per-round checks submitted by re-reviewer (index 0 = round 1, index 1 = round 2, ...)
  // If omitted for a round, the re-reviewer submits no findings (pass).
  reReviewChecksByRound?: ReReviewChecks[]
  // Called when a correction prompt arrives at the main session
  onCorrectionPrompt?: (text: string, round: number) => void
  // Lets a test inspect durable state while the correction turn is in flight.
  beforeCorrectionReply?: () => Promise<void>
}

type FixLoopAgentState = {
  // List of session IDs created (all kinds)
  sessions: Array<{ sessionId: string; mcpServers: unknown[]; cwd: string }>
  // Prompts received per session
  promptsReceived: Map<string, string[]>
  // Corrected-session message counter (for generating stable IDs in fake sessions)
  correctionCount: number
}

// Shared mutable session data — simulates the session JSON being updated when
// the main agent receives prompts. The test populates this after each correction.
type SharedSessionData = {
  getSession: () => PersistedChatSession
  correctionPromptMessageId?: string
}

const startFixLoopFakeAgent = (
  process: FakeAgentProcess,
  options: FixLoopFakeAgentOptions,
  sessionData: SharedSessionData
): FixLoopAgentState => {
  const state: FixLoopAgentState = {
    sessions: [],
    promptsReceived: new Map(),
    correctionCount: 0
  }

  // Track how many reviewer sessions have been started (to index re-review rounds).
  let reviewerSessionCount = 0

  acp
    .agent({ name: 'fix-loop-test-agent' })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        sessionCapabilities: { close: {} }
      },
      authMethods: []
    }))
    .onRequest(acp.methods.agent.session.new, (ctx) => {
      const mcpServers = (ctx.params.mcpServers ?? []) as Array<{ type?: string }>
      const isReviewer = mcpServers.some((s) => s.type === 'http')

      let sessionId: string
      if (isReviewer) {
        reviewerSessionCount++
        sessionId = `${options.reviewerSessionIdPrefix ?? 'reviewer-session'}-${reviewerSessionCount}`
      } else {
        sessionId = options.mainSessionId
      }

      state.sessions.push({
        sessionId,
        mcpServers: ctx.params.mcpServers ?? [],
        cwd: ctx.params.cwd
      })

      return { sessionId }
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block: ContentBlock) => (block.type === 'text' ? block.text : ''))
        .join('')

      const existing = state.promptsReceived.get(ctx.params.sessionId) ?? []
      existing.push(text)
      state.promptsReceived.set(ctx.params.sessionId, existing)

      // Reviewer sessions have IDs starting with the configured prefix.
      const prefix = options.reviewerSessionIdPrefix ?? 'reviewer-session'
      const isReviewerSession = ctx.params.sessionId.startsWith(prefix)

      if (isReviewerSession) {
        // This is a reviewer session prompt — submit findings based on which review round it is.
        const roundIndex = reviewerSessionCount - 1 // 0-based index of re-review rounds
        const sessionRecord = state.sessions[state.sessions.length - 1]
        const mcpServers = sessionRecord?.mcpServers ?? []
        const reviewerMcp = (
          mcpServers as Array<{
            type?: string
            url?: string
            headers?: Array<{ name: string; value: string }>
          }>
        ).find((s) => s.type === 'http')

        if (reviewerMcp?.url) {
          const token =
            reviewerMcp.headers
              ?.find((h) => h.name === 'authorization')
              ?.value?.replace('Bearer ', '') ?? ''

          if (roundIndex === 0) {
            // Initial review: submit the initial checks
            await callSubmitFindings(reviewerMcp.url, token, options.initialChecks)
          } else {
            // Re-review round (roundIndex >= 1): use re-review checks for this round
            const reReviewRoundIndex = roundIndex - 1
            const trackedFindingIds = [...text.matchAll(/"sourceFindingId":"([^"]+)"/g)].map(
              (match) => match[1]!
            )
            const reReviewChecks = (options.reReviewChecksByRound?.[reReviewRoundIndex] ?? []).map(
              (check, index) => ({
                ...check,
                sourceFindingId: check.sourceFindingId ?? trackedFindingIds[index]
              })
            )
            await callSubmitFindings(reviewerMcp.url, token, reReviewChecks)
          }
        }
      } else {
        // This is a main-session correction prompt
        state.correctionCount++
        options.onCorrectionPrompt?.(text, state.correctionCount)
        await options.beforeCorrectionReply?.()

        // Simulate the session JSON being updated with a new agent correction message.
        // The fix loop needs to reload the session to see new messages after the correction.
        // In the real app, the session JSON is updated by the ACP runtime's handleSessionUpdate.
        // In tests, we update the shared session data here.
        const correctionMsgId = `correction-msg-${state.correctionCount}`
        const auditorMsgId = sessionData.correctionPromptMessageId
        if (!auditorMsgId) throw new Error('Correction prompt message id was not captured')
        const currentMsgs = sessionData.getSession().messages
        // Add: [Auditor] user message + agent correction response
        const updatedSession: PersistedChatSession = {
          ...sessionData.getSession(),
          messages: [
            ...currentMsgs,
            {
              id: auditorMsgId,
              role: 'user',
              content: text,
              status: 'complete',
              eventIds: [],
              createdAt: Date.now(),
              updatedAt: Date.now()
            } satisfies PersistedChatMessage,
            {
              id: correctionMsgId,
              role: 'agent',
              content: 'I have corrected the issue.',
              status: 'complete',
              responseToMessageId: sessionData.correctionPromptMessageId,
              eventIds: [],
              createdAt: Date.now() + 1,
              updatedAt: Date.now() + 1
            } satisfies PersistedChatMessage
          ]
        }
        // Mutate through the shared object so the getSession callback sees updates
        Object.assign(sessionData, { _session: updatedSession })
      }

      // Emit a reply chunk and stop.
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: `reply-${ctx.params.sessionId}-${Date.now()}`,
          content: { type: 'text', text: 'OK.' }
        }
      })

      return { stopReason: 'end_turn' }
    })
    .onRequest(acp.methods.agent.session.close, () => ({}))
    .connect(
      acp.ndJsonStream(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
      )
    )

  return state
}

// ---------------------------------------------------------------------------
// Session fixture helpers
// ---------------------------------------------------------------------------

const makeSession = (overrides: Partial<PersistedChatSession> = {}): PersistedChatSession => ({
  id: 'session-1',
  projectId: 'project-1',
  title: 'Test session',
  cwd: '/workspace',
  status: 'idle',
  messages: [
    {
      id: 'msg-1',
      role: 'user',
      content: 'Run the analysis',
      status: 'complete',
      eventIds: [],
      createdAt: 1000,
      updatedAt: 1000
    },
    {
      id: 'msg-2',
      role: 'agent',
      content: 'I ran the analysis and found 42 results.',
      status: 'complete',
      eventIds: [],
      createdAt: 2000,
      updatedAt: 2000
    }
  ],
  createdAt: 900,
  updatedAt: 2000,
  ...overrides
})

// Creates a shared session data object whose getSession() returns the latest session state.
const makeSharedSession = (
  initial: PersistedChatSession
): SharedSessionData & { _session: PersistedChatSession } => {
  const shared = {
    _session: initial,
    getSession(): PersistedChatSession {
      return shared._session
    }
  }
  return shared
}

const createFixLoopRuntime = (
  process: FakeAgentProcess,
  sessionData: SharedSessionData,
  onApplicationPrompt?: () => void
): AcpRuntime => {
  const runtime = new AcpRuntime({
    appVersion: '0.1.0',
    defaultCwd: '/workspace',
    spawnAgent: () => asAgentProcess(process)
  })
  const sendApplicationPrompt = runtime.sendApplicationPrompt.bind(runtime)
  runtime.sendApplicationPrompt = async (
    ...args: Parameters<AcpRuntime['sendApplicationPrompt']>
  ) => {
    const [request] = args
    const promptMessageId = request.provenanceContext?.promptMessageId
    if (!promptMessageId) throw new Error('Correction prompt message id was not provided')
    sessionData.correctionPromptMessageId = promptMessageId
    onApplicationPrompt?.()
    return sendApplicationPrompt(...args)
  }
  return runtime
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let temporaryRoot: string | undefined

beforeEach(async () => {
  temporaryRoot = await mkdtemp(join(tmpdir(), 'reviewer-fix-loop-test-'))
})

afterEach(async () => {
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true })
    temporaryRoot = undefined
  }
})

describe('fix loop: all-pass on re-review ends the loop (resolved)', () => {
  it('keeps the flagged initial review running until the Fix Loop settles', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())
    let enterCorrection!: () => void
    let releaseCorrection!: () => void
    const correctionEntered = new Promise<void>((resolve) => {
      enterCorrection = resolve
    })
    const correctionReleased = new Promise<void>((resolve) => {
      releaseCorrection = resolve
    })

    startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Agent claimed 42 results',
            evidence: 'Tool output shows 0 results',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc123' }
          }
        ],
        reReviewChecksByRound: [
          [
            {
              status: 'pass',
              claim: 'Agent claimed 42 results',
              evidence: 'Correction confirmed: results now correct'
            }
          ]
        ],
        beforeCorrectionReply: async () => {
          enterCorrection()
          await correctionReleased
        }
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)
    await runtime.createSession({ cwd: '/workspace' })
    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const onReviewUpdate = vi.fn()

    const reviewRun = runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      onReviewUpdate,
      agentTarget: {
        frameworkId: 'codex',
        providerId: 'provider-1',
        model: 'model-1',
        reasoningEffort: 'high'
      }
    })

    await Promise.race([
      correctionEntered,
      reviewRun.then((review) => {
        throw new Error(
          `Review run ended before the correction turn started: ${review.lifecycle}/${review.outcome}, ${review.checks.length} checks, ${review.errorMessage ?? 'no error'}.`
        )
      })
    ])
    let initialReviewId: string | undefined
    try {
      const initialReview = (await repository.getReviewsForSession('session-1')).find(
        (review) => review.turnMessageId === 'msg-2'
      )
      initialReviewId = initialReview?.id
      expect(initialReview).toMatchObject({
        lifecycle: 'running',
        outcome: null,
        checks: [expect.objectContaining({ status: 'fail' })]
      })
      expect(onReviewUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: initialReview?.id,
          lifecycle: 'running',
          outcome: null,
          checks: [expect.objectContaining({ status: 'fail' })]
        })
      )
    } finally {
      releaseCorrection()
    }

    await reviewRun
    const initialReview = (await repository.getReviewsForSession('session-1')).find(
      (review) => review.id === initialReviewId
    )
    expect({
      lifecycle: initialReview?.lifecycle,
      outcome: initialReview?.outcome,
      errorMessage: initialReview?.errorMessage
    }).toEqual({ lifecycle: 'complete', outcome: 'flagged', errorMessage: undefined })
    await client.$disconnect()
  })

  it.each([
    { failure: 'tracked setup', trigger: 'correction_failed', durable: 'complete' },
    { failure: 'transient disposition', trigger: 'loop_terminated', durable: 'complete' },
    { failure: 'terminal update', trigger: 'loop_terminated', durable: 'running' },
    { failure: 'persistent disposition', trigger: 'loop_terminated', durable: 'running' }
  ] as const)(
    'keeps saved findings after a Fix Loop $failure failure',
    async ({ failure, trigger, durable }) => {
      const process = new FakeAgentProcess()
      const shared = makeSharedSession(makeSession())

      startFixLoopFakeAgent(
        process,
        {
          mainSessionId: 'main-session-1',
          initialChecks: [
            {
              status: 'fail',
              claim: 'Agent claimed 42 results',
              evidence: 'Tool output shows 0 results',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc123' }
            }
          ],
          reReviewChecksByRound: [
            [
              {
                status: 'pass',
                claim: 'Agent claimed 42 results',
                evidence: 'Correction confirmed: results now correct'
              }
            ]
          ]
        },
        shared
      )

      const runtime = createFixLoopRuntime(process, shared)
      await runtime.createSession({ cwd: '/workspace' })
      const client = createProjectDbClient(temporaryRoot!)
      await migrateApplicationDatabase(client)
      const repository = new ReviewRepository(() => Promise.resolve(client))
      const onReviewUpdate = vi.fn()
      const disposition = vi.spyOn(repository, 'commitFindingDispositions')
      const update = vi.spyOn(repository, 'updateReview')
      const onFixLoopStart = vi.fn(() => {
        if (failure === 'tracked setup') {
          vi.spyOn(repository, 'createReview').mockRejectedValueOnce(
            new Error('tracked assessment insert failed')
          )
        } else if (failure === 'persistent disposition') {
          disposition.mockRejectedValue(new Error('disposition write failed'))
        } else if (failure === 'transient disposition') {
          disposition.mockRejectedValueOnce(new Error('disposition write failed'))
        } else if (failure === 'terminal update') {
          update.mockRejectedValueOnce(new Error('terminal write failed'))
        }
      })

      const result = await runReview({
        sessionId: 'session-1',
        turnMessageId: 'msg-2',
        projectId: 'project-1',
        getSession: () => shared.getSession(),
        reviewRepository: repository,
        acpRuntime: runtime,
        artifactStorageRoot: temporaryRoot!,
        mainSessionId: 'main-session-1',
        onReviewUpdate,
        onFixLoopStart,
        fixLoopMaxRounds: failure === 'tracked setup' ? 1 : 0,
        agentTarget: {
          frameworkId: 'codex',
          providerId: 'provider-1',
          model: 'model-1',
          reasoningEffort: 'high'
        }
      })

      expect(result).toMatchObject({ lifecycle: 'complete', outcome: 'flagged' })
      expect(result.checks).toEqual([
        expect.objectContaining({
          claim: 'Agent claimed 42 results',
          resolution: 'unaddressed',
          unaddressedTrigger: trigger
        })
      ])
      expect(onReviewUpdate).toHaveBeenLastCalledWith(result)
      const [stored] = await repository.getReviewsForProjectSession('project-1', 'session-1')
      expect(stored?.lifecycle).toBe(durable)
      expect(stored?.checks[0]?.resolution).toBe(
        failure === 'persistent disposition' ? 'open' : 'unaddressed'
      )
      if (failure === 'persistent disposition') {
        expect(update).not.toHaveBeenCalled()
        disposition.mockRestore()
        expect(await repository.recoverInterruptedReviews()).toBe(1)
        const [recovered] = await repository.getReviewsForProjectSession('project-1', 'session-1')
        expect(recovered).toMatchObject({
          lifecycle: 'complete',
          outcome: 'flagged',
          checks: [
            expect.objectContaining({ resolution: 'unaddressed', unaddressedTrigger: 'aborted' })
          ]
        })
      }
      await client.$disconnect()
    }
  )

  it.each([false, true])(
    'resolves checks through ACP and durable re-review; Plan feedback=%s',
    async (withFeedback) => {
      const process = new FakeAgentProcess()
      const shared = makeSharedSession(
        makeSession({
          memoryEnabled: false,
          specialistId: 'specialist-new',
          specialistBindingPending: true
        })
      )

      if (withFeedback)
        shared._session.messages.splice(1, 0, {
          id: 'plan-feedback',
          role: 'user',
          content: 'Use the approved acquisition fallback.',
          responseToMessageId: 'msg-1',
          status: 'complete',
          eventIds: [],
          createdAt: 1500,
          updatedAt: 1500
        })

      const correctionPrompts: string[] = []

      const agentState = startFixLoopFakeAgent(
        process,
        {
          mainSessionId: 'main-session-1',
          initialChecks: [
            {
              status: 'fail',
              claim: 'Agent claimed 42 results',
              evidence: 'Tool output shows 0 results',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc123' }
            }
          ],
          // Re-review round 1: all pass
          reReviewChecksByRound: [
            [
              {
                status: 'pass',
                claim: 'Agent claimed 42 results',
                evidence: 'Correction confirmed: results now correct'
              }
            ]
          ],
          onCorrectionPrompt: (text) => {
            correctionPrompts.push(text)
          }
        },
        shared
      )

      let activityActive = false
      const runtime = createFixLoopRuntime(process, shared, () => {
        expect(activityActive).toBe(true)
      })
      const originalWithActivity = runtime.withActivity.bind(runtime)
      const originalBuildReviewerSession = runtime.buildReviewerSession.bind(runtime)
      const activitySpy = vi.spyOn(runtime, 'withActivity').mockImplementation((options, work) =>
        originalWithActivity(options, async (scopedRuntime) => {
          activityActive = true
          try {
            return await work(scopedRuntime)
          } finally {
            activityActive = false
          }
        })
      )
      vi.spyOn(runtime, 'buildReviewerSession').mockImplementation((request) => {
        expect(activityActive).toBe(true)
        return originalBuildReviewerSession(request)
      })

      await runtime.createSession({ cwd: '/workspace' })

      const client = createProjectDbClient(temporaryRoot!)
      await migrateApplicationDatabase(client)
      const repository = new ReviewRepository(() => Promise.resolve(client))

      await runReview({
        sessionId: 'session-1',
        turnMessageId: 'msg-2',
        projectId: 'project-1',
        getSession: () => shared.getSession(),
        reviewRepository: repository,
        acpRuntime: runtime,
        artifactStorageRoot: temporaryRoot!,
        mainSessionId: 'main-session-1',
        agentTarget: {
          frameworkId: 'codex',
          providerId: 'provider-1',
          model: 'model-1',
          reasoningEffort: 'high'
        }
      })

      // Exactly 1 [Auditor] injection for 1 round.
      expect(correctionPrompts).toHaveLength(1)
      expect(correctionPrompts[0]).toMatch(/\[Auditor\]/)

      // Exactly 2 reviewer sessions: initial + 1 re-review.
      const reviewerSessions = agentState.sessions.filter((s) =>
        s.sessionId.startsWith('reviewer-session')
      )
      expect(reviewerSessions).toHaveLength(2)
      expect(activitySpy).toHaveBeenCalledOnce()
      expect(activitySpy).toHaveBeenCalledWith(
        {
          session: expect.objectContaining({
            memoryEnabled: false,
            specialistId: 'specialist-new',
            specialistBindingPending: true,
            agentTarget: {
              frameworkId: 'codex',
              providerId: 'provider-1',
              model: 'model-1',
              reasoningEffort: 'high'
            }
          })
        },
        expect.any(Function)
      )

      // The original review's warn/fail check must now be resolved.
      const reviews = await repository.getReviewsForSession('session-1')
      // 2 Review rows: initial + re-review
      expect(reviews.length).toBeGreaterThanOrEqual(2)

      // The initial review (original turnMessageId = msg-2) should have resolution = resolved.
      const initialReview = reviews.find((r) =>
        r.checks.some((c) => c.claim === 'Agent claimed 42 results' && c.resolution === 'resolved')
      )
      expect(initialReview).toBeDefined()
      const reReview = reviews.find((review) => review.id !== initialReview?.id)
      expect(reReview?.checks).toEqual([])
      await expect(
        repository.getFindingDispositions(initialReview!.checks[0]!.id)
      ).resolves.toHaveLength(1)

      await client.$disconnect()
    }
  )

  it('waits for a complete correction message before starting re-review', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())
    let correctionPolls = 0

    startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Agent claimed 42 results',
            evidence: 'Tool output shows 0 results',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc123' }
          }
        ],
        reReviewChecksByRound: [
          [
            {
              status: 'pass',
              claim: 'Agent claimed 42 results',
              evidence: 'Correction confirmed: results now correct'
            }
          ]
        ]
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)
    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => {
        const session = shared.getSession()
        const correction = session.messages.find((message) => message.id === 'correction-msg-1')
        if (!correction) return session

        correctionPolls++
        if (correctionPolls > 1) return session

        return {
          ...session,
          messages: session.messages.map((message) =>
            message.id === correction.id
              ? { ...message, status: 'error', content: 'Partial correction was interrupted.' }
              : message
          )
        }
      },
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    expect(correctionPolls).toBeGreaterThanOrEqual(2)
    const reviews = await repository.getReviewsForSession('session-1')
    expect(
      reviews.some((review) =>
        review.checks.some(
          (check) => check.claim === 'Agent claimed 42 results' && check.resolution === 'resolved'
        )
      )
    ).toBe(true)

    await client.$disconnect()
  })
})

describe('fix loop: cancellation', () => {
  it('stops before the first correction round when cancelled as the loop starts', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())
    const correctionPrompts: string[] = []
    const abortController = new AbortController()
    const onFixLoopStart = vi.fn(() => abortController.abort())
    const onFixLoopEnd = vi.fn()

    const agentState = startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Agent claimed 42 results',
            evidence: 'Tool output shows 0 results',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc123' }
          }
        ],
        onCorrectionPrompt: (text) => correctionPrompts.push(text)
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)
    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    const review = await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      onCorrectionPrompt: (text) => correctionPrompts.push(text),
      onFixLoopStart,
      onFixLoopEnd,
      fixLoopAbortSignal: abortController.signal
    })

    expect(onFixLoopStart).toHaveBeenCalledTimes(1)
    expect(onFixLoopEnd).toHaveBeenCalledTimes(1)
    expect(correctionPrompts).toEqual([])
    expect(
      agentState.sessions.filter((session) => session.sessionId.startsWith('reviewer-session'))
    ).toHaveLength(1)
    expect(review.checks[0]?.resolution).toBe('unaddressed')
    await expect(repository.getFindingDispositions(review.checks[0]!.id)).resolves.toMatchObject([
      { trigger: 'aborted', outcome: 'unaddressed' }
    ])

    await client.$disconnect()
  })
})

describe('fix loop: newly discovered issues remain in the automatic remediation loop', () => {
  it('carries a new re-review finding into the next round and resolves it by its own id', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())
    const correctionPrompts: string[] = []

    const agentState = startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Original incorrect result',
            evidence: 'The first output is contradictory',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'original' }
          }
        ],
        reReviewChecksByRound: [
          [
            {
              status: 'pass',
              claim: 'Original result is fixed',
              evidence: 'The correction now matches the record'
            },
            {
              status: 'fail',
              claim: 'Correction introduced a new unit error',
              evidence: 'The corrected value is labeled with the wrong unit',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'new-issue' }
            }
          ],
          [
            {
              status: 'pass',
              claim: 'The newly introduced unit error is fixed',
              evidence: 'The value and unit now agree'
            }
          ]
        ],
        onCorrectionPrompt: (text) => correctionPrompts.push(text)
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)
    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    expect(correctionPrompts).toHaveLength(2)
    expect(
      agentState.sessions.filter((session) => session.sessionId.startsWith('reviewer-session'))
    ).toHaveLength(3)
    const checks = (await repository.getReviewsForSession('session-1')).flatMap(
      (review) => review.checks
    )
    expect(checks.find((check) => check.claim === 'Original incorrect result')?.resolution).toBe(
      'resolved'
    )
    expect(
      checks.find((check) => check.claim === 'Correction introduced a new unit error')?.resolution
    ).toBe('resolved')

    await client.$disconnect()
  })
})

describe('fix loop: cap at 3 rounds → unaddressed', () => {
  it('stops after 3 rounds; remaining warn/fail set to unaddressed; exactly 3 injections', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())

    const correctionPrompts: string[] = []

    const agentState = startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Persistent issue',
            evidence: 'Not fixed',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
          }
        ],
        // All 3 re-review rounds still have warn/fail (never passes)
        reReviewChecksByRound: [
          [
            {
              status: 'fail',
              claim: 'Persistent issue',
              evidence: 'Still not fixed in round 1',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
            }
          ],
          [
            {
              status: 'fail',
              claim: 'Persistent issue',
              evidence: 'Still not fixed in round 2',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
            }
          ],
          [
            {
              status: 'fail',
              claim: 'Persistent issue',
              evidence: 'Still not fixed in round 3',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
            }
          ]
        ],
        onCorrectionPrompt: (text) => {
          correctionPrompts.push(text)
        }
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    // Exactly 3 [Auditor] injections.
    expect(correctionPrompts).toHaveLength(3)

    // 4 reviewer sessions: initial + 3 re-reviews.
    const reviewerSessions = agentState.sessions.filter((s) =>
      s.sessionId.startsWith('reviewer-session')
    )
    expect(reviewerSessions).toHaveLength(4)

    // The initial review's check must be unaddressed (cap reached).
    const reviews = await repository.getReviewsForSession('session-1')
    const hasUnaddressed = reviews.some((r) =>
      r.checks.some((c) => c.claim === 'Persistent issue' && c.resolution === 'unaddressed')
    )
    expect(hasUnaddressed).toBe(true)

    await client.$disconnect()
  })
})

describe('fix loop: stable finding identity survives reviewer paraphrases', () => {
  it('increments reflagCount instead of resolving when the same issue is reworded', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())

    startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Value should be 42',
            evidence: 'Tool shows 0',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
          }
        ],
        // Round 1: the reviewer describes the same tracked issue with different wording.
        reReviewChecksByRound: [
          [
            {
              status: 'fail',
              claim: 'The corrected value is still not the expected forty-two',
              evidence: 'Now shows 100 — over-corrected',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc2' }
            }
          ],
          // Round 2: passes
          [
            {
              status: 'pass',
              claim: 'The value now matches the expected result',
              evidence: 'Now correct'
            }
          ]
        ]
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    // The original claim's reflagCount should be 1 (re-flagged once).
    const reviews = await repository.getReviewsForSession('session-1')
    const allChecks = reviews.flatMap((r) => r.checks)
    const claimChecks = allChecks.filter((c) => c.claim === 'Value should be 42')
    const hasReflagged = claimChecks.some((c) => c.reflagCount >= 1)
    expect(hasReflagged).toBe(true)

    await client.$disconnect()
  })
})

describe('fix loop: claim left unchanged stays open', () => {
  it('keeps claim open (unaddressed at cap) when agent does not address it across all rounds', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())

    const sameWarnCheck = {
      status: 'warn' as const,
      claim: 'Ignored warning',
      evidence: 'No change detected',
      locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
    }

    startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'warn',
            claim: 'Ignored warning',
            evidence: 'Agent may not have addressed this',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
          }
        ],
        // All 3 re-review rounds re-flag the same claim (agent never changes it).
        reReviewChecksByRound: [[sameWarnCheck], [sameWarnCheck], [sameWarnCheck]]
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    // When the agent never addresses the claim, the loop hits the cap and marks it unaddressed.
    // The claim should NOT be resolved.
    const reviews = await repository.getReviewsForSession('session-1')
    const allChecks = reviews.flatMap((r) => r.checks)
    const claimChecks = allChecks.filter((c) => c.claim === 'Ignored warning')

    // Must not be resolved (agent left it unchanged → eventually unaddressed at cap).
    const hasResolved = claimChecks.some((c) => c.resolution === 'resolved')
    expect(hasResolved).toBe(false)

    // Must be unaddressed (cap reached).
    const hasUnaddressed = claimChecks.some((c) => c.resolution === 'unaddressed')
    expect(hasUnaddressed).toBe(true)

    await client.$disconnect()
  })
})

describe('fix loop: distinct Review rows per iteration', () => {
  it('writes a distinct Review row per iteration all sharing the original turnMessageId', async () => {
    const process = new FakeAgentProcess()
    const shared = makeSharedSession(makeSession())

    startFixLoopFakeAgent(
      process,
      {
        mainSessionId: 'main-session-1',
        initialChecks: [
          {
            status: 'fail',
            claim: 'Test claim',
            evidence: 'Evidence',
            locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc' }
          }
        ],
        // 2 re-review rounds: first still fails, second passes
        reReviewChecksByRound: [
          [
            {
              status: 'fail',
              claim: 'Test claim',
              evidence: 'Still failing',
              locator: { blockRef: { blockIndex: 1 }, contentHash: 'abc2' }
            }
          ],
          [
            {
              status: 'pass',
              claim: 'Test claim',
              evidence: 'Fixed in round 2'
            }
          ]
        ]
      },
      shared
    )

    const runtime = createFixLoopRuntime(process, shared)

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => shared.getSession(),
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1'
    })

    const reviews = await repository.getReviewsForSession('session-1')

    // 3 Review rows: initial + 2 re-reviews
    expect(reviews.length).toBeGreaterThanOrEqual(3)

    // All share the same original turnMessageId.
    const allShareOriginalTurnId = reviews.every((r) => r.turnMessageId === 'msg-2')
    expect(allShareOriginalTurnId).toBe(true)

    // Each row has a distinct id.
    const ids = reviews.map((r) => r.id)
    const uniqueIds = new Set(ids)
    expect(uniqueIds.size).toBe(ids.length)

    await client.$disconnect()
  })
})

describe('reopened correction interruption lifecycle', () => {
  it.each(['live Stop', 'startup recovery'] as const)(
    'records a new aborted disposition after %s, resumed reflag, and another correction Stop',
    async (firstInterruption) => {
      const client = createProjectDbClient(temporaryRoot!)
      await migrateApplicationDatabase(client)
      const repository = new ReviewRepository(() => Promise.resolve(client))
      try {
        const session = makeSession()
        const source = await repository.createReview({
          projectId: session.projectId,
          sessionId: session.id,
          turnMessageId: 'msg-2',
          scope: resolveTurnScope(session, 'msg-2')
        })
        await repository.addChecks(source.id, [
          { status: 'fail', claim: 'Incorrect result', evidence: 'Needs correction', sortIndex: 0 }
        ])
        const loadFinding = async (): Promise<ReviewCheck> =>
          (await repository.getReviewsForProjectSession(session.projectId, session.id)).find(
            (review) => review.id === source.id
          )!.checks[0]
        const stopOwner = async (retry = false): Promise<void> => {
          const cancellation = new AbortController()
          if (retry) cancellation.abort()
          const sendApplicationPrompt = vi.fn<ReviewerAcpRuntime['sendApplicationPrompt']>(
            async (_request, _attribution, options) => {
              await options?.onPromptAdmitted?.()
              cancellation.abort()
              return { stopReason: 'cancelled' }
            }
          )
          await runReviewerFixLoop({
            sessionId: session.id,
            projectId: session.projectId,
            mainSessionId: session.id,
            originalTurnMessageId: 'msg-2',
            correctionScope: source.scope,
            reviewedSession: session,
            openChecks: [await loadFinding()],
            getSession: async () => session,
            reviewRepository: repository,
            acpRuntime: {
              sendApplicationPrompt,
              sendPrompt: vi.fn<ReviewerAcpRuntime['sendPrompt']>(),
              buildReviewerSession: vi.fn<ReviewerAcpRuntime['buildReviewerSession']>(),
              disposeReviewerSession: vi.fn<ReviewerAcpRuntime['disposeReviewerSession']>()
            },
            artifactStorageRoot: temporaryRoot!,
            model: 'test',
            reviewerTimeoutMs: 100,
            reviewerMaxUpdates: 10,
            maxRounds: 3,
            sessionRefreshTimeoutMs: 0,
            abortSignal: cancellation.signal
          })
          expect(sendApplicationPrompt).toHaveBeenCalledTimes(retry ? 0 : 1)
        }
        if (firstInterruption === 'startup recovery') await repository.recoverInterruptedReviews()
        else await stopOwner()
        const finding = await loadFinding()
        expect(finding.resolution).toBe('unaddressed')
        const first = (await repository.getFindingDispositions(finding.id))[0]
        expect(first).toMatchObject({ sequence: 1, trigger: 'aborted', outcome: 'unaddressed' })

        const assessment = await repository.createReview({
          projectId: session.projectId,
          sessionId: session.id,
          turnMessageId: 'msg-2',
          scope: source.scope
        })
        await repository.commitScopedSubmission({
          mode: 'tracked',
          reviewId: assessment.id,
          expectedSourceFindingIds: [finding.id],
          resumedSourceFindingIds: [finding.id],
          checks: [
            {
              sourceFindingId: finding.id,
              status: 'fail',
              claim: 'Still incorrect',
              evidence: 'Recovered answer still needs correction'
            }
          ]
        })
        expect(await loadFinding()).toMatchObject({ resolution: 'open', reflagCount: 1 })

        // The real owner dispatches the next correction and receives Stop while it is in flight.
        // Startup's different note must not collide with this new interruption's audit event.
        await stopOwner()
        expect(await loadFinding()).toMatchObject({ resolution: 'unaddressed', reflagCount: 1 })
        const dispositions = await repository.getFindingDispositions(finding.id)
        expect(
          dispositions.map(({ sequence, trigger, outcome }) => ({ sequence, trigger, outcome }))
        ).toEqual([
          { sequence: 1, trigger: 'aborted', outcome: 'unaddressed' },
          { sequence: 2, trigger: 'review_submission', outcome: 'still_open' },
          { sequence: 3, trigger: 'aborted', outcome: 'unaddressed' }
        ])
        expect(dispositions[2].id).not.toBe(first.id)
        expect(dispositions[2].note).toBe('The fix loop was aborted by the user.')
        if (firstInterruption === 'startup recovery')
          expect(first.note).not.toBe(dispositions[2].note)
        await stopOwner(true)
        expect(await repository.getFindingDispositions(finding.id)).toEqual(dispositions)
      } finally {
        await client.$disconnect()
      }
    }
  )
})
