// Integration tests for the single-round auditor correction loop.
// Mirrors the stubbed-ACP-session pattern from orchestrator.test.ts.
//
// Tests assert:
// - [Auditor] message is injected only for warn/fail checks
// - The injected message format matches the spec (design.md §6)
// - Resolution transitions happen after the correction turn
// - Exactly one correction round fires (no re-review loop)
// - pass reviews inject nothing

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
import { callSubmitFindingsAfterReadingEvidence as callSubmitFindings } from './reviewer-mcp-test-client'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { ReviewerCorrectionOwner } from './correction'
import { RuntimeSessionOwner } from '../session-persistence/runtime-session-owner'
import {
  createLinearConversationGraph,
  getActiveConversationContext
} from '../../shared/conversation-graph'

// ---------------------------------------------------------------------------
// FakeAgentProcess — re-used from orchestrator.test.ts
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
// Minimal session fixture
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

// ---------------------------------------------------------------------------
// Fake agent that handles both the reviewer session and the main-session correction.
// The main session is registered under 'main-session-1'.
// ---------------------------------------------------------------------------

type FakeAgentState = {
  newSessions: Array<{ sessionId: string; cwd: string; mcpServers: unknown[]; _meta?: unknown }>
  // The text of prompts received per session
  promptsReceived: Map<string, string[]>
  // Sessions that were closed
  closedSessions: string[]
}

const startFakeAgent = (
  process: FakeAgentProcess,
  options: {
    reviewerSessionId: string
    mainSessionId: string
    simulateFindingsViaHttp?: boolean
    checksToSubmit?: Array<{
      status: 'pass' | 'warn' | 'fail'
      claim: string
      evidence: string
      sourceFindingId?: string
      locator?: {
        blockRef: { messageId?: string; activityId?: string; blockIndex: number }
        contentHash: string
      }
    }>
  }
): FakeAgentState => {
  const state: FakeAgentState = {
    newSessions: [],
    promptsReceived: new Map(),
    closedSessions: []
  }

  acp
    .agent({ name: 'test-agent' })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        sessionCapabilities: { close: {} }
      },
      authMethods: []
    }))
    .onRequest(acp.methods.agent.session.new, (ctx) => {
      // Distinguish the reviewer session from the main session by the presence of MCP servers.
      // The reviewer is always spawned with at least one HTTP MCP server (submit_findings);
      // the main session (created via createSession()) has no MCP servers configured here.
      const mcpServers = (ctx.params.mcpServers ?? []) as Array<{ type?: string }>
      const isReviewer = mcpServers.some((s) => s.type === 'http')
      const sessionId = isReviewer ? options.reviewerSessionId : options.mainSessionId

      state.newSessions.push({
        sessionId,
        cwd: ctx.params.cwd,
        mcpServers: ctx.params.mcpServers ?? [],
        ...(ctx.params._meta === undefined ? {} : { _meta: ctx.params._meta })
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

      // If this is a reviewer session prompt, simulate submit_findings via HTTP.
      if (ctx.params.sessionId === options.reviewerSessionId && options.simulateFindingsViaHttp) {
        const latestSession = state.newSessions.find(
          (s) => s.sessionId === options.reviewerSessionId
        )
        const mcpServers = latestSession?.mcpServers ?? []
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
          await callSubmitFindings(
            reviewerMcp.url,
            token,
            options.checksToSubmit ?? [
              {
                status: 'pass',
                claim: 'The audited turn is supported',
                evidence: 'The frozen turn was read and no contradiction was found.'
              }
            ]
          )
        }
      }

      // Stream a minimal reply chunk.
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: `reply-${ctx.params.sessionId}`,
          content: { type: 'text', text: 'Acknowledged. I have fixed the issue.' }
        }
      })

      return { stopReason: 'end_turn' }
    })
    .onRequest(acp.methods.agent.session.close, (ctx) => {
      state.closedSessions.push(ctx.params.sessionId)
      return {}
    })
    .connect(
      acp.ndJsonStream(
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
      )
    )

  return state
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let temporaryRoot: string | undefined

beforeEach(async () => {
  temporaryRoot = await mkdtemp(join(tmpdir(), 'reviewer-correction-test-'))
})

afterEach(async () => {
  if (temporaryRoot) {
    await rm(temporaryRoot, { recursive: true, force: true })
    temporaryRoot = undefined
  }
})

describe('single-round auditor correction', () => {
  it.each([
    'replacement',
    'pending',
    'agentFrameId',
    'messageBranchId',
    'runtimeSegmentId'
  ] as const)(
    'validates the reviewed path and replays history before accepting a correction (%s)',
    async (scenario) => {
      const process = new FakeAgentProcess()
      let session = makeSession()
      const state = startFakeAgent(process, {
        mainSessionId: session.id,
        reviewerSessionId: 'reviewer'
      })
      session.conversationGraph = createLinearConversationGraph({
        sessionId: session.id,
        messages: session.messages,
        frameworkId: 'claude-code',
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      })
      if (scenario === 'pending') session.pendingHistoryReplay = { kind: 'all' }
      const context = getActiveConversationContext(session.conversationGraph, 'msg-1')
      const runtimeSessions = new RuntimeSessionOwner({
        loadSession: async () => structuredClone(session),
        mutateSession: async (_scope, mutate) => {
          session = { ...mutate(structuredClone(session)), runtimeTranscriptOwner: 'main' }
          return session
        },
        finalizeArtifacts: async () => []
      })
      const runtime = new AcpRuntime({
        appVersion: '0.1.0',
        defaultCwd: session.cwd,
        spawnAgent: () => asAgentProcess(process),
        runtimeSessions,
        permissionWait: {
          sessions: {
            loadSessionForContinuation: async () => structuredClone(session),
            readSessionRuntimeContext: vi.fn(),
            patchSessionRuntimeContext: vi.fn(),
            containsMessageOnActiveBranch: async () => true
          }
        }
      })
      await runtime.createSession({ cwd: session.cwd, projectId: session.projectId })
      const correction = new ReviewerCorrectionOwner({
        acpRuntime: {
          sendApplicationPrompt: (request, attribution, options) =>
            runtime.sendApplicationPrompt(
              { ...request, contextReset: scenario !== 'pending' },
              attribution,
              options
            )
        }
      })
      const changed = scenario !== 'pending' && scenario !== 'replacement'
      const result = await correction.request({
        sessionId: session.id,
        projectId: session.projectId,
        causeReviewId: 'review',
        checks: [
          {
            id: 'finding',
            reviewId: 'review',
            resolution: 'open',
            sortIndex: 0,
            reflagCount: 0,
            status: 'warn',
            claim: 'Check results',
            evidence: 'Mismatch'
          }
        ],
        provenanceContext: context,
        onPromptAdmitted: async () => (changed ? { ...context, [scenario]: 'changed' } : context)
      })
      const prompts = state.promptsReceived.get(session.id) ?? []
      if (changed) {
        expect(result.status).toBe('failed')
        expect(prompts).toHaveLength(0)
        expect(session.messages).toHaveLength(2)
        return
      }
      expect(result).toMatchObject({ status: 'completed' })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('Run the analysis')
      expect(prompts[0]).toContain('42 results')
      expect(prompts[0]).toContain('[Auditor]')
      expect(session.conversationGraph?.runtimeSegments).toHaveLength(
        scenario === 'pending' ? 1 : 2
      )
      expect(session.pendingHistoryReplay).toBeUndefined()
    }
  )

  it('injects exactly one [Auditor] message for warn/fail checks', async () => {
    const process = new FakeAgentProcess()
    const checksToSubmit = [
      {
        status: 'fail' as const,
        claim: 'Agent claimed 42 results',
        evidence: 'Tool output shows 0 results in msg-2',
        locator: { blockRef: { messageId: 'msg-2', blockIndex: 1 }, contentHash: 'abc123' }
      },
      {
        status: 'warn' as const,
        claim: 'Units inconsistency: mg/L vs mmol/L',
        evidence: 'Block [0] and block [2] use different units',
        locator: { blockRef: { messageId: 'msg-2', blockIndex: 0 }, contentHash: 'def456' }
      }
    ]

    startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })

    // Pre-register the main session so sendPrompt can find it.
    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()
    session.conversationGraph = createLinearConversationGraph({
      sessionId: 'pending-session-1',
      messages: session.messages,
      frameworkId: 'claude-code',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt
    })
    const correctionSendPrompt = vi.spyOn(runtime, 'sendApplicationPrompt')

    // Capture prompts sent to the main session via sendCorrectionPrompt.
    const correctionPrompts: string[] = []

    const review = await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      sessionRefreshTimeoutMs: 0,
      onCorrectionPrompt: (text) => correctionPrompts.push(text)
    })

    // Review should be flagged with 2 warn/fail checks.
    expect(review.outcome).toBe('flagged')
    // v2: use checks not findings
    expect(review.checks).toHaveLength(2)
    expect(review.checks.filter((c) => c.status === 'warn' || c.status === 'fail')).toHaveLength(2)

    // Exactly one [Auditor] message was injected.
    expect(correctionPrompts).toHaveLength(1)
    const auditorMsg = correctionPrompts[0]!

    // Message must start with [Auditor] header.
    expect(auditorMsg).toMatch(/^\[Auditor\]/)
    expect(auditorMsg).toContain('2 issues')

    // Both checks must appear.
    expect(auditorMsg).toContain('[fail]')
    expect(auditorMsg).toContain('Agent claimed 42 results')
    expect(auditorMsg).toContain('[warn]')
    expect(auditorMsg).toContain('Units inconsistency')

    // Must end with the instruction line.
    expect(auditorMsg).toContain('Acknowledge in one line')
    expect(auditorMsg).toContain("Don't restate or narrate")
    expect(correctionSendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'main-session-1',
        provenanceContext: expect.objectContaining({
          rootFrameId: 'root-frame-pending-session-1',
          agentFrameId: 'root-frame-pending-session-1',
          messageBranchId: 'message-branch-pending-session-1',
          runtimeSegmentId: 'runtime-segment-pending-session-1',
          promptMessageId: expect.stringMatching(/^prompt-/u)
        })
      }),
      expect.objectContaining({
        kind: 'application',
        feature: 'reviewer',
        purpose: 'correction'
      }),
      { onPromptAdmitted: expect.any(Function) }
    )
    expect(correctionSendPrompt.mock.calls[0]?.[0].provenanceContext?.promptMessageId).not.toBe(
      'msg-1'
    )

    await client.$disconnect()
  })

  it('does not inject an [Auditor] message for a pass review', async () => {
    const process = new FakeAgentProcess()
    startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit: [
        {
          status: 'pass',
          claim: 'The audited turn is supported',
          evidence: 'The frozen turn was read and no contradiction was found.'
        }
      ]
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()

    const correctionPrompts: string[] = []

    const review = await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      onCorrectionPrompt: (text) => correctionPrompts.push(text)
    })

    // Pass review: no injection.
    expect(review.outcome).toBe('pass')
    expect(correctionPrompts).toHaveLength(0)

    await client.$disconnect()
  })

  it('updates check resolutions to unaddressed after the correction turn', async () => {
    const process = new FakeAgentProcess()
    const checksToSubmit = [
      {
        status: 'fail' as const,
        claim: 'Fabricated statistic',
        evidence: 'No supporting tool activity found',
        locator: { blockRef: { blockIndex: 0 }, contentHash: 'hash1' }
      }
    ]

    startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()

    const review = await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      sessionRefreshTimeoutMs: 0
    })

    // v2: checks not findings
    expect(review.checks).toHaveLength(1)
    const check = review.checks[0]!
    // Phase 1: resolution is updated from 'open' to 'unaddressed' (no re-review to confirm fix).
    expect(['resolved', 'unaddressed']).toContain(check.resolution)
    expect(check.resolution).not.toBe('open')

    // Verify the resolution was persisted in DB.
    const reloaded = await repository.getReviewsForSession('session-1')
    expect(reloaded[0]?.checks[0]?.resolution).not.toBe('open')

    await client.$disconnect()
  })

  it('does not re-review a stale session snapshot when the correction was not persisted', async () => {
    const process = new FakeAgentProcess()
    const checksToSubmit = [
      {
        status: 'warn' as const,
        claim: 'Minor label inconsistency',
        evidence: 'Block [0] and block [2] differ',
        locator: { blockRef: { blockIndex: 0 }, contentHash: 'hash1' }
      }
    ]

    const agentState = startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })

    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()

    let runReviewCallCount = 0
    const correctionPrompts: string[] = []

    await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      sessionRefreshTimeoutMs: 0,
      onCorrectionPrompt: (text) => correctionPrompts.push(text),
      onRunReviewCalled: () => {
        runReviewCallCount++
      }
    })

    // Phase 3: fix loop is driven internally — onRunReviewCalled (external trigger) stays 0.
    expect(runReviewCallCount).toBe(0)

    // The fix loop attempted at least one correction round.
    expect(correctionPrompts.length).toBeGreaterThanOrEqual(1)

    // No fresh correction message exists in the supplied session state, so re-reviewing would audit
    // the old turn and could produce a false resolution. The loop stops before spawning one.
    const reviewerSessions = agentState.newSessions.filter(
      (s) => s.sessionId === 'reviewer-session-1'
    )
    expect(reviewerSessions).toHaveLength(1)
    const stored = await repository.getReviewsForSession('session-1')
    expect(stored[0]?.checks[0]?.resolution).toBe('unaddressed')

    await client.$disconnect()
  })

  it('message format contains numbered list with status and claim', async () => {
    // Test buildAuditorMessage directly.
    const { buildAuditorMessage } = await import('./correction')

    const checks = [
      {
        id: 'c1',
        reviewId: 'r1',
        status: 'fail' as const,
        resolution: 'open' as const,
        claim: 'Agent claimed test passed',
        evidence: 'No test activity found',
        locator: { blockRef: { blockIndex: 0 }, contentHash: 'h1' },
        sortIndex: 0,
        reflagCount: 0
      },
      {
        id: 'c2',
        reviewId: 'r1',
        status: 'warn' as const,
        resolution: 'open' as const,
        claim: 'Unit label inconsistency',
        evidence: 'Block [0] uses mg/L, block [2] uses mmol/L',
        locator: { blockRef: { blockIndex: 2 }, contentHash: 'h2' },
        sortIndex: 1,
        reflagCount: 0
      }
    ]

    const msg = buildAuditorMessage(checks)

    // Header format.
    expect(msg).toMatch(
      /^\[Auditor\] A fresh-context reviewer traced your work and found 2 issues:/
    )

    // Numbered checks with status (not severity).
    expect(msg).toContain('1. [fail] "Agent claimed test passed"')
    expect(msg).toContain('No test activity found')
    expect(msg).toContain('2. [warn] "Unit label inconsistency"')
    expect(msg).toContain('mg/L')

    // Closing instruction.
    expect(msg).toContain('Acknowledge in one line and make the fix')
    expect(msg).toContain("Don't restate or narrate your evaluation.")
  })

  it('buildAuditorMessage only includes warn/fail checks', async () => {
    const { buildAuditorMessage } = await import('./correction')

    const checks = [
      {
        id: 'c1',
        reviewId: 'r1',
        status: 'fail' as const,
        resolution: 'open' as const,
        claim: 'Fabricated claim',
        evidence: 'Evidence',
        locator: { blockRef: { blockIndex: 0 }, contentHash: 'h1' },
        sortIndex: 0,
        reflagCount: 0
      }
    ]

    const msg = buildAuditorMessage(checks)
    expect(msg).toContain('1 issue')
    expect(msg).toContain('[fail]')
  })

  it('marks checks unaddressed when correction provenance is incomplete', async () => {
    const process = new FakeAgentProcess()
    startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit: [
        {
          status: 'fail',
          claim: 'Test claim',
          evidence: 'Test evidence',
          locator: { blockRef: { blockIndex: 0 }, contentHash: 'hash1' }
        }
      ]
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })
    await runtime.createSession({ cwd: '/workspace' })

    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()
    session.conversationGraph = createLinearConversationGraph({
      sessionId: session.id,
      messages: session.messages,
      frameworkId: 'claude-code',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt
    })
    session.conversationGraph.runtimeSegments = []
    const correctionPrompts: string[] = []

    const review = await runReview({
      sessionId: session.id,
      turnMessageId: 'msg-2',
      projectId: session.projectId,
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1',
      onCorrectionPrompt: (text) => correctionPrompts.push(text)
    })

    expect(review.checks[0]?.resolution).toBe('unaddressed')
    expect(correctionPrompts).toHaveLength(0)

    await client.$disconnect()
  })

  it('error in correction sendPrompt does not spin into a re-review loop', async () => {
    const process = new FakeAgentProcess()
    const checksToSubmit = [
      {
        status: 'fail' as const,
        claim: 'Test claim',
        evidence: 'Test evidence',
        locator: { blockRef: { blockIndex: 0 }, contentHash: 'h1' }
      }
    ]

    startFakeAgent(process, {
      reviewerSessionId: 'reviewer-session-1',
      mainSessionId: 'main-session-1',
      simulateFindingsViaHttp: true,
      checksToSubmit
    })

    const runtime = new AcpRuntime({
      appVersion: '0.1.0',
      defaultCwd: '/workspace',
      spawnAgent: () => asAgentProcess(process)
    })

    // Do NOT pre-create a main session — sendPrompt will throw 'session not found'.
    const client = createProjectDbClient(temporaryRoot!)
    await migrateApplicationDatabase(client)
    const repository = new ReviewRepository(() => Promise.resolve(client))
    const session = makeSession()

    const correctionPrompts: string[] = []
    let correctionFailedCount = 0

    // Should not throw even if correction fails.
    const review = await runReview({
      sessionId: 'session-1',
      turnMessageId: 'msg-2',
      projectId: 'project-1',
      getSession: () => session,
      reviewRepository: repository,
      acpRuntime: runtime,
      artifactStorageRoot: temporaryRoot!,
      mainSessionId: 'main-session-1', // session not registered in runtime → sendPrompt throws
      onCorrectionPrompt: (text) => correctionPrompts.push(text),
      onCorrectionFailed: () => {
        correctionFailedCount++
      }
    })

    // Review should still be complete even if correction failed.
    expect(review.lifecycle).toBe('complete')
    expect(review.outcome).toBe('flagged')

    // The correction prompt was attempted (suppress broadcast in production), but because sendPrompt
    // threw, onCorrectionFailed fires so the renderer can clear the pending suppression.
    expect(correctionPrompts).toHaveLength(1)
    expect(correctionFailedCount).toBe(1)

    await client.$disconnect()
  })
})
