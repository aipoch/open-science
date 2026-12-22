import { describe, expect, it } from 'vitest'

import { createLinearConversationGraph } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import {
  activeDeliveryPath,
  buildAgentResultContinuationPrompt,
  readSavedAgentResultContinuation
} from './continuation'

const prompt = {
  id: 'continuation-1',
  role: 'user' as const,
  status: 'complete',
  content: 'Background result 1',
  agentFrameId: 'frame-1',
  introducedOnBranchId: 'branch-1',
  runtimeSegmentId: 'segment-1',
  attribution: {
    kind: 'application',
    feature: 'background-results',
    purpose: 'agent-result-delivery',
    deliveryKey: 'agent-result-delivery:continuation-1',
    deliveryIds: ['local-run:run-1']
  }
}
const reply = {
  id: 'reply-1',
  role: 'agent' as const,
  status: 'complete',
  content: 'Result explained.',
  responseToMessageId: 'continuation-1'
}

describe('readSavedAgentResultContinuation', () => {
  it('keeps the persisted payload even when the prompt has no completed Agent reply', () => {
    const payload = { text: prompt.content, deliveryIds: ['local-run:run-1'], reusable: false }
    expect(readSavedAgentResultContinuation([prompt, reply], prompt.id)).toEqual({
      ...payload,
      complete: true
    })
    expect(readSavedAgentResultContinuation([reply], prompt.id)).toBeUndefined()
    expect(readSavedAgentResultContinuation([prompt], prompt.id)).toEqual({
      ...payload,
      complete: false
    })
  })

  it('does not treat a reply to an unrelated prompt as a delivered result', () => {
    expect(
      readSavedAgentResultContinuation([{ ...prompt, attribution: undefined }, reply], prompt.id)
    ).toMatchObject({ deliveryIds: [], complete: false })
  })

  it('only reuses a saved prompt on the active frame, branch and segment', () => {
    const path = { agentFrameId: 'frame-1', branchId: 'branch-1', runtimeSegmentId: 'segment-1' }
    expect(readSavedAgentResultContinuation([prompt], prompt.id, path)?.reusable).toBe(true)
    expect(
      readSavedAgentResultContinuation([prompt], prompt.id, { ...path, branchId: 'fork' })?.reusable
    ).toBe(false)
    expect(
      readSavedAgentResultContinuation([prompt], prompt.id, { ...path, runtimeSegmentId: 'new' })
        ?.reusable
    ).toBe(false)
  })
})

describe('buildAgentResultContinuationPrompt', () => {
  it('only reuses a delivery across segments with a matching durable admission', () => {
    const messages: PersistedChatSession['messages'] = [
      {
        ...prompt,
        role: 'user',
        status: 'complete',
        attribution: {
          ...prompt.attribution,
          kind: 'application',
          feature: 'background-results',
          purpose: 'agent-result-delivery'
        },
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      }
    ]
    const graph = createLinearConversationGraph({
      sessionId: 'session',
      messages,
      frameworkId: 'codex',
      createdAt: 1,
      updatedAt: 1
    })
    const original = graph.messages[0]
    const segment = { ...graph.runtimeSegments[0], id: 'new', startedAt: 2 }
    const session: PersistedChatSession = {
      id: 'session',
      projectId: 'project',
      title: 'Session',
      cwd: '/workspace',
      status: 'idle',
      messages,
      createdAt: 1,
      updatedAt: 2,
      runtimeTranscriptOwner: 'main',
      conversationGraph: { ...graph, runtimeSegments: [...graph.runtimeSegments, segment] }
    }
    const saved = (): ReturnType<typeof readSavedAgentResultContinuation> =>
      readSavedAgentResultContinuation(
        graph.messages,
        original.id,
        activeDeliveryPath(session, original.id)
      )
    expect(saved()?.reusable).toBe(false)
    session.runtimeSessionAdmissions = [
      {
        executionId: 'retry',
        promptMessageId: original.id,
        promptRuntimeSegmentId: original.runtimeSegmentId!,
        runtimeSegmentId: segment.id,
        rootFrameId: graph.rootFrameId,
        agentFrameId: graph.activeFrameId,
        messageBranchId: graph.frames[0].activeBranchId
      }
    ]
    expect(saved()?.reusable).toBe(true)
    expect(
      buildAgentResultContinuationPrompt(session, {
        sessionId: session.id,
        continuationMessageId: original.id,
        text: original.content
      }).provenanceContext?.runtimeSegmentId
    ).toBe(segment.id)
  })

  it('preserves active conversation ancestry for the delivery turn', () => {
    const messages: PersistedChatSession['messages'] = [
      {
        id: 'original-prompt',
        role: 'user',
        content: 'Run it.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'original-reply',
        role: 'agent',
        content: 'Submitted.',
        status: 'complete',
        responseToMessageId: 'original-prompt',
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      }
    ]
    const session: PersistedChatSession = {
      id: 'session-1',
      projectId: 'project-1',
      title: 'Background analysis',
      cwd: '/workspace',
      status: 'idle',
      messages,
      conversationGraph: createLinearConversationGraph({
        sessionId: 'session-1',
        messages,
        frameworkId: 'opencode',
        providerId: 'provider-1',
        model: 'model-1',
        createdAt: 1,
        updatedAt: 2
      }),
      createdAt: 1,
      updatedAt: 2
    }
    expect(
      buildAgentResultContinuationPrompt(session, {
        sessionId: 'session-1',
        text: 'Outcomes available.',
        continuationMessageId: 'delivery-prompt'
      }).provenanceContext
    ).toMatchObject({
      promptMessageId: 'delivery-prompt',
      runtimeSegmentId: 'runtime-segment-session-1'
    })
  })
})
