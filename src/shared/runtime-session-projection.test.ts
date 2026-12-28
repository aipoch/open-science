import { classifyFailure } from './failure/classify'
import { describe, expect, it } from 'vitest'

import { MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE, type AcpRuntimeEvent } from './acp'
import type { ArtifactFile } from './artifacts'
import {
  activateConversationBranch,
  createLinearConversationGraph,
  forkConversationAfterActivity,
  forkEditedConversationMessage,
  resolveActiveConversationMessages
} from './conversation-graph'
import {
  sanitizeSession,
  type PersistedChatMessage,
  type PersistedChatSession
} from './session-persistence'
import { buildSessionHistoryReplay } from './session-history-replay'
import { parseUploadVersionReference } from './uploads'
import { createRuntimeAgentMessageId } from './runtime-message-identity'
import {
  applyRuntimeSessionEvents,
  applyRuntimeSessionEventsWithChanges,
  attachRuntimeSessionArtifacts,
  type RuntimeSessionScope
} from './runtime-session-projection'

const prompt = (id = 'prompt-1', timestamp = 1): PersistedChatMessage => ({
  id,
  role: 'user',
  content: 'Do the work',
  status: 'complete',
  eventIds: [],
  createdAt: timestamp,
  updatedAt: timestamp
})

const fixture = (): { session: PersistedChatSession; scope: RuntimeSessionScope } => {
  const message = prompt()
  const conversationGraph = createLinearConversationGraph({
    sessionId: 'session-1',
    messages: [message],
    frameworkId: 'claude-code',
    createdAt: 1,
    updatedAt: 1
  })
  const scope = {
    promptMessageId: message.id,
    agentFrameId: conversationGraph.rootFrameId,
    messageBranchId: conversationGraph.branches[0].id,
    runtimeSegmentId: conversationGraph.runtimeSegments[0].id
  }
  return {
    scope,
    session: {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Session',
      cwd: '/workspace',
      status: 'running',
      permissionProfile: 'ask',
      messages: [message],
      conversationGraph,
      activeRun: { promptMessageId: message.id, startedAt: 1 },
      createdAt: 1,
      updatedAt: 1
    }
  }
}

describe('runtime Session business changes', () => {
  it('persists confirmed steering once on the current prompt branch', () => {
    const { session, scope } = fixture()
    const steer = event('message', {
      id: 'steering-event',
      timestamp: 2,
      messageId: 'steering-message',
      promptMessageId: scope.promptMessageId,
      role: 'user',
      text: 'Change the analysis',
      parts: [{ type: 'text', text: 'Change the analysis' }],
      steering: true
    })
    const result = applyRuntimeSessionEvents(session, scope, [
      { ...steer, id: 'stale-event', messageId: 'stale-message', promptMessageId: 'previous' },
      steer,
      { ...steer, id: 'repeated-event' }
    ])
    expect(result.messages).toMatchObject([
      { id: scope.promptMessageId },
      {
        id: steer.messageId,
        role: 'user',
        responseToMessageId: scope.promptMessageId,
        content: steer.text,
        parts: steer.parts,
        eventIds: [steer.id]
      }
    ])
    expect(result.activeRun).toEqual(session.activeRun)
    expect(result.conversationGraph!.branches[0].headMessageId).toBe(steer.messageId)
  })

  it('persists an attachment-only accepted steering event with its exact version', () => {
    const { session, scope } = fixture()
    const upload = {
      id: 'upload-1',
      versionId: 'version-1',
      sessionId: session.id,
      name: 'next.txt',
      originalName: 'next.txt',
      size: 3
    }
    const steer = event('message', {
      id: 'steer-event',
      timestamp: 2,
      messageId: 'steer-message',
      promptMessageId: scope.promptMessageId,
      role: 'user',
      text: '',
      steering: true,
      uploads: [upload]
    })
    const result = applyRuntimeSessionEvents(session, scope, [
      steer,
      { ...steer, id: 'retry-event' }
    ])
    expect(result.messages.filter((message) => message.id === 'steer-message')).toEqual([
      expect.objectContaining({ content: '', uploads: [upload] })
    ])
    expect(result.conversationGraph!.branches[0].headMessageId).toBe('steer-message')
    const restored = sanitizeSession(JSON.parse(JSON.stringify(result)))!
    const replay = buildSessionHistoryReplay(
      restored.messages,
      { target: 'opencode' },
      session.projectId
    )!
    expect(replay.historyAttachments).toHaveLength(1)
    expect(parseUploadVersionReference(replay.historyAttachments[0]!.path)).toEqual({
      projectId: session.projectId,
      sessionId: session.id,
      fileId: upload.id,
      versionId: upload.versionId
    })
  })

  it('collects accepted original text events with canonical identities across messages and batches', () => {
    const initial = fixture()
    const first = event('message', {
      id: 'first',
      timestamp: 2,
      role: 'assistant',
      messageId: 'stream-a',
      text: 'First '
    })
    const previous = applyRuntimeSessionEvents(initial.session, initial.scope, [first])
    const before = structuredClone(previous)
    freezeDeep(previous)
    const next = event('message', {
      id: 'next',
      timestamp: 3,
      role: 'assistant',
      messageId: 'stream-a',
      text: 'answer'
    })
    const other = event('message', {
      id: 'other',
      timestamp: 4,
      role: 'assistant',
      messageId: 'stream-b',
      text: 'Second answer'
    })
    const events = [
      first,
      next,
      next,
      { ...next, id: 'foreign', sessionId: 'another-session', text: 'ignored' },
      {
        ...next,
        id: 'stale-scope',
        terminalScope: {
          ...initial.scope,
          runtimeSegmentId: 'another-segment',
          projectId: initial.session.projectId,
          executionId: 'execution',
          startedAt: 1
        }
      },
      other
    ]
    const result = applyRuntimeSessionEventsWithChanges(previous, initial.scope, events)
    expect(result.changes?.textEvents).toEqual(
      [next, other].map((item) => ({
        messageId: createRuntimeAgentMessageId(
          previous.id,
          item.messageId!,
          initial.scope.promptMessageId
        ),
        eventId: item.id,
        text: item.text,
        timestamp: item.timestamp
      }))
    )
    expect(result.changes?.messages.map(({ content }) => content)).toEqual([
      'First answer',
      'Second answer'
    ])
    expect(result.session).toEqual(applyRuntimeSessionEvents(previous, initial.scope, events))
    expect(previous).toEqual(before)
  })

  it.each(['cancelled', 'end_turn'] as const)(
    'does not collect text rejected after %s',
    (outcome) => {
      const initial = fixture()
      const previous = applyRuntimeSessionEvents(initial.session, initial.scope, [
        event('message', {
          id: 'answer',
          timestamp: 2,
          role: 'assistant',
          messageId: 'stream',
          text: 'Answer'
        }),
        event('stop', { id: 'stop', timestamp: 4, text: outcome })
      ])
      const result = applyRuntimeSessionEventsWithChanges(previous, initial.scope, [
        event('message', {
          id: 'late',
          timestamp: outcome === 'cancelled' ? 5 : 3,
          role: 'assistant',
          messageId: 'stream',
          text: 'ignored'
        })
      ])
      expect(result.changes?.textEvents).toBeUndefined()
      expect(result.changes?.messages).toEqual([])
      expect(result.session.messages.at(-1)?.content).toBe('Answer')
    }
  )

  it('withdraws all text events for a message whose Claude refusal normalization rewrites content', () => {
    const initial = fixture()
    initial.session.agentFrameworkId = 'claude-code'
    const events = [
      event('message', {
        id: 'prefix',
        timestamp: 2,
        role: 'assistant',
        messageId: 'refusal',
        text: 'API Error: '
      }),
      event('message', {
        id: 'refusal',
        timestamp: 3,
        role: 'assistant',
        messageId: 'refusal',
        text: 'Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).'
      }),
      event('message', {
        id: 'suffix',
        timestamp: 4,
        role: 'assistant',
        messageId: 'refusal',
        text: ' More details.'
      }),
      event('message', {
        id: 'safe',
        timestamp: 5,
        role: 'assistant',
        messageId: 'safe',
        text: 'Ordinary text'
      })
    ]
    const result = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, events)
    expect(result.changes?.textEvents?.map(({ eventId }) => eventId)).toEqual(['safe'])
    expect(result.changes?.messages[0].content).toBe(
      'The selected model declined to complete this response under its safety policy. More details.'
    )
    expect(result.session).toEqual(
      applyRuntimeSessionEvents(initial.session, initial.scope, events)
    )
    const previous = applyRuntimeSessionEvents(initial.session, initial.scope, events.slice(0, 1))
    const continuation = applyRuntimeSessionEventsWithChanges(
      previous,
      initial.scope,
      events.slice(1, 3)
    )
    expect(continuation.changes?.textEvents).toBeUndefined()
    expect(continuation.changes?.messages[0].content).toBe(result.changes?.messages[0].content)
  })

  it('keeps image messages on complete-record fallback within a batch and across saves', () => {
    const initial = fixture()
    const events = [
      event('message', {
        id: 'text',
        timestamp: 2,
        role: 'assistant',
        messageId: 'image-stream',
        text: 'Before '
      }),
      event('message', {
        id: 'image',
        timestamp: 3,
        role: 'assistant',
        messageId: 'image-stream',
        text: '',
        raw: {
          update: { content: { type: 'image', mimeType: 'image/png', data: 'YQ==', byteLength: 1 } }
        }
      }),
      event('message', {
        id: 'after',
        timestamp: 4,
        role: 'assistant',
        messageId: 'image-stream',
        text: 'after'
      })
    ]
    const result = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, events)
    expect(result.changes?.textEvents).toBeUndefined()
    expect(result.changes?.messages[0].content).toBe('Before after')
    expect(result.changes?.messages[0].images).toHaveLength(1)
    expect(result.session).toEqual(
      applyRuntimeSessionEvents(initial.session, initial.scope, events)
    )
    const continuation = applyRuntimeSessionEventsWithChanges(result.session, initial.scope, [
      event('message', {
        id: 'later',
        timestamp: 5,
        role: 'assistant',
        messageId: 'image-stream',
        text: ' later'
      })
    ])
    expect(continuation.changes?.textEvents).toBeUndefined()
    expect(continuation.changes?.messages[0].content).toBe('Before after later')
  })

  it('collects final entity after-images and group/branch effects without historical entities', () => {
    const initial = fixtureWithHistory()
    const before = structuredClone(initial.session)
    freezeDeep(initial.session)
    const events = [
      event('tool', {
        id: 'group-event',
        timestamp: 7,
        toolCallId: 'new-group',
        providerToolName: 'mcp__open-science-activity__begin_activity_group',
        rawInput: { title: 'Current work' }
      }),
      event('tool', {
        id: 'tool-start',
        timestamp: 8,
        toolCallId: 'new-tool',
        status: 'in_progress',
        rawInput: { command: 'echo test' }
      }),
      event('tool', {
        id: 'tool-result',
        timestamp: 9,
        toolCallId: 'new-tool',
        status: 'completed',
        rawOutput: { text: 'result' }
      }),
      event('message', {
        id: 'first-chunk',
        timestamp: 10,
        messageId: 'new-stream',
        role: 'assistant',
        text: 'First '
      }),
      event('message', {
        id: 'second-chunk',
        timestamp: 11,
        messageId: 'new-stream',
        role: 'assistant',
        text: 'answer'
      })
    ]
    const result = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, events)
    expect(initial.session).toEqual(before)
    expect(result.session).toEqual(
      applyRuntimeSessionEvents(initial.session, initial.scope, events)
    )
    expect(result.changes?.messages).toHaveLength(1)
    expect(result.changes?.messages[0]).toMatchObject({
      content: 'First answer',
      eventIds: ['first-chunk', 'second-chunk']
    })
    expect(result.changes?.activities).toHaveLength(1)
    expect(result.changes?.activities[0]).toMatchObject({
      id: 'new-tool',
      status: 'completed',
      rawOutput: { text: 'result' }
    })
    expect(result.changes?.activityGroups).toHaveLength(1)
    expect(result.changes?.activityGroups[0]).toMatchObject({
      id: 'new-group',
      activityIds: ['new-tool'],
      completedAt: 10
    })
    expect(result.changes?.branches).toHaveLength(1)
    expect(result.changes?.branches[0].headMessageId).toBe(result.changes?.messages[0].id)
    const replay = <T extends { id: string }>(previous: readonly T[], after: readonly T[]): T[] => {
      const byId = new Map(previous.map((item) => [item.id, item]))
      for (const item of after) byId.set(item.id, item)
      return [...byId.values()]
    }
    const graph = initial.session.conversationGraph!
    expect({
      ...graph,
      messages: replay(graph.messages, result.changes!.messages),
      activities: replay(graph.activities, result.changes!.activities),
      activityGroups: replay(graph.activityGroups, result.changes!.activityGroups),
      branches: replay(graph.branches, result.changes!.branches)
    }).toEqual(result.session.conversationGraph)
  })

  it('captures a group closure even when the triggering message event is a duplicate', () => {
    const initial = fixture()
    const answer = event('message', {
      id: 'answer',
      timestamp: 2,
      role: 'assistant',
      text: 'Answer'
    })
    const session = applyRuntimeSessionEvents(initial.session, initial.scope, [
      answer,
      event('tool', {
        id: 'group-event',
        timestamp: 3,
        toolCallId: 'group',
        providerToolName: 'mcp__open-science-activity__begin_activity_group',
        rawInput: { title: 'Work' }
      }),
      event('tool', { id: 'tool-event', timestamp: 4, toolCallId: 'tool', status: 'in_progress' })
    ])
    const result = applyRuntimeSessionEventsWithChanges(session, initial.scope, [answer])
    expect(result.changes?.messages).toEqual([])
    expect(result.changes?.activities).toEqual([])
    expect(result.changes?.branches).toEqual([])
    expect(result.changes?.activityGroups).toEqual(result.session.conversationGraph!.activityGroups)
    expect(result.changes?.activityGroups[0].completedAt).toBe(2)
  })

  it('does not infer entity changes from ignored event identities', () => {
    const initial = fixture()
    const result = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, [
      event('message', { id: 'empty', timestamp: 2, role: 'assistant', text: '' }),
      {
        ...event('tool', { id: 'foreign', timestamp: 3, toolCallId: 'foreign-tool' }),
        sessionId: 'another-session'
      }
    ])
    expect(result.changes).toEqual({
      messages: [],
      activities: [],
      activityGroups: [],
      branches: []
    })
    expect(result.session.conversationGraph).toEqual(initial.session.conversationGraph)
    expect(result.session.messages).toEqual(initial.session.messages)
    expect(result.session.updatedAt).toBe(initial.session.updatedAt)
  })

  it.each(['stop', 'error'] as const)('falls back for a batch containing %s', (kind) => {
    const initial = fixture()
    const result = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, [
      event('message', { id: 'answer', timestamp: 2, role: 'assistant', text: 'Answer' }),
      event(kind, { id: 'terminal', timestamp: 3 })
    ])
    expect(result.changes).toBeUndefined()
    expect(result.session.activeRun).toBeUndefined()
  })

  it('falls back for artifact attachment and unsupported runtime metadata events', () => {
    const initial = fixture()
    const artifact = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, [
      event('artifact', {
        id: 'artifact-event',
        timestamp: 2,
        runId: 'run',
        artifactClaimId: 'claim',
        artifacts: []
      })
    ])
    expect(artifact.changes).toBeUndefined()
    expect(artifact.session.messages.at(-1)?.eventIds).toContain('artifact-event')
    const metadata = applyRuntimeSessionEventsWithChanges(initial.session, initial.scope, [
      event('system', { id: 'system-event', timestamp: 3, text: 'Runtime update' })
    ])
    expect(metadata.changes).toBeUndefined()
    expect(metadata.session.updatedAt).toBe(3)
  })
})

const event = <Kind extends AcpRuntimeEvent['kind']>(
  kind: Kind,
  fields: Omit<Extract<AcpRuntimeEvent, { kind: Kind }>, 'kind' | 'level' | 'sessionId'>
): Extract<AcpRuntimeEvent, { kind: Kind }> =>
  ({ kind, level: 'info', sessionId: 'session-1', ...fields }) as Extract<
    AcpRuntimeEvent,
    { kind: Kind }
  >

const freezeDeep = (value: unknown): void => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return
  for (const child of Object.values(value)) freezeDeep(child)
  Object.freeze(value)
}

const fixtureWithHistory = (): ReturnType<typeof fixture> => {
  const original = fixture()
  const session = applyRuntimeSessionEvents(original.session, original.scope, [
    event('tool', {
      id: 'old-group-start',
      timestamp: 2,
      toolCallId: 'old-group',
      providerToolName: 'mcp__open-science-activity__begin_activity_group',
      rawInput: { title: 'Earlier work' }
    }),
    event('tool', {
      id: 'old-tool-start',
      timestamp: 3,
      toolCallId: 'old-tool',
      status: 'in_progress',
      rawOutput: { nested: { history: 'Earlier tool output'.repeat(1000) } }
    }),
    event('message', {
      id: 'old-answer',
      timestamp: 4,
      role: 'assistant',
      text: 'Earlier answer'.repeat(1000)
    }),
    event('stop', { id: 'old-stop', timestamp: 5 })
  ])
  const graph = session.conversationGraph!
  const branch = graph.branches[0]
  const nextPrompt = {
    ...prompt('prompt-2', 6),
    agentFrameId: original.scope.agentFrameId,
    introducedOnBranchId: original.scope.messageBranchId,
    runtimeSegmentId: original.scope.runtimeSegmentId,
    parentMessageId: branch.headMessageId,
    revisionRootMessageId: 'prompt-2'
  }
  graph.messages.push(nextPrompt)
  branch.headMessageId = nextPrompt.id
  session.messages = resolveActiveConversationMessages(graph)
  session.activeRun = { promptMessageId: nextPrompt.id, startedAt: 6 }
  session.status = 'running'
  return { session, scope: { ...original.scope, promptMessageId: nextPrompt.id } }
}

describe('runtime Session structural sharing', () => {
  it('isolates current groups, tools and terminal writes while retaining historical nodes', () => {
    const initial = fixtureWithHistory()
    const input = applyRuntimeSessionEvents(initial.session, initial.scope, [
      event('message', {
        id: 'current-answer',
        messageId: 'current-stream',
        timestamp: 7,
        role: 'assistant',
        text: 'Partial'
      }),
      event('tool', {
        id: 'current-group-start',
        timestamp: 8,
        toolCallId: 'current-group',
        providerToolName: 'mcp__open-science-activity__begin_activity_group',
        rawInput: { title: 'Current work' }
      }),
      event('tool', {
        id: 'current-tool-start',
        timestamp: 9,
        toolCallId: 'current-tool',
        status: 'in_progress',
        rawInput: { nested: { argument: 'unchanged' } }
      })
    ])
    const graph = input.conversationGraph!
    // Terminal handling intentionally includes earlier Runtime Segments of this same prompt.
    const response = graph.messages.at(-1)!
    response.runtimeSegmentId = 'earlier-runtime-segment'
    graph.runtimeSegments.push({ ...graph.runtimeSegments[0], id: response.runtimeSegmentId })
    const before = structuredClone(input)
    freezeDeep(input)
    const result = applyRuntimeSessionEvents(input, initial.scope, [
      event('tool', {
        id: 'new-tool-start',
        timestamp: 10,
        toolCallId: 'new-tool',
        status: 'in_progress'
      }),
      event('message', {
        id: 'current-answer-2',
        messageId: 'current-stream',
        timestamp: 11,
        role: 'assistant',
        text: ' answer'
      }),
      event('stop', {
        id: 'current-stop',
        timestamp: 12,
        turnUsage: { inputTokens: 2, cacheTokens: 0, outputTokens: 3, turnCount: 1 }
      })
    ])
    expect(input).toEqual(before)
    const projected = result.conversationGraph!
    expect(projected.messages.slice(0, 2)).toEqual(graph.messages.slice(0, 2))
    for (let index = 0; index < 2; index++) {
      expect(projected.messages[index]).toBe(graph.messages[index])
    }
    expect(projected.activities[0]).toBe(graph.activities[0])
    expect(projected.activityGroups[0]).toBe(graph.activityGroups[0])
    expect(projected.frames[0]).toBe(graph.frames[0])
    expect(projected.runtimeSegments[0]).toBe(graph.runtimeSegments[0])
    expect(projected.messages.at(-1)).toMatchObject({
      content: 'Partial answer',
      status: 'complete',
      runtimeSegmentId: 'earlier-runtime-segment',
      turnUsage: { inputTokens: 2, outputTokens: 3 }
    })
    expect(projected.messages.find(({ id }) => id === initial.scope.promptMessageId)).toMatchObject(
      {
        turnOutcome: { kind: 'completed', settledAt: 12 }
      }
    )
    expect(projected.activityGroups[1]).toMatchObject({
      activityIds: ['current-tool', 'new-tool'],
      completedAt: 11
    })
    expect(projected.activities.slice(1).map(({ status }) => status)).toEqual([
      'completed',
      'completed'
    ])
  })

  it('preserves existing cross-prompt tool ID attribution without mutating history inputs', () => {
    const { session, scope } = fixtureWithHistory()
    const before = structuredClone(session)
    freezeDeep(session)
    const result = applyRuntimeSessionEvents(session, scope, [
      event('tool', {
        id: 'late-old-tool',
        timestamp: 7,
        toolCallId: 'old-tool',
        rawOutput: { nested: { history: 'Late output' } }
      })
    ])
    expect(session).toEqual(before)
    expect(result.conversationGraph!.activities[0]).toMatchObject({
      id: 'old-tool',
      promptMessageId: 'prompt-1',
      rawOutput: { nested: { history: 'Late output' } },
      eventIds: ['old-tool-start', 'late-old-tool']
    })
    expect(result.conversationGraph!.messages[0]).toBe(session.conversationGraph!.messages[0])
    expect(result.conversationGraph!.activityGroups[0]).toBe(
      session.conversationGraph!.activityGroups[0]
    )
  })

  it('isolates artifact-only creation and an existing owner while sharing historical content', () => {
    const { session, scope } = fixtureWithHistory()
    const before = structuredClone(session)
    freezeDeep(session)
    const input = {
      eventId: 'artifact-event',
      runId: 'artifact-run',
      timestamp: 7,
      artifacts: [
        {
          id: 'artifact-version',
          projectId: session.projectId,
          sessionId: session.id,
          name: 'result.csv',
          path: '/managed/result.csv',
          fileUrl: 'file:///managed/result.csv',
          size: 3,
          mtimeMs: 7,
          isPublished: true
        }
      ]
    }
    const first = attachRuntimeSessionArtifacts(session, scope, input)
    expect(session).toEqual(before)
    expect(first.session.conversationGraph!.messages[0]).toBe(
      session.conversationGraph!.messages[0]
    )
    expect(first.session.conversationGraph!.branches[0].headMessageId).toBe(first.messageId)
    const firstBefore = structuredClone(first.session)
    freezeDeep(first.session)
    const second = attachRuntimeSessionArtifacts(first.session, scope, {
      ...input,
      messageId: first.messageId,
      eventId: 'artifact-update',
      timestamp: 8,
      artifacts: [{ ...input.artifacts[0], size: 9 }]
    })
    expect(first.session).toEqual(firstBefore)
    expect(second.messageId).toBe(first.messageId)
    expect(second.session.artifacts?.[0].size).toBe(9)
    expect(second.session.conversationGraph!.messages.at(-1)?.eventIds).toEqual([
      'artifact-event',
      'artifact-update'
    ])
    expect(second.session.conversationGraph!.activities[0]).toBe(
      session.conversationGraph!.activities[0]
    )
  })
})

describe('runtime Session projection', () => {
  it('requires a new message only after a lost Notebook authority cancels the resumed turn', () => {
    const { session, scope } = fixture()
    const result = applyRuntimeSessionEvents(session, scope, [
      event('message', {
        id: 'partial-cold-response',
        timestamp: 2,
        messageId: 'cold-response',
        role: 'assistant',
        text: 'Partial response'
      }),
      event('tool', {
        id: 'cold-tool',
        timestamp: 3,
        toolCallId: 'cold-tool',
        title: 'Notebook',
        status: 'in_progress'
      }),
      event('stop', {
        id: 'cold-notebook-resume',
        timestamp: 4,
        text: 'cancelled',
        interruptionCause: 'notebook-authority-lost'
      })
    ])
    expect(result.resumeRecovery).toEqual({
      kind: 'resume-required',
      cause: 'notebook-authority-lost',
      promptMessageId: scope.promptMessageId
    })
    expect(result.messages[0].turnOutcome).toMatchObject({
      kind: 'interrupted',
      cause: 'notebook-authority-lost',
      recovery: 'resume'
    })
    expect(result.messages[1]).toMatchObject({ status: 'error', failedAt: 4 })
    expect(result.activities?.[0]).toMatchObject({ status: 'failed', updatedAt: 4 })

    const late = applyRuntimeSessionEvents(result, scope, [
      event('thought', { id: 'late-cold-thought', timestamp: 5, text: 'late thought' }),
      event('message', {
        id: 'late-cold-response',
        timestamp: 6,
        messageId: 'late-cold-response',
        role: 'assistant',
        text: 'must not revive the interrupted turn'
      })
    ])
    expect(late.messages).toHaveLength(2)
    expect(late.messages[1].content).toBe('Partial response')
    expect(late.activities).toHaveLength(1)
  })

  it('projects an unexpected ACP close as a resumable, non-reportable interruption without provider wording', () => {
    const { session, scope } = fixture()
    const result = applyRuntimeSessionEvents(session, scope, [
      event('message', {
        id: 'partial',
        timestamp: 2,
        messageId: 'output',
        role: 'assistant',
        text: 'Partial output'
      }),
      event('tool', {
        id: 'tool',
        timestamp: 3,
        toolCallId: 'open-tool',
        title: 'Tool',
        status: 'in_progress'
      }),
      event('error', {
        id: 'close',
        timestamp: 4,
        text: 'ACP connection closed',
        failure: { category: 'session', diagnostics: {} },
        interruptionCause: 'connection-lost'
      })
    ])
    expect(result.activeRun).toBeUndefined()
    expect(result.resumeRecovery).toEqual({
      kind: 'resume-required',
      cause: 'connection-lost',
      promptMessageId: scope.promptMessageId
    })
    expect(result.failure?.category).toBe('session')
    expect(result.messages.find(({ id }) => id === scope.promptMessageId)?.interrupted).toBe(true)
    expect(result.activities?.[0].status).toBe('failed')
  })

  it.each([
    ['The attached image is invalid.', 'input'],
    ['unknown app invariant failed', 'internal']
  ])('carries the Main-authored classification for %s unchanged', (text, reportable) => {
    const { session, scope } = fixture()
    const result = applyRuntimeSessionEvents(session, scope, [
      event('error', {
        id: 'main-error',
        timestamp: 2,
        text,
        failure: classifyFailure({ origin: 'operation', text })
      })
    ])
    expect(result.failure?.category).toBe(reportable)
  })

  it('attributes a post-terminal Artifact cleanup failure without altering a newer active run', () => {
    const { session, scope } = fixture()
    const stopped = applyRuntimeSessionEvents(session, scope, [
      event('stop', { id: 'stop', timestamp: 2, text: 'end_turn' })
    ])
    const cleanup = event('error', {
      id: 'cleanup',
      timestamp: 3,
      text: 'cleanup failed',
      artifactFailure: true
    })
    expect(applyRuntimeSessionEvents(stopped, scope, [cleanup]).error).toBe('cleanup failed')
    const newer = {
      ...stopped,
      status: 'running' as const,
      activeRun: { promptMessageId: 'new-prompt', startedAt: 3 }
    }
    const projected = applyRuntimeSessionEvents(newer, scope, [cleanup])
    expect(projected.activeRun).toEqual(newer.activeRun)
    expect(projected.status).toBe('running')
  })

  it('rejects a delayed live release for an older execution of the same prompt', () => {
    const { session, scope } = fixture()
    session.activeRun!.startedAt = 10
    const result = applyRuntimeSessionEvents(session, scope, [
      event('error', {
        id: 'late',
        timestamp: 20,
        text: 'interrupted',
        interruptionCause: 'terminal-commit-failed',
        terminalCommitFailure: 'storage',
        terminalScope: { ...scope, projectId: session.projectId, executionId: 'old', startedAt: 1 }
      })
    ])
    expect(result.activeRun).toEqual(session.activeRun)
    expect(result.status).toBe('running')
    expect(result.messages[0].interrupted).toBeUndefined()
  })
  it('appends partial chunks by stream, deduplicates events, and separates streams', () => {
    const { session, scope } = fixture()
    const events = [
      event('message', {
        id: 'e1',
        timestamp: 2,
        role: 'assistant',
        messageId: 'stream-a',
        text: 'a'
      }),
      event('message', {
        id: 'e2',
        timestamp: 3,
        role: 'assistant',
        messageId: 'stream-a',
        text: 'b'
      }),
      event('message', {
        id: 'e2',
        timestamp: 3,
        role: 'assistant',
        messageId: 'stream-a',
        text: 'b'
      }),
      event('message', {
        id: 'e3',
        timestamp: 4,
        role: 'assistant',
        messageId: 'stream-a',
        text: 'c'
      }),
      event('message', {
        id: 'e4',
        timestamp: 5,
        role: 'assistant',
        messageId: 'stream-b',
        text: 'other',
        image: { mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
      })
    ]
    const projected = applyRuntimeSessionEvents(session, scope, events)
    expect(projected.messages.slice(1).map(({ content }) => content)).toEqual(['abc', 'other'])
    expect(projected.messages[1].eventIds).toEqual(['e1', 'e2', 'e3'])
    expect(projected.messages[2].images).toEqual([
      { id: 'e4', mimeType: 'image/png', data: 'aGVsbG8=', byteLength: 5 }
    ])
  })

  it('routes events to an inactive branch without changing branch selection', () => {
    const { session, scope } = fixture()
    const originalBranchId = scope.messageBranchId
    const forked = forkEditedConversationMessage(
      session.conversationGraph!,
      scope.promptMessageId,
      'edited-branch',
      2
    )
    session.conversationGraph = activateConversationBranch(forked, originalBranchId)
    const editedPrompt = prompt('edited-prompt', 3)
    editedPrompt.content = 'Edited'
    const branch = session.conversationGraph.branches.find(({ id }) => id === 'edited-branch')!
    session.conversationGraph.messages.push({
      ...editedPrompt,
      agentFrameId: scope.agentFrameId,
      introducedOnBranchId: branch.id,
      parentMessageId: branch.headMessageId,
      runtimeSegmentId: scope.runtimeSegmentId,
      revisionRootMessageId: scope.promptMessageId,
      supersedesMessageId: scope.promptMessageId
    })
    branch.headMessageId = editedPrompt.id
    const offBranchScope = {
      ...scope,
      promptMessageId: editedPrompt.id,
      messageBranchId: branch.id
    }
    const projected = applyRuntimeSessionEvents(session, offBranchScope, [
      event('message', { id: 'off-1', timestamp: 4, role: 'assistant', text: 'hidden' }),
      event('tool', {
        id: 'off-review',
        timestamp: 5,
        toolCallId: 'app-approval:off-branch',
        appOwned: true,
        status: 'completed'
      })
    ])
    expect(projected.conversationGraph!.frames[0].activeBranchId).toBe(originalBranchId)
    expect(projected.messages.some(({ content }) => content === 'hidden')).toBe(false)
    expect(projected.activities?.some(({ id }) => id === 'app-approval:off-branch')).not.toBe(true)
    projected.conversationGraph = activateConversationBranch(
      projected.conversationGraph!,
      branch.id
    )
    const switched = applyRuntimeSessionEvents(projected, offBranchScope, [])
    expect(switched.activities?.find(({ id }) => id === 'app-approval:off-branch')).toMatchObject({
      appOwned: true
    })
    expect(projected.conversationGraph!.messages.some(({ content }) => content === 'hidden')).toBe(
      true
    )
  })

  it.each([false, true])(
    'preserves MCP startup failures across edited prompts (legacy: %s)',
    (legacy) => {
      const { session, scope } = fixture()
      session.agentFrameworkId = 'codex'
      const startup = event('tool', {
        id: 'startup-original',
        timestamp: 2,
        toolCallId: 'mcp_startup.open-science-library',
        title: 'mcp__open-science-library__startup',
        status: 'failed'
      })
      const original = applyRuntimeSessionEvents(session, scope, [startup])
      if (legacy) original.conversationGraph!.activities[0].id = startup.toolCallId!
      const graph = forkEditedConversationMessage(
        original.conversationGraph!,
        scope.promptMessageId,
        'retry-branch',
        3
      )
      const branch = graph.branches.find(({ id }) => id === 'retry-branch')!
      graph.messages.push({
        ...prompt('retry-prompt', 3),
        agentFrameId: scope.agentFrameId,
        introducedOnBranchId: branch.id,
        parentMessageId: branch.headMessageId,
        runtimeSegmentId: scope.runtimeSegmentId,
        revisionRootMessageId: scope.promptMessageId,
        supersedesMessageId: scope.promptMessageId
      })
      branch.headMessageId = 'retry-prompt'
      const retryScope = {
        ...scope,
        promptMessageId: 'retry-prompt',
        messageBranchId: branch.id
      }
      const retried = { ...original, conversationGraph: graph }
      const retryEvent = { ...startup, id: 'startup-retry', timestamp: 4 }
      const result = applyRuntimeSessionEvents(retried, retryScope, [retryEvent])

      const activities = result.conversationGraph!.activities
      expect(activities).toHaveLength(2)
      expect(new Set(activities.map(({ id }) => id)).size).toBe(2)
      expect(activities.map(({ promptMessageId }) => promptMessageId)).toEqual([
        scope.promptMessageId,
        'retry-prompt'
      ])
      expect(result.activities).toHaveLength(1)
      expect(result.activities![0].eventIds).toEqual(['startup-retry'])
      expect(
        applyRuntimeSessionEvents(result, retryScope, [retryEvent]).conversationGraph!.activities
      ).toEqual(activities)
    }
  )

  it('separates MCP startup failures on continuation branches retaining the same prompt', () => {
    const { session, scope } = fixture()
    const startup = event('tool', {
      id: 'startup-original',
      timestamp: 2,
      toolCallId: 'mcp_startup.example',
      status: 'failed'
    })
    const original = applyRuntimeSessionEvents(session, scope, [
      startup,
      event('tool', {
        id: 'question',
        timestamp: 3,
        toolCallId: 'question-tool',
        status: 'completed'
      })
    ])
    const graph = forkConversationAfterActivity(
      original.conversationGraph!,
      scope.promptMessageId,
      'question-tool',
      'continuation-branch',
      4
    )
    const retryScope = { ...scope, messageBranchId: 'continuation-branch' }
    const retry = { ...startup, id: 'startup-retry', timestamp: 5 }
    const result = applyRuntimeSessionEvents(
      { ...original, conversationGraph: graph },
      retryScope,
      [retry]
    )
    const activities = result.conversationGraph!.activities
    expect(activities).toHaveLength(3)
    expect(new Set(activities.map(({ id }) => id)).size).toBe(3)
    expect(activities[0].eventIds).toEqual([startup.id])
    expect(activities[2]).toMatchObject({
      promptMessageId: scope.promptMessageId,
      messageBranchId: retryScope.messageBranchId,
      eventIds: [retry.id]
    })
    expect(
      applyRuntimeSessionEvents(result, retryScope, [retry]).conversationGraph!.activities
    ).toEqual(activities)
  })

  it('replays and updates legacy MCP startup records without duplicating their evidence', () => {
    const { session, scope } = fixture()
    const startup = event('tool', {
      id: 'startup',
      timestamp: 2,
      toolCallId: 'mcp_startup.example',
      status: 'failed'
    })
    const original = applyRuntimeSessionEvents(session, scope, [startup])
    original.conversationGraph!.activities[0].id = startup.toolCallId!
    const restored = JSON.parse(JSON.stringify(original)) as PersistedChatSession
    const replayed = applyRuntimeSessionEvents(restored, scope, [startup])
    expect(replayed.conversationGraph!.activities).toEqual(original.conversationGraph!.activities)
    const updated = applyRuntimeSessionEvents(replayed, scope, [
      { ...startup, id: 'startup-detail', timestamp: 3, rawOutput: 'Connection refused' }
    ])
    expect(updated.conversationGraph!.activities).toHaveLength(1)
    expect(updated.conversationGraph!.activities[0]).toMatchObject({
      id: startup.toolCallId,
      eventIds: ['startup', 'startup-detail'],
      rawOutput: 'Connection refused'
    })
  })

  it('preserves tool metadata, elicitation, and activity group membership', () => {
    const { session, scope } = fixture()
    const projected = applyRuntimeSessionEvents(session, scope, [
      event('tool', {
        id: 'group-start',
        timestamp: 2,
        toolCallId: 'group-1',
        providerToolName: 'mcp__open-science-activity__begin_activity_group',
        rawInput: { title: 'Research phase' }
      }),
      event('tool', {
        id: 'tool-start',
        timestamp: 3,
        toolCallId: 'tool-1',
        title: 'Ask',
        status: 'in_progress',
        providerToolName: 'ask_user',
        rawInput: { question: '?' },
        toolLocations: [{ path: '/tmp/a', line: 4 }],
        elicitation: {
          state: 'pending',
          message: 'Choose an approach',
          fields: [],
          durable: {
            kind: 'agent-user-choice',
            requestId: 'request-1',
            promptMessageId: scope.promptMessageId
          }
        }
      }),
      event('tool', {
        id: 'tool-end',
        timestamp: 4,
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: { answer: 'yes' }
      }),
      event('compaction', {
        id: 'compact',
        timestamp: 4.5,
        toolCallId: 'compaction-tool',
        title: 'Compact context',
        status: 'completed'
      }),
      event('message', { id: 'answer', timestamp: 5, role: 'assistant', text: 'Done' })
    ])
    expect(projected.activities?.[0]).toMatchObject({
      id: 'tool-1',
      status: 'completed',
      activityGroupId: 'group-1',
      rawInput: { question: '?' },
      rawOutput: { answer: 'yes' }
    })
    expect(projected.activities?.[0].elicitation?.state).toBe('pending')
    expect(projected.activities?.[1]).toMatchObject({
      id: 'compaction-tool',
      status: 'completed',
      providerToolName: 'ContextCompaction',
      toolKind: 'other'
    })
    expect(projected.activityGroups?.[0]).toMatchObject({
      id: 'group-1',
      activityIds: ['tool-1'],
      completedAt: 4.5
    })
  })

  it('synthesizes an artifact-only owner and records terminal usage on it', () => {
    const { session, scope } = fixture()
    const artifact: ArtifactFile = {
      id: 'version-1',
      versionId: 'version-1',
      projectId: 'project-1',
      sessionId: session.id,
      name: 'result.csv',
      path: '/managed/result.csv',
      fileUrl: 'file:///managed/result.csv',
      size: 3,
      mtimeMs: 10,
      isPublished: true,
      artifactId: 'artifact-1',
      versionNumber: 2,
      checksum: 'sha256-value',
      createdAt: '1970-01-01T00:00:01.000Z'
    }
    const attached = attachRuntimeSessionArtifacts(session, scope, {
      eventId: 'artifact-1',
      runId: 'run-1',
      artifacts: [artifact],
      timestamp: 2
    })
    const projected = applyRuntimeSessionEvents(attached.session, scope, [
      event('stop', {
        id: 'stop-1',
        timestamp: 3,
        turnUsage: { inputTokens: 2, cacheTokens: 0, outputTokens: 3, turnCount: 1 }
      })
    ])
    expect(projected.messages[1]).toMatchObject({
      id: attached.messageId,
      artifactIds: ['version-1'],
      turnUsage: { inputTokens: 2, cacheTokens: 0, outputTokens: 3 }
    })
    expect(projected.artifacts?.[0]).toEqual({
      id: 'version-1',
      kind: 'managed-file',
      path: '/managed/result.csv',
      fileUrl: 'file:///managed/result.csv',
      name: 'result.csv',
      mimeType: undefined,
      size: 3,
      createdAt: 1_000,
      mtimeMs: 10,
      artifactId: 'artifact-1',
      versionId: 'version-1',
      versionNumber: 2,
      sha256: 'sha256-value'
    })
    const replay = attachRuntimeSessionArtifacts(attached.session, scope, {
      eventId: 'artifact-1',
      runId: 'run-1',
      artifacts: [artifact],
      timestamp: 9
    })
    expect(replay.session.filesRevision).toBe(attached.session.filesRevision)
    const changed = attachRuntimeSessionArtifacts(attached.session, scope, {
      eventId: 'artifact-2',
      runId: 'run-1',
      artifacts: [{ ...artifact, checksum: 'changed' }],
      timestamp: 10
    })
    expect(changed.session.filesRevision).toBe((attached.session.filesRevision ?? 0) + 1)
  })

  it('rejects an explicitly incompatible Artifact owner', () => {
    const { session, scope } = fixture()
    expect(() =>
      attachRuntimeSessionArtifacts(session, scope, {
        messageId: 'missing-owner',
        eventId: 'artifact',
        runId: 'run',
        artifacts: [],
        timestamp: 2
      })
    ).toThrow('outside the supplied Session scope')
  })

  it('adds image identities, enforces per-message limits, and normalizes Claude refusals', () => {
    const { session, scope } = fixture()
    session.agentFrameworkId = 'claude-code'
    const events: AcpRuntimeEvent[] = Array.from(
      { length: MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE + 1 },
      (_, index) =>
        event('message', {
          id: `image-${index}`,
          timestamp: index + 2,
          role: 'assistant',
          messageId: 'image-stream',
          text:
            index === 0
              ? 'API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).'
              : '',
          image: { mimeType: 'image/png', data: 'YQ==', byteLength: 1 }
        })
    )
    const projected = applyRuntimeSessionEvents(session, scope, events)
    expect(projected.messages[1].images).toHaveLength(MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE)
    expect(projected.messages[1].images?.[0].id).toBe('image-0')
    expect(projected.messages[1].content).toContain('selected model declined')
  })

  it('keeps pending elicitation waiting and does not clear an unrelated active run', () => {
    const { session, scope } = fixture()
    const waiting = applyRuntimeSessionEvents(session, scope, [
      event('tool', {
        id: 'question',
        timestamp: 2,
        toolCallId: 'question-tool',
        status: 'in_progress',
        elicitation: {
          state: 'pending',
          message: 'Choose an approach',
          fields: [],
          durable: {
            kind: 'agent-user-choice',
            requestId: 'r',
            promptMessageId: scope.promptMessageId
          }
        }
      }),
      event('stop', { id: 'stop', timestamp: 3 })
    ])
    expect(waiting.status).toBe('waiting-for-user')
    expect(waiting.activeRun).toBeUndefined()

    const unrelated = fixture()
    unrelated.session.activeRun = { promptMessageId: 'different-prompt', startedAt: 8 }
    const late = applyRuntimeSessionEvents(unrelated.session, unrelated.scope, [
      event('stop', { id: 'late-stop', timestamp: 9 })
    ])
    expect(late.activeRun).toEqual({ promptMessageId: 'different-prompt', startedAt: 8 })
    expect(late.status).toBe('running')
  })

  it('does not duplicate a retained-away replay after a successful terminal message', () => {
    const { session, scope } = fixture()
    const completed = applyRuntimeSessionEvents(session, scope, [
      event('message', {
        id: 'chunk',
        timestamp: 2,
        role: 'assistant',
        messageId: 'stream',
        text: 'once'
      }),
      event('stop', { id: 'stop', timestamp: 3 })
    ])
    const withLateSuccess = applyRuntimeSessionEvents(completed, scope, [
      event('message', {
        id: 'late-success',
        timestamp: 4,
        role: 'assistant',
        messageId: 'stream',
        text: ' late'
      })
    ])
    expect(withLateSuccess.conversationGraph!.messages[1]).toMatchObject({
      content: 'once late',
      status: 'complete'
    })
    withLateSuccess.conversationGraph!.messages[1].eventIds = []
    const retainedAwayLateReplay = applyRuntimeSessionEvents(withLateSuccess, scope, [
      event('message', {
        id: 'late-success',
        timestamp: 4,
        role: 'assistant',
        messageId: 'stream',
        text: ' late'
      })
    ])
    expect(retainedAwayLateReplay.conversationGraph!.messages[1].content).toBe('once late')
    completed.conversationGraph!.messages[1].eventIds = []
    const replayed = applyRuntimeSessionEvents(completed, scope, [
      event('message', {
        id: 'chunk',
        timestamp: 2,
        role: 'assistant',
        messageId: 'stream',
        text: 'once'
      })
    ])
    expect(replayed.conversationGraph!.messages[1].content).toBe('once')
    expect(replayed.conversationGraph!.messages[1].status).toBe('complete')
  })

  it('marks cancellation terminal and ignores a duplicate late terminal event', () => {
    const { session, scope } = fixture()
    const streamed = applyRuntimeSessionEvents(session, scope, [
      event('message', { id: 'chunk', timestamp: 2, role: 'assistant', text: 'partial' }),
      event('stop', { id: 'cancel', timestamp: 3, text: 'cancelled' })
    ])
    const replayed = applyRuntimeSessionEvents(streamed, scope, [
      event('stop', { id: 'cancel', timestamp: 3, text: 'cancelled' }),
      event('thought', { id: 'late-thought', timestamp: 4, text: 'private' }),
      event('message', {
        id: 'late-message',
        timestamp: 5,
        role: 'assistant',
        text: 'must not revive the turn'
      })
    ])
    expect(replayed.status).toBe('idle')
    expect(replayed.messages[0]).toMatchObject({ interrupted: true })
    expect(replayed.messages[1]).toMatchObject({ status: 'error', content: 'partial' })
    expect(replayed.messages).toHaveLength(2)
  })
})

describe('Main terminal Turn Outcome attribution', () => {
  it.each(['ordinary', 'hidden', 'application', 'plan-first'] as const)(
    'settles the exact %s anchor',
    (source) => {
      const { session, scope } = fixture()
      for (const message of [session.messages[0], session.conversationGraph!.messages[0]]) {
        if (source === 'hidden') message.turnIntent = 'save-as-skill'
        if (source === 'plan-first') message.turnIntent = 'plan-first'
        if (source === 'application')
          message.attribution = {
            kind: 'application',
            feature: 'background-results',
            purpose: 'agent-result-delivery',
            deliveryKey: 'settlement',
            deliveryIds: ['result']
          }
      }
      const completed = applyRuntimeSessionEvents(session, scope, [
        event('stop', { id: 'done', timestamp: 4, text: 'end_turn' })
      ])
      expect(completed.messages[0].turnOutcome).toEqual({ kind: 'completed', settledAt: 4 })
      expect(completed.conversationGraph?.messages[0].turnOutcome).toEqual(
        completed.messages[0].turnOutcome
      )
      const failed = applyRuntimeSessionEvents(session, scope, [
        event('error', {
          id: 'failure',
          timestamp: 4,
          text: 'Provider rejected',
          failure: { category: 'service' as const, diagnostics: {} }
        })
      ])
      expect(failed.messages[0].turnOutcome).toEqual({
        kind: 'failed',
        settledAt: 4,
        error: 'Provider rejected',
        failure: { category: 'service' as const, diagnostics: {} }
      })
    }
  )

  it.each(['permission', 'plan', 'user-choice'] as const)(
    'does not settle a parked %s turn',
    (wait) => {
      const { session, scope } = fixture()
      session.error = 'Previous failure'
      session.failure = { category: 'internal', diagnostics: {} }
      session.resumeRecovery = {
        kind: 'resume-required',
        cause: 'app-restart',
        promptMessageId: scope.promptMessageId
      }
      if (wait === 'plan')
        session.runtimeContext = {
          version: 1,
          revision: 1,
          plan: {
            artifactId: 'plan',
            artifactVersionId: 'version',
            artifactChecksum: 'a'.repeat(64),
            approval: 'pending',
            originatingPromptMessageId: scope.promptMessageId,
            stepStatuses: {}
          }
        }
      if (wait === 'permission')
        session.runtimeContext = {
          version: 1,
          revision: 1,
          permission: { state: 'pending' } as never
        }
      const events =
        wait === 'user-choice'
          ? [
              event('tool', {
                id: 'question',
                timestamp: 2,
                title: 'Question',
                toolCallId: 'ask',
                status: 'in_progress',
                elicitation: {
                  state: 'pending',
                  durable: {
                    kind: 'agent-user-choice',
                    questions: [{ question: 'Choice?', options: [{ label: 'A' }, { label: 'B' }] }],
                    sequence: 1,
                    askedAt: 2
                  }
                }
              } as never)
            ]
          : []
      const waiting = applyRuntimeSessionEvents(session, scope, [
        ...events,
        event('stop', { id: 'stop', timestamp: 3, text: 'end_turn' })
      ])
      expect(waiting.messages[0].turnOutcome).toBeUndefined()
      expect(waiting.status).toBe(
        wait === 'permission'
          ? 'waiting-permission'
          : wait === 'plan'
            ? 'waiting-plan-approval'
            : 'waiting-for-user'
      )
      expect(waiting.activeRun).toBeUndefined()
      expect(waiting.error).toBeUndefined()
      expect(waiting.failure).toBeUndefined()
      expect(waiting.resumeRecovery).toBeUndefined()
    }
  )

  it('records Artifact publication failure and interrupted causes on the anchored turn', () => {
    const { session, scope } = fixture()
    const attached = attachRuntimeSessionArtifacts(session, scope, {
      eventId: 'artifact-reference',
      runId: 'artifact-run',
      timestamp: 2,
      artifacts: [
        {
          id: 'pending-file',
          projectId: session.projectId,
          sessionId: session.id,
          name: 'result.csv',
          path: '/managed/session/.pending/artifact-run/result.csv',
          fileUrl: 'file:///managed/session/.pending/artifact-run/result.csv',
          size: 3,
          mtimeMs: 2,
          createdAt: '1970-01-01T00:00:00.002Z'
        }
      ]
    })
    const publication = applyRuntimeSessionEvents(attached.session, scope, [
      event('error', {
        id: 'artifacts',
        timestamp: 4,
        text: 'Artifacts failed',
        artifactFailure: true,
        failure: { category: 'service' as const, diagnostics: {} }
      })
    ])
    expect(publication.messages[0].turnOutcome).toMatchObject({
      kind: 'failed',
      recovery: 'retry-artifact-publication',
      failure: { category: 'service' as const, diagnostics: {} }
    })
    const cleanup = applyRuntimeSessionEvents(session, scope, [
      event('error', {
        id: 'cleanup',
        timestamp: 4,
        text: 'Artifact cleanup failed',
        artifactFailure: true
      })
    ])
    expect(cleanup.messages[0].turnOutcome).toMatchObject({ kind: 'failed' })
    expect(cleanup.messages[0].turnOutcome).not.toHaveProperty('recovery')
    for (const cause of ['app-restart', 'connection-lost', 'terminal-commit-failed'] as const) {
      const interrupted = applyRuntimeSessionEvents(session, scope, [
        event('error', {
          id: cause,
          timestamp: 4,
          text: 'Interrupted',
          interruptionCause: cause,
          failure: classifyFailure({ origin: 'session' })
        })
      ])
      expect(interrupted.messages[0].turnOutcome).toMatchObject({
        kind: 'interrupted',
        cause,
        recovery: 'resume',
        failure: { category: 'session', diagnostics: {} }
      })
    }
  })
})

it('retains host provenance in both durable activity projections', () => {
  const { session, scope } = fixture()
  const result = applyRuntimeSessionEvents(session, scope, [
    event('tool', {
      id: 'review-start',
      timestamp: 2,
      toolCallId: 'app-approval:review',
      appOwned: true,
      providerToolName: 'Open-Science',
      title: 'Review code',
      status: 'in_progress'
    }),
    event('tool', {
      id: 'review-end',
      timestamp: 3,
      toolCallId: 'app-approval:review',
      appOwned: true,
      status: 'completed'
    })
  ])
  expect(result.activities?.[0]).toMatchObject({ appOwned: true, status: 'completed' })
  expect(result.conversationGraph?.activities[0]).toMatchObject({
    appOwned: true,
    messageBranchId: scope.messageBranchId
  })
})

it('persists host Web retry metadata without accepting unowned replacements', () => {
  const { session, scope } = fixture()
  const webInvocation = {
    attempt: 2,
    retryOf: 'original',
    configGeneration: 'current',
    retryEligible: true as const
  }
  const result = applyRuntimeSessionEvents(session, scope, [
    event('tool', {
      id: 'web-start',
      timestamp: 2,
      toolCallId: 'retry',
      executionInvocationId: 'retry',
      appOwned: true,
      providerToolName: 'mcp__open_science_web__web_fetch',
      status: 'in_progress',
      webInvocation
    }),
    event('tool', {
      id: 'web-end',
      timestamp: 3,
      toolCallId: 'retry',
      status: 'failed',
      webInvocation: { attempt: 99, configGeneration: 'unowned' }
    })
  ])
  expect(result.activities?.[0].webInvocation).toEqual(webInvocation)
  expect(result.conversationGraph?.activities[0].webInvocation).toEqual(webInvocation)
  expect(result.activities?.[0].webInvocation).not.toBe(webInvocation)
})
